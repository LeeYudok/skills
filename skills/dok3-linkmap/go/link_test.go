package main

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Fixture content is built from single-line strings joined with "\n" so that
// no line of this file starts with a comment marker; otherwise scanning this
// repo would read the fixtures as real markers.

func lines(ls ...string) string { return strings.Join(ls, "\n") + "\n" }

const (
	beginX = "// " + "link:begin x"
	endX   = "// " + "link:end x"
)

func refLine(target, hash string) string {
	return "<!-- " + "link:ref " + target + " sha256=" + hash + " -->"
}

// tree writes files ("<repo>/<path>" -> content) under root/example.com/<repo>
// and returns the repos for them.
func tree(t *testing.T, files map[string]string) (string, []Repo) {
	t.Helper()
	root := t.TempDir()
	names := map[string]bool{}
	for p, c := range files {
		repo, _, _ := strings.Cut(p, "/")
		names[repo] = true
		full := filepath.Join(root, "example.com", filepath.FromSlash(p))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(c), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	var spec strings.Builder
	for n := range names {
		spec.WriteString(n + " https://example.com/" + n + "\n")
	}
	repos, err := LoadRepos([]byte(spec.String()), root)
	if err != nil {
		t.Fatal(err)
	}
	return root, repos
}

func mustCheck(t *testing.T, repos []Repo) Result {
	t.Helper()
	res, err := Check(repos)
	if err != nil {
		t.Fatal(err)
	}
	return res
}

func kinds(res Result) []string {
	var out []string
	for _, p := range res.Problems {
		out = append(out, fmt.Sprintf("%s@%d", p.Kind, p.Pos.Line))
	}
	return out
}

var srcBody = lines("package a", beginX, "var allowed = []string{\"fmt\"}", endX)

func srcHash() string { return hashBody([]string{"var allowed = []string{\"fmt\"}"}) }

func TestCleanLinkPasses(t *testing.T) {
	_, repos := tree(t, map[string]string{
		"src/a.go":      srcBody,
		"doc/README.md": lines("# doc", refLine("src#x", srcHash()), "- fmt"),
	})
	res := mustCheck(t, repos)
	if !res.Passed() || len(res.Blocks) != 1 || len(res.Refs) != 1 || len(res.Orphans) != 0 {
		t.Fatalf("want clean pass with 1 block and 1 ref, got %+v", res)
	}
}

func TestProblemsAreDetected(t *testing.T) {
	stale := strings.Repeat("0", hashLen)
	cases := []struct {
		name  string
		files map[string]string
		want  []string
	}{
		{"drift", map[string]string{
			"src/a.go": srcBody,
			"doc/a.md": lines(refLine("src#x", stale)),
		}, []string{"DRIFT@1"}},
		{"missing id", map[string]string{
			"src/a.go": srcBody,
			"doc/a.md": lines(refLine("src#y", srcHash())),
		}, []string{"MISSING@1"}},
		{"unknown repo", map[string]string{
			"src/a.go": srcBody,
			"doc/a.md": lines(refLine("nope#x", srcHash())),
		}, []string{"UNKNOWN-REPO@1"}},
		{"duplicate id in one repo", map[string]string{
			"src/a.go": srcBody,
			"src/b.go": srcBody,
			"doc/a.md": lines(refLine("src#x", srcHash())),
		}, []string{"DUPLICATE@2"}},
		{"unterminated", map[string]string{
			"src/a.go": lines(beginX, "body"),
		}, []string{"UNTERMINATED@1"}},
		{"unmatched end", map[string]string{
			"src/a.go": lines("body", endX),
		}, []string{"UNMATCHED-END@2"}},
		{"end of another id", map[string]string{
			"src/a.go": lines(beginX, "body", "// "+"link:end y", endX),
		}, []string{"UNMATCHED-END@3"}},
		{"nested", map[string]string{
			"src/a.go": lines(beginX, "// "+"link:begin y", "body", endX),
		}, []string{"NESTED@2"}},
		{"ref without hash", map[string]string{
			"doc/a.md": lines("<!-- " + "link:ref src#x -->"),
		}, []string{"MALFORMED@1"}},
		{"short hash", map[string]string{
			"doc/a.md": lines(refLine("src#x", "abc")),
		}, []string{"MALFORMED@1"}},
		{"uppercase hash", map[string]string{
			"doc/a.md": lines(refLine("src#x", strings.Repeat("A", hashLen))),
		}, []string{"MALFORMED@1"}},
		{"bad id", map[string]string{
			"src/a.go": lines("// "+"link:begin Bad_Id", "// "+"link:end Bad_Id"),
		}, []string{"MALFORMED@1", "MALFORMED@2"}},
		{"unknown marker", map[string]string{
			"src/a.go": lines("# " + "link:start x"),
		}, []string{"MALFORMED@1"}},
		{"begin with extra field", map[string]string{
			"src/a.go": lines(beginX+" extra", endX),
		}, []string{"MALFORMED@1", "UNMATCHED-END@2"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, ok := tc.files["src/a.go"]; !ok {
				tc.files["src/keep.txt"] = "x\n"
			}
			_, repos := tree(t, tc.files)
			res := mustCheck(t, repos)
			if got := strings.Join(kinds(res), ","); got != strings.Join(tc.want, ",") {
				t.Fatalf("problems = %q, want %q\n%v", got, strings.Join(tc.want, ","), res.Problems)
			}
		})
	}
}

func TestNormalizationIgnoresTrailingSpaceAndCRLF(t *testing.T) {
	crlf := strings.ReplaceAll(lines("package a", beginX, "var allowed = []string{\"fmt\"}   ", endX), "\n", "\r\n")
	_, repos := tree(t, map[string]string{
		"src/a.go": crlf,
		"doc/a.md": lines(refLine("src#x", srcHash())),
	})
	if res := mustCheck(t, repos); !res.Passed() {
		t.Fatalf("CRLF and trailing space must not drift: %v", res.Problems)
	}
}

func TestBodyChangeDrifts(t *testing.T) {
	_, repos := tree(t, map[string]string{
		"src/a.go": lines(beginX, "var allowed = []string{\"fmt\", \"os\"}", endX),
		"doc/a.md": lines(refLine("src#x", srcHash())),
	})
	if got := kinds(mustCheck(t, repos)); len(got) != 1 || got[0] != "DRIFT@1" {
		t.Fatalf("an added package must drift, got %v", got)
	}
}

func TestMarkerLinesAreNotHashed(t *testing.T) {
	// A ref inside a source block is excluded from its hash, so stamping
	// that ref does not change the block it sits in.
	withRef := lines(beginX, "// "+"link:ref src#x sha256="+strings.Repeat("1", hashLen), "var allowed = []string{\"fmt\"}", endX)
	_, repos := tree(t, map[string]string{"src/a.go": withRef})
	res := mustCheck(t, repos)
	if len(res.Blocks) != 1 || res.Blocks[0].Hash != srcHash() {
		t.Fatalf("block hash = %+v, want %s", res.Blocks, srcHash())
	}
}

func TestMarkdownFencesAndSkippedDirsAreIgnored(t *testing.T) {
	fence := "```"
	_, repos := tree(t, map[string]string{
		"doc/a.md":              lines(fence, "<!-- "+"link:ref src#nope sha256=zz -->", fence),
		"doc/testdata/f.go":     lines(beginX),
		"doc/node_modules/m.js": lines(beginX),
		"doc/x.go":              lines("x := \"<!-- link:ref src#x sha256=00 -->\""),
		"doc/blob.bin":          "\x00" + lines("", beginX),
	})
	res := mustCheck(t, repos)
	if !res.Passed() || len(res.Refs) != 0 || len(res.Blocks) != 0 {
		t.Fatalf("fenced, skipped and non-comment lines must be ignored: %+v", res)
	}
}

func TestOrphanIsInformational(t *testing.T) {
	_, repos := tree(t, map[string]string{"src/a.go": srcBody})
	res := mustCheck(t, repos)
	if !res.Passed() || len(res.Orphans) != 1 {
		t.Fatalf("orphan must be reported but not fail: %+v", res)
	}
}

func TestRepoDirMayBeASymlink(t *testing.T) {
	real := t.TempDir()
	if err := os.WriteFile(filepath.Join(real, "a.go"), []byte(srcBody), 0o644); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "example.com"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(real, filepath.Join(root, "example.com", "src")); err != nil {
		t.Skip("symlinks unavailable:", err)
	}
	repos, err := LoadRepos([]byte("src https://example.com/src\n"), root)
	if err != nil {
		t.Fatal(err)
	}
	res := mustCheck(t, repos)
	if res.Files != 1 || len(res.Blocks) != 1 || res.Blocks[0].Pos.Path != "a.go" {
		t.Fatalf("a symlinked repo dir must be scanned: %+v", res)
	}
}

func TestUnableToCheck(t *testing.T) {
	root := t.TempDir()
	repos, err := LoadRepos([]byte("gone https://example.com/gone\n"), root)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Check(repos); err == nil {
		t.Fatal("a missing repo directory must be an error, not a pass")
	}
}

func TestLoadReposRejectsBadInput(t *testing.T) {
	for _, in := range []string{
		"",
		"# only comments\n",
		"a\n",
		"a https://example.com/a extra\n",
		"A https://example.com/a\n",
		"a https://example.com/a\na https://example.com/b\n",
		"a http://example.com/a\n",
		"a git@example.com:a/b.git\n",
		"a https://example.com\n",
		"a https://example.com/../x\n",
		"a https://user@example.com/x\n",
	} {
		if _, err := LoadRepos([]byte(in), "/r"); err == nil {
			t.Errorf("LoadRepos(%q) accepted bad input", in)
		}
	}
	repos, err := LoadRepos([]byte("b https://gitlab.com/g/b.git\na https://github.com/o/a/\n"), "/r")
	if err != nil {
		t.Fatal(err)
	}
	want := []string{filepath.Join("/r", "github.com", "o", "a"), filepath.Join("/r", "gitlab.com", "g", "b")}
	if repos[0].Dir != want[0] || repos[1].Dir != want[1] {
		t.Fatalf("dirs = %q %q, want %q", repos[0].Dir, repos[1].Dir, want)
	}
}

func TestStampRewritesOnlyTheHash(t *testing.T) {
	stale := strings.Repeat("0", hashLen)
	doc := lines("# doc", refLine("src#x", stale), "keep this line")
	root, repos := tree(t, map[string]string{"src/a.go": srcBody, "doc/a.md": doc})
	changes, err := Stamp(mustCheck(t, repos), "doc", "a.md")
	if err != nil || len(changes) != 1 {
		t.Fatalf("Stamp = %v, %v", changes, err)
	}
	got, err := os.ReadFile(filepath.Join(root, "example.com", "doc", "a.md"))
	if err != nil {
		t.Fatal(err)
	}
	if want := strings.Replace(doc, stale, srcHash(), 1); string(got) != want {
		t.Fatalf("stamped file =\n%s\nwant\n%s", got, want)
	}
	if res := mustCheck(t, repos); !res.Passed() {
		t.Fatalf("after stamp the check must pass: %v", res.Problems)
	}
}

func TestStampRefusesFilesWithOtherProblems(t *testing.T) {
	stale := strings.Repeat("0", hashLen)
	doc := lines(refLine("src#x", stale), refLine("src#missing", stale))
	root, repos := tree(t, map[string]string{"src/a.go": srcBody, "doc/a.md": doc})
	if _, err := Stamp(mustCheck(t, repos), "doc", "a.md"); err == nil {
		t.Fatal("stamp must refuse a file with a missing target")
	}
	got, err := os.ReadFile(filepath.Join(root, "example.com", "doc", "a.md"))
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != doc {
		t.Fatal("a refused stamp must not write")
	}
}

func TestStampRefusesAFileChangedSinceTheScan(t *testing.T) {
	stale := strings.Repeat("0", hashLen)
	root, repos := tree(t, map[string]string{"src/a.go": srcBody, "doc/a.md": lines(refLine("src#x", stale))})
	res := mustCheck(t, repos)
	moved := lines("inserted line", refLine("src#x", stale))
	path := filepath.Join(root, "example.com", "doc", "a.md")
	if err := os.WriteFile(path, []byte(moved), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := Stamp(res, "doc", "a.md"); err == nil {
		t.Fatal("stamp must refuse when the ref is no longer on the scanned line")
	}
	if got, _ := os.ReadFile(path); string(got) != moved {
		t.Fatal("a refused stamp must not write")
	}
}

func TestImpactListsDependents(t *testing.T) {
	stale := strings.Repeat("0", hashLen)
	_, repos := tree(t, map[string]string{
		"src/a.go": srcBody,
		"doc/a.md": lines(refLine("src#x", srcHash())),
		"doc/b.md": lines(refLine("src#x", stale)),
	})
	res := mustCheck(t, repos)
	var out, errOut bytes.Buffer
	if code := impact(res, []string{"src:a.go", "src:none.go"}, &out, &errOut); code != 0 {
		t.Fatalf("impact exit %d: %s", code, errOut.String())
	}
	want := lines(
		"src#x  src:a.go:2  refs=2",
		"  ok    doc:a.md:1",
		"  DRIFT doc:b.md:1",
		"src:none.go: no linked blocks",
	)
	if out.String() != want {
		t.Fatalf("impact output =\n%s\nwant\n%s", out.String(), want)
	}
}

func TestOutputIsDeterministic(t *testing.T) {
	stale := strings.Repeat("0", hashLen)
	_, repos := tree(t, map[string]string{
		"src/a.go": srcBody,
		"doc/c.md": lines(refLine("src#x", stale)),
		"doc/a.md": lines(refLine("src#x", stale), refLine("zz#x", stale)),
		"doc/b.md": lines(beginX),
	})
	var first string
	for i := 0; i < 5; i++ {
		var out bytes.Buffer
		if code := report(mustCheck(t, repos), &out); code != 1 {
			t.Fatalf("exit %d, want 1", code)
		}
		if i == 0 {
			first = out.String()
		} else if out.String() != first {
			t.Fatalf("output changed between runs:\n%s\n---\n%s", first, out.String())
		}
	}
}

func TestRunExitCodes(t *testing.T) {
	root, repos := tree(t, map[string]string{"src/a.go": srcBody})
	reposFile := filepath.Join(root, "repos.txt")
	if err := os.WriteFile(reposFile, []byte("src "+repos[0].URL+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	var out, errOut bytes.Buffer
	cases := []struct {
		args []string
		want int
	}{
		{[]string{"check", "-repos", reposFile, "-root", root}, 0},
		{nil, 2},
		{[]string{"check"}, 2},
		{[]string{"bogus", "-repos", reposFile, "-root", root}, 2},
		{[]string{"check", "-repos", filepath.Join(root, "nope.txt"), "-root", root}, 2},
		{[]string{"check", "-repos", reposFile, "-root", filepath.Join(root, "elsewhere")}, 2},
		{[]string{"stamp", "-repos", reposFile, "-root", root}, 2},
		{[]string{"stamp", "-repos", reposFile, "-root", root, "nocolon"}, 2},
		{[]string{"impact", "-repos", reposFile, "-root", root}, 2},
	}
	for _, tc := range cases {
		if got := run(tc.args, &out, &errOut); got != tc.want {
			t.Errorf("run(%q) = %d, want %d", tc.args, got, tc.want)
		}
	}
}
