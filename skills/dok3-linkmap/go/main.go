// Command linkcheck verifies the link map: source blocks marked with begin and
// end markers, and the copies elsewhere that carry a ref with the source
// block's hash. When a source block changes, every ref to it drifts and the
// check fails until someone reviews the copy and stamps the new hash.
//
// Usage:
//
//	linkcheck check  -repos links/repos.txt -root DIR
//	linkcheck impact -repos links/repos.txt -root DIR <repo>:<path> ...
//	linkcheck stamp  -repos links/repos.txt -root DIR <repo>:<path>
//
// Each repo in repos.txt is read from DIR/<host>/<path of its URL>.
//
// Exit codes: 0 pass, 1 problems found (check only), 2 unable to check or bad
// usage.
package main

import (
	"flag"
	"fmt"
	"io"
	"os"
	"strings"
)

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

func run(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprintln(stderr, "usage: linkcheck <check|impact|stamp> -repos FILE -root DIR [<repo>:<path> ...]")
		return 2
	}
	cmd := args[0]
	fl := flag.NewFlagSet(cmd, flag.ContinueOnError)
	fl.SetOutput(stderr)
	reposFile := fl.String("repos", "", "repos.txt listing every linked repo")
	root := fl.String("root", "", "directory holding the clones as <host>/<path>")
	if err := fl.Parse(args[1:]); err != nil {
		return 2
	}
	if *reposFile == "" || *root == "" {
		fmt.Fprintln(stderr, "linkcheck: -repos and -root are required")
		return 2
	}
	data, err := os.ReadFile(*reposFile)
	if err != nil {
		fmt.Fprintln(stderr, "linkcheck: ERROR:", err)
		return 2
	}
	repos, err := LoadRepos(data, *root)
	if err != nil {
		fmt.Fprintln(stderr, "linkcheck: ERROR:", err)
		return 2
	}
	res, err := Check(repos)
	if err != nil {
		fmt.Fprintln(stderr, "linkcheck: ERROR:", err)
		return 2
	}

	switch cmd {
	case "check":
		if fl.NArg() != 0 {
			fmt.Fprintln(stderr, "linkcheck: check takes no arguments")
			return 2
		}
		return report(res, stdout)
	case "impact":
		return impact(res, fl.Args(), stdout, stderr)
	case "stamp":
		if fl.NArg() != 1 {
			fmt.Fprintln(stderr, "linkcheck: stamp takes exactly one <repo>:<path>")
			return 2
		}
		return stamp(res, fl.Arg(0), stdout, stderr)
	}
	fmt.Fprintf(stderr, "linkcheck: unknown command %q\n", cmd)
	return 2
}

func report(res Result, w io.Writer) int {
	for _, p := range res.Problems {
		fmt.Fprintln(w, p)
	}
	for _, b := range res.Orphans {
		fmt.Fprintf(w, "%-13s %s %s has no ref\n", "info:orphan", b.Pos, b.Key())
	}
	status := "PASS"
	if !res.Passed() {
		status = "FAIL"
	}
	fmt.Fprintf(w, "linkcheck: %s repos=%d files=%d blocks=%d refs=%d problems=%d orphans=%d\n",
		status, len(res.Repos), res.Files, len(res.Blocks), len(res.Refs), len(res.Problems), len(res.Orphans))
	if !res.Passed() {
		return 1
	}
	return 0
}

// splitTarget parses "<repo>:<path>".
func splitTarget(s string) (repo, path string, ok bool) {
	repo, path, ok = strings.Cut(s, ":")
	if !ok || repo == "" || path == "" {
		return "", "", false
	}
	return repo, path, true
}

func impact(res Result, targets []string, w, stderr io.Writer) int {
	if len(targets) == 0 {
		fmt.Fprintln(stderr, "linkcheck: impact takes one or more <repo>:<path>")
		return 2
	}
	drift := map[string]bool{}
	for _, p := range res.Problems {
		if p.Kind == KindDrift {
			drift[p.Pos.String()] = true
		}
	}
	for _, t := range targets {
		repo, path, ok := splitTarget(t)
		if !ok {
			fmt.Fprintf(stderr, "linkcheck: bad target %q: want <repo>:<path>\n", t)
			return 2
		}
		lines := Impact(res, repo, path)
		if len(lines) == 0 {
			fmt.Fprintf(w, "%s: no linked blocks\n", t)
			continue
		}
		for _, il := range lines {
			fmt.Fprintf(w, "%s  %s  refs=%d\n", il.Block.Key(), il.Block.Pos, len(il.Refs))
			for _, r := range il.Refs {
				state := "ok"
				if drift[r.Pos.String()] {
					state = "DRIFT"
				}
				fmt.Fprintf(w, "  %-5s %s\n", state, r.Pos)
			}
		}
	}
	return 0
}

func stamp(res Result, target string, w, stderr io.Writer) int {
	repo, path, ok := splitTarget(target)
	if !ok {
		fmt.Fprintf(stderr, "linkcheck: bad target %q: want <repo>:<path>\n", target)
		return 2
	}
	changes, err := Stamp(res, repo, path)
	if err != nil {
		fmt.Fprintln(stderr, "linkcheck:", err)
		return 2
	}
	for _, c := range changes {
		fmt.Fprintf(w, "stamped %s %s %s -> %s\n", c.Ref.Pos, c.Ref.Target, c.Ref.Hash, c.NewHash)
	}
	fmt.Fprintf(w, "linkcheck: stamped %d ref(s) in %s\n", len(changes), target)
	return 0
}
