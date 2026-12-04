// Command mutation checks that the linkcheck tests catch broken checkers. It
// breaks one safeguard of link.go at a time in a temp copy of the module and
// runs the tests; every mutant must fail them.
//
// Run from the module root: go run ./mutation
//
// Exit codes: 0 every mutant killed, 1 a mutant survived, 2 unable to run
// (the unmutated copy fails, or a mutation target no longer occurs exactly
// once, so this list must be updated with link.go).
package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

type mutant struct {
	name     string
	from, to string
}

func mutants() []mutant {
	return []mutant{
		{"drift ignored", "b.Hash != ref.Hash", "false"},
		{"markdown fences not skipped", "candidate := !(markdown && inFence)", "candidate := true"},
		{"skip list reduced to .git", `case ".git", "node_modules", "vendor", "testdata", ".venv", "__pycache__":`, `case ".git":`},
		{"no trailing-space normalization", `strings.TrimRight(raw, " \t\r")`, "raw"},
		{"unterminated ignored", "if isOpen {\n\t\tout.problems = append(out.problems, Problem{Kind: KindUnterminated", "if false {\n\t\tout.problems = append(out.problems, Problem{Kind: KindUnterminated"},
		{"end id not matched", "!isOpen || open.id != m.id", "!isOpen"},
		{"duplicate ignored", "if first, dup := byKey[b.Key()]; dup {", "if first, dup := byKey[b.Key()]; dup && false {"},
		{"unknown repo ignored", "case !known[repo]:", "case false:"},
		{"hash format unchecked", "!found || !isHex(h, hashLen)", "!found"},
		{"stamp ignores other problems", "p.Kind != KindDrift", "false"},
		{"stamp ignores moved lines", "strings.Count(lines[i], old) != 1", "false"},
		{"ref field count loose", "if len(f) != 3 {", "if len(f) < 2 {"},
		{"large files scanned", "if fi.Size() > maxFileSize {", "if false {"},
		{"binary files scanned", "if isBinary(data) {", "if false {"},
		{"comment opener not required", `if !opened || !strings.HasPrefix(s, "link:") {`, `if !strings.HasPrefix(s, "link:") {`},
		{"missing repo dir passes", "return all, 0, fmt.Errorf(\"repo %s: %w\", r.Name, err)\n\t}\n\tif !info.IsDir()", "return all, 0, nil\n\t}\n\tif !info.IsDir()"},
		{"empty repos.txt accepted", "if len(repos) == 0 {", "if false {"},
		{"ref lines hashed into the block", "out.refs = append(out.refs, Ref{Target: m.target, Hash: m.hash, Pos: pos})", "out.refs = append(out.refs, Ref{Target: m.target, Hash: m.hash, Pos: pos})\n\t\t\tif isOpen {\n\t\t\t\topen.body = append(open.body, line)\n\t\t\t}"},
	}
}

func main() {
	os.Exit(run())
}

func run() int {
	src, err := os.ReadFile("link.go")
	if err != nil {
		fmt.Fprintln(os.Stderr, "mutation: run from the module root:", err)
		return 2
	}
	tmp, err := os.MkdirTemp("", "linkcheck-mutation-")
	if err != nil {
		fmt.Fprintln(os.Stderr, "mutation:", err)
		return 2
	}
	defer os.RemoveAll(tmp)
	for _, f := range []string{"go.mod", "main.go", "link_test.go"} {
		b, err := os.ReadFile(f)
		if err != nil {
			fmt.Fprintln(os.Stderr, "mutation:", err)
			return 2
		}
		if err := os.WriteFile(filepath.Join(tmp, f), b, 0o644); err != nil {
			fmt.Fprintln(os.Stderr, "mutation:", err)
			return 2
		}
	}

	if passed, out, err := testWith(tmp, string(src)); err != nil || !passed {
		fmt.Fprintf(os.Stderr, "mutation: unmutated tests must pass first (err=%v)\n%s", err, out)
		return 2
	}

	survived := 0
	ms := mutants()
	for _, m := range ms {
		if n := strings.Count(string(src), m.from); n != 1 {
			fmt.Fprintf(os.Stderr, "mutation: target of %q occurs %d times; update mutation/main.go\n", m.name, n)
			return 2
		}
		passed, out, err := testWith(tmp, strings.Replace(string(src), m.from, m.to, 1))
		if err != nil {
			fmt.Fprintf(os.Stderr, "mutation: %s: %v\n%s", m.name, err, out)
			return 2
		}
		status := "killed"
		if passed {
			status = "SURVIVED"
			survived++
		}
		fmt.Printf("%-8s %s\n", status, m.name)
	}
	fmt.Printf("mutation score: %d/%d\n", len(ms)-survived, len(ms))
	if survived > 0 {
		return 1
	}
	return 0
}

// testWith writes link.go into dir and runs the tests. A build failure counts
// as a failing test run, which kills the mutant; err is only for failures to
// run go at all.
func testWith(dir, linkGo string) (passed bool, out string, err error) {
	if err := os.WriteFile(filepath.Join(dir, "link.go"), []byte(linkGo), 0o644); err != nil {
		return false, "", err
	}
	cmd := exec.Command("go", "test", "-count=1", ".")
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GOFLAGS=-mod=mod", "GOPROXY=off", "GOSUMDB=off")
	b, runErr := cmd.CombinedOutput()
	if runErr == nil {
		return true, string(b), nil
	}
	var exitErr *exec.ExitError
	if errors.As(runErr, &exitErr) {
		return false, string(b), nil
	}
	return false, string(b), runErr
}
