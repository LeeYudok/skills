package main

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// hashLen is the number of hex digits of the SHA-256 digest a ref carries.
const hashLen = 16

// maxFileSize bounds the files scanned for markers; larger files are skipped.
const maxFileSize = 1 << 20

// Kind classifies a problem. Every kind fails the check.
type Kind int

const (
	KindDrift        Kind = iota + 1 // source block changed since the ref was stamped
	KindMissing                      // ref names an id its repo does not define
	KindUnknownRepo                  // ref names a repo absent from repos.txt
	KindDuplicate                    // one repo defines the same id twice
	KindUnterminated                 // begin marker without its end marker
	KindUnmatchedEnd                 // end marker without an open block of that id
	KindNested                       // begin marker inside an open block
	KindMalformed                    // marker that does not parse
)

func (k Kind) String() string {
	switch k {
	case KindDrift:
		return "DRIFT"
	case KindMissing:
		return "MISSING"
	case KindUnknownRepo:
		return "UNKNOWN-REPO"
	case KindDuplicate:
		return "DUPLICATE"
	case KindUnterminated:
		return "UNTERMINATED"
	case KindUnmatchedEnd:
		return "UNMATCHED-END"
	case KindNested:
		return "NESTED"
	case KindMalformed:
		return "MALFORMED"
	}
	return fmt.Sprintf("Kind(%d)", int(k))
}

// Pos is a line in a file of a repo. Path is slash-separated and relative to
// the repo root.
type Pos struct {
	Repo string
	Path string
	Line int
}

func (p Pos) String() string { return fmt.Sprintf("%s:%s:%d", p.Repo, p.Path, p.Line) }

func (p Pos) less(q Pos) bool {
	if p.Repo != q.Repo {
		return p.Repo < q.Repo
	}
	if p.Path != q.Path {
		return p.Path < q.Path
	}
	return p.Line < q.Line
}

// Block is a source block delimited by begin and end markers.
type Block struct {
	ID   string
	Pos  Pos    // line of the begin marker
	Hash string // first hashLen hex digits of SHA-256 over the normalized body
}

// Key is the address refs use: "<repo>#<id>".
func (b Block) Key() string { return b.Pos.Repo + "#" + b.ID }

// Ref is a dependent's claim that it matches a block with the stamped hash.
type Ref struct {
	Target string // "<repo>#<id>"
	Hash   string
	Pos    Pos
}

// Problem is one reason the check fails.
type Problem struct {
	Kind   Kind
	Pos    Pos
	Detail string
}

func (p Problem) String() string { return fmt.Sprintf("%-13s %s %s", p.Kind, p.Pos, p.Detail) }

// Repo is one entry of repos.txt resolved to a local directory.
type Repo struct {
	Name string
	URL  string
	Dir  string
}

// Result is the outcome of Check. All slices are sorted by position.
type Result struct {
	Repos    []Repo
	Files    int
	Blocks   []Block
	Refs     []Ref
	Problems []Problem
	Orphans  []Block // blocks no ref points at; informational
}

// Passed reports whether the check found no problem.
func (r Result) Passed() bool { return len(r.Problems) == 0 }

// block returns the block with the given key.
func (r Result) block(key string) (Block, bool) {
	for _, b := range r.Blocks {
		if b.Key() == key {
			return b, true
		}
	}
	return Block{}, false
}

// --- repos.txt -------------------------------------------------------------

// LoadRepos parses repos.txt and resolves every URL to root/<host>/<path>.
// Lines are "<name> <https-url>"; blank lines and lines starting with # are
// ignored. Any malformed or duplicate entry is an error.
func LoadRepos(data []byte, root string) ([]Repo, error) {
	var repos []Repo
	seen := map[string]bool{}
	for i, raw := range strings.Split(string(data), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		f := strings.Fields(line)
		if len(f) != 2 {
			return nil, fmt.Errorf("repos line %d: want \"<name> <url>\", got %q", i+1, line)
		}
		name, url := f[0], f[1]
		if !validName(name) {
			return nil, fmt.Errorf("repos line %d: invalid name %q", i+1, name)
		}
		if seen[name] {
			return nil, fmt.Errorf("repos line %d: duplicate name %q", i+1, name)
		}
		seen[name] = true
		rel, err := urlDir(url)
		if err != nil {
			return nil, fmt.Errorf("repos line %d: %w", i+1, err)
		}
		repos = append(repos, Repo{Name: name, URL: url, Dir: filepath.Join(root, filepath.FromSlash(rel))})
	}
	if len(repos) == 0 {
		return nil, fmt.Errorf("repos: no entries")
	}
	sort.Slice(repos, func(i, j int) bool { return repos[i].Name < repos[j].Name })
	return repos, nil
}

// urlDir maps https://host/a/b(.git) to host/a/b.
func urlDir(url string) (string, error) {
	rest, ok := strings.CutPrefix(url, "https://")
	if !ok {
		return "", fmt.Errorf("url %q: only https:// URLs are supported", url)
	}
	rest = strings.TrimSuffix(strings.TrimSuffix(rest, "/"), ".git")
	parts := strings.Split(rest, "/")
	if len(parts) < 2 {
		return "", fmt.Errorf("url %q: want host and path", url)
	}
	for _, p := range parts {
		if p == "" || p == "." || p == ".." || strings.ContainsAny(p, "@:?#\\") {
			return "", fmt.Errorf("url %q: bad segment %q", url, p)
		}
	}
	return strings.Join(parts, "/"), nil
}

// validName reports whether s is a repo name or block id: [a-z0-9][a-z0-9-]*,
// at most 64 bytes.
func validName(s string) bool {
	if s == "" || len(s) > 64 || s[0] == '-' {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-') {
			return false
		}
	}
	return true
}

// --- markers ---------------------------------------------------------------

type markerKind int

const (
	markBegin markerKind = iota + 1
	markEnd
	markRef
)

type marker struct {
	kind   markerKind
	id     string // begin, end
	target string // ref
	hash   string // ref
}

// commentOpeners are the comment prefixes a marker may follow. Longer
// prefixes come first so "<!--" is not read as something shorter.
var commentOpeners = []string{"<!--", "//", "/*", "--", "#", ";"}

var commentClosers = []string{"-->", "*/"}

// parseMarker reads a marker from a line. A line is a marker candidate only
// when, after leading space, it starts with a comment opener followed by
// "link:". ok is false for ordinary lines; err is set for candidates that do
// not parse.
func parseMarker(line string) (m marker, ok bool, err error) {
	s := strings.TrimSpace(line)
	opened := false
	for _, p := range commentOpeners {
		if rest, found := strings.CutPrefix(s, p); found {
			s, opened = strings.TrimSpace(rest), true
			break
		}
	}
	if !opened || !strings.HasPrefix(s, "link:") {
		return marker{}, false, nil
	}
	for _, c := range commentClosers {
		s = strings.TrimSpace(strings.TrimSuffix(s, c))
	}
	f := strings.Fields(s)
	switch f[0] {
	case "link:begin", "link:end":
		if len(f) != 2 || !validName(f[1]) {
			return marker{}, true, fmt.Errorf("want %q followed by one id [a-z0-9-]", f[0])
		}
		k := markBegin
		if f[0] == "link:end" {
			k = markEnd
		}
		return marker{kind: k, id: f[1]}, true, nil
	case "link:ref":
		if len(f) != 3 {
			return marker{}, true, fmt.Errorf("want \"link:ref <repo>#<id> sha256=<%d hex>\"", hashLen)
		}
		repo, id, found := strings.Cut(f[1], "#")
		if !found || !validName(repo) || !validName(id) {
			return marker{}, true, fmt.Errorf("bad target %q: want <repo>#<id>", f[1])
		}
		h, found := strings.CutPrefix(f[2], "sha256=")
		if !found || !isHex(h, hashLen) {
			return marker{}, true, fmt.Errorf("bad hash %q: want sha256=<%d lowercase hex>", f[2], hashLen)
		}
		return marker{kind: markRef, target: f[1], hash: h}, true, nil
	}
	return marker{}, true, fmt.Errorf("unknown marker %q", f[0])
}

func isHex(s string, n int) bool {
	if len(s) != n {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

// hashBody hashes block body lines. Lines arrive with trailing space and CR
// removed, so CRLF and trailing-space edits do not count as drift.
func hashBody(lines []string) string {
	sum := sha256.Sum256([]byte(strings.Join(lines, "\n") + "\n"))
	return hex.EncodeToString(sum[:])[:hashLen]
}

// fileScan is what one file contributes.
type fileScan struct {
	blocks   []Block
	refs     []Ref
	problems []Problem
}

type openBlock struct {
	id   string
	pos  Pos
	body []string
}

// parseFile extracts markers from one file. In Markdown files, lines inside
// fenced code blocks are never markers, so documentation can show examples.
// Marker lines are not part of a block body.
func parseFile(repo, rel string, data []byte) fileScan {
	var out fileScan
	markdown := strings.HasSuffix(strings.ToLower(rel), ".md")
	inFence := false
	var open openBlock
	isOpen := false
	for i, raw := range strings.Split(string(data), "\n") {
		line := strings.TrimRight(raw, " \t\r")
		pos := Pos{Repo: repo, Path: rel, Line: i + 1}
		candidate := !(markdown && inFence)
		if markdown && strings.HasPrefix(strings.TrimSpace(line), "```") {
			inFence = !inFence
		}
		var m marker
		ok := false
		if candidate {
			var err error
			m, ok, err = parseMarker(line)
			if err != nil {
				out.problems = append(out.problems, Problem{Kind: KindMalformed, Pos: pos, Detail: err.Error()})
				continue
			}
		}
		if !ok {
			if isOpen {
				open.body = append(open.body, line)
			}
			continue
		}
		switch m.kind {
		case markBegin:
			if isOpen {
				out.problems = append(out.problems, Problem{Kind: KindNested, Pos: pos,
					Detail: fmt.Sprintf("begin %s while %s (line %d) is open", m.id, open.id, open.pos.Line)})
				continue
			}
			open, isOpen = openBlock{id: m.id, pos: pos}, true
		case markEnd:
			if !isOpen || open.id != m.id {
				out.problems = append(out.problems, Problem{Kind: KindUnmatchedEnd, Pos: pos,
					Detail: fmt.Sprintf("end %s without its begin", m.id)})
				continue
			}
			out.blocks = append(out.blocks, Block{ID: open.id, Pos: open.pos, Hash: hashBody(open.body)})
			isOpen = false
		case markRef:
			out.refs = append(out.refs, Ref{Target: m.target, Hash: m.hash, Pos: pos})
		}
	}
	if isOpen {
		out.problems = append(out.problems, Problem{Kind: KindUnterminated, Pos: open.pos,
			Detail: fmt.Sprintf("begin %s has no end", open.id)})
	}
	return out
}

// --- scan and check --------------------------------------------------------

// skipDir lists directory names never scanned. testdata holds fixtures that
// would otherwise register as real markers.
func skipDir(name string) bool {
	switch name {
	case ".git", "node_modules", "vendor", "testdata", ".venv", "__pycache__":
		return true
	}
	return false
}

// scanRepo parses every regular text file under the repo directory. The
// directory itself may be a symlink (a clone linked into the root); links
// below it are not followed.
func scanRepo(r Repo) (fileScan, int, error) {
	var all fileScan
	files := 0
	info, err := os.Stat(r.Dir)
	if err != nil {
		return all, 0, fmt.Errorf("repo %s: %w", r.Name, err)
	}
	if !info.IsDir() {
		return all, 0, fmt.Errorf("repo %s: %s is not a directory", r.Name, r.Dir)
	}
	dir, err := filepath.EvalSymlinks(r.Dir)
	if err != nil {
		return all, 0, fmt.Errorf("repo %s: %w", r.Name, err)
	}
	err = filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if p != dir && skipDir(d.Name()) {
				return filepath.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() {
			return nil
		}
		fi, err := d.Info()
		if err != nil {
			return err
		}
		if fi.Size() > maxFileSize {
			return nil
		}
		data, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		if isBinary(data) {
			return nil
		}
		rel, err := filepath.Rel(dir, p)
		if err != nil {
			return err
		}
		files++
		got := parseFile(r.Name, filepath.ToSlash(rel), data)
		all.blocks = append(all.blocks, got.blocks...)
		all.refs = append(all.refs, got.refs...)
		all.problems = append(all.problems, got.problems...)
		return nil
	})
	if err != nil {
		return all, 0, fmt.Errorf("repo %s: %w", r.Name, err)
	}
	return all, files, nil
}

func isBinary(data []byte) bool {
	n := len(data)
	if n > 8000 {
		n = 8000
	}
	for _, c := range data[:n] {
		if c == 0 {
			return true
		}
	}
	return false
}

// Check scans every repo and resolves every ref. It returns an error only when
// it cannot check (a repo is missing or unreadable); problems in the scanned
// content are reported in the Result.
func Check(repos []Repo) (Result, error) {
	res := Result{Repos: repos}
	var all fileScan
	known := map[string]bool{}
	for _, r := range repos {
		known[r.Name] = true
		got, n, err := scanRepo(r)
		if err != nil {
			return Result{}, err
		}
		res.Files += n
		all.blocks = append(all.blocks, got.blocks...)
		all.refs = append(all.refs, got.refs...)
		all.problems = append(all.problems, got.problems...)
	}
	sort.Slice(all.blocks, func(i, j int) bool { return all.blocks[i].Pos.less(all.blocks[j].Pos) })
	sort.Slice(all.refs, func(i, j int) bool { return all.refs[i].Pos.less(all.refs[j].Pos) })

	byKey := map[string]Block{}
	for _, b := range all.blocks {
		if first, dup := byKey[b.Key()]; dup {
			all.problems = append(all.problems, Problem{Kind: KindDuplicate, Pos: b.Pos,
				Detail: fmt.Sprintf("%s already defined at %s", b.Key(), first.Pos)})
			continue
		}
		byKey[b.Key()] = b
		res.Blocks = append(res.Blocks, b)
	}

	used := map[string]bool{}
	for _, ref := range all.refs {
		res.Refs = append(res.Refs, ref)
		repo, _, _ := strings.Cut(ref.Target, "#")
		b, found := byKey[ref.Target]
		switch {
		case !known[repo]:
			all.problems = append(all.problems, Problem{Kind: KindUnknownRepo, Pos: ref.Pos,
				Detail: fmt.Sprintf("%s: repo %q is not in repos.txt", ref.Target, repo)})
		case !found:
			all.problems = append(all.problems, Problem{Kind: KindMissing, Pos: ref.Pos,
				Detail: fmt.Sprintf("%s: no such block", ref.Target)})
		default:
			used[ref.Target] = true
			if b.Hash != ref.Hash {
				all.problems = append(all.problems, Problem{Kind: KindDrift, Pos: ref.Pos,
					Detail: fmt.Sprintf("%s sha256=%s, source is now %s (%s)", ref.Target, ref.Hash, b.Hash, b.Pos)})
			}
		}
	}
	for _, b := range res.Blocks {
		if !used[b.Key()] {
			res.Orphans = append(res.Orphans, b)
		}
	}
	sort.Slice(all.problems, func(i, j int) bool {
		p, q := all.problems[i], all.problems[j]
		if p.Pos != q.Pos {
			return p.Pos.less(q.Pos)
		}
		if p.Kind != q.Kind {
			return p.Kind < q.Kind
		}
		return p.Detail < q.Detail
	})
	res.Problems = all.problems
	return res, nil
}

// --- impact and stamp ------------------------------------------------------

// ImpactLine is one block in a changed file and the refs that depend on it.
type ImpactLine struct {
	Block Block
	Refs  []Ref
}

// Impact lists the blocks defined in the given file and every ref to each.
func Impact(res Result, repo, path string) []ImpactLine {
	var out []ImpactLine
	for _, b := range res.Blocks {
		if b.Pos.Repo != repo || b.Pos.Path != path {
			continue
		}
		il := ImpactLine{Block: b}
		for _, r := range res.Refs {
			if r.Target == b.Key() {
				il.Refs = append(il.Refs, r)
			}
		}
		out = append(out, il)
	}
	return out
}

// StampChange is one ref whose hash Stamp rewrote.
type StampChange struct {
	Ref     Ref
	NewHash string
}

// Stamp rewrites the hash of every drifted ref in one file to the current
// source hash. It is the explicit "I reviewed this copy" step; it never
// touches content. It refuses, writing nothing, when the file has any
// problem other than drift.
func Stamp(res Result, repo, path string) ([]StampChange, error) {
	dir := ""
	for _, r := range res.Repos {
		if r.Name == repo {
			dir = r.Dir
		}
	}
	if dir == "" {
		return nil, fmt.Errorf("stamp: unknown repo %q", repo)
	}
	for _, p := range res.Problems {
		if p.Pos.Repo == repo && p.Pos.Path == path && p.Kind != KindDrift {
			return nil, fmt.Errorf("stamp: %s has a problem that stamping cannot fix: %s", path, p)
		}
	}
	file := filepath.Join(dir, filepath.FromSlash(path))
	info, err := os.Stat(file)
	if err != nil {
		return nil, fmt.Errorf("stamp: %w", err)
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return nil, fmt.Errorf("stamp: %w", err)
	}
	lines := strings.Split(string(data), "\n")
	var changes []StampChange
	for _, r := range res.Refs {
		if r.Pos.Repo != repo || r.Pos.Path != path {
			continue
		}
		b, found := res.block(r.Target)
		if !found || b.Hash == r.Hash {
			continue
		}
		i := r.Pos.Line - 1
		old := "sha256=" + r.Hash
		if i >= len(lines) || strings.Count(lines[i], old) != 1 {
			return nil, fmt.Errorf("stamp: %s changed since it was scanned", r.Pos)
		}
		lines[i] = strings.Replace(lines[i], old, "sha256="+b.Hash, 1)
		changes = append(changes, StampChange{Ref: r, NewHash: b.Hash})
	}
	if len(changes) == 0 {
		return changes, nil
	}
	if err := os.WriteFile(file, []byte(strings.Join(lines, "\n")), info.Mode().Perm()); err != nil {
		return nil, fmt.Errorf("stamp: %w", err)
	}
	return changes, nil
}
