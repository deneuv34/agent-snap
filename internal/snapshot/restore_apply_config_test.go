//go:build darwin || linux

package snapshot

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// cfgGitDirFiles walks .git itself, because gitDirFiles asks Git for
// --path-format, which Git 2.30 lacks.
func cfgGitDirFiles(t *testing.T, dir string) map[string]string {
	t.Helper()
	root := filepath.Join(dir, ".git")
	files := map[string]string{}
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		if d.IsDir() {
			files[filepath.ToSlash(rel)] = "directory"
			return nil
		}
		content, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		files[filepath.ToSlash(rel)] = fmt.Sprintf("%d bytes %x", len(content), sha256.Sum256(content))
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return files
}

func cfgFiles(t *testing.T, dir string) (index []byte, head, refs string, gitDir, worktree map[string]string) {
	t.Helper()
	gitPath := filepath.Join(dir, ".git")
	index, err := os.ReadFile(filepath.Join(gitPath, "index"))
	if err != nil {
		t.Fatal(err)
	}
	head = git(t, dir, "--git-dir="+gitPath, "rev-parse", "HEAD")
	refs = git(t, dir, "--git-dir="+gitPath, "for-each-ref")
	return index, head, refs, cfgGitDirFiles(t, dir), worktreeFiles(t, dir)
}

func cfgRefusalLeavesNothing(t *testing.T, store *Store, dir string, req RestoreRequest) {
	t.Helper()
	root := scratchRoot(t)
	assertLockFree(t, store)
	index, head, refs, gitDir, worktree := cfgFiles(t, dir)

	result, err := restoreWith(context.Background(), store, req, nil)

	if !errors.Is(err, ErrConfigChanged) || !errors.Is(err, ErrStale) || err.Error() != "repository configuration changed during the restore" {
		t.Fatalf("restore = %+v, %v; want the configuration error", result, err)
	}
	indexAfter, headAfter, refsAfter, gitDirAfter, worktreeAfter := cfgFiles(t, dir)
	if !maps.Equal(worktree, worktreeAfter) {
		t.Error("a refused restore changed the working tree")
	}
	if !bytes.Equal(index, indexAfter) || head != headAfter || refs != refsAfter {
		t.Error("a refused restore changed the real index, HEAD, or the refs")
	}
	if changes := gitDirChanges(gitDir, gitDirAfter, "objects/", "config", "config.worktree"); len(changes) > 0 {
		t.Errorf("a refused restore changed the Git directory:\n%s", strings.Join(changes, "\n"))
	}
	assertEmpty(t, root, "a refused restore")
	assertLockFree(t, store)
}

func TestRestoreRefusesAConfigurationChange(t *testing.T) {
	cases := []struct {
		name string
		// prepare runs before the plan and returns the change that seam 9 makes.
		prepare func(t *testing.T, dir string) (change func())
	}{
		{"core.worktree", func(t *testing.T, dir string) func() {
			other := t.TempDir()
			return func() { git(t, dir, "config", "core.worktree", other) }
		}},
		{"core.sparseCheckout", func(t *testing.T, dir string) func() {
			return func() { git(t, dir, "config", "core.sparseCheckout", "true") }
		}},
		{"a filter", func(t *testing.T, dir string) func() {
			return func() { git(t, dir, "config", "filter.late.clean", "cat") }
		}},
		{"a config hook", func(t *testing.T, dir string) func() {
			return func() {
				git(t, dir, "config", "hook.late.command", "true")
				git(t, dir, "config", "hook.late.event", "post-index-change")
			}
		}},
		{"an included file", func(t *testing.T, dir string) func() {
			included := filepath.Join(t.TempDir(), "included.cfg")
			if err := os.WriteFile(included, []byte("[cfg]\n\tvalue = 1\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			git(t, dir, "config", "include.path", included)
			return func() {
				if err := os.WriteFile(included, []byte("[cfg]\n\tvalue = 2\n"), 0o644); err != nil {
					t.Fatal(err)
				}
			}
		}},
		{"the global configuration", func(t *testing.T, dir string) func() {
			home := t.TempDir()
			t.Setenv("HOME", home)
			t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
			return func() { git(t, dir, "config", "--global", "cfg.value", "1") }
		}},
		{"the worktree scope", func(t *testing.T, dir string) func() {
			git(t, dir, "config", "extensions.worktreeConfig", "true")
			return func() { git(t, dir, "config", "--worktree", "cfg.value", "1") }
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir, store, before := restoreRepoIn(t, "sha1")
			change := tc.prepare(t, dir)
			dirtyTheTree(t, dir)
			req := requestFor(t, store, before.ID, WholeTree())
			atSeam(t, "9", change)

			cfgRefusalLeavesNothing(t, store, dir, req)
		})
	}

	t.Run("a control with no change", func(t *testing.T) {
		dir, store, before := restoreRepoIn(t, "sha1")
		clean := worktreeFiles(t, dir)
		dirtyTheTree(t, dir)
		req := requestFor(t, store, before.ID, WholeTree())
		atSeam(t, "9", func() {})

		result := mustRestore(t, store, req)

		if result.Outcome != OutcomeApplied || !maps.Equal(clean, worktreeFiles(t, dir)) {
			t.Fatalf("outcome %s, error %q", result.Outcome, result.Error)
		}
	})
}

func TestRestoreStaysInTheResolvedWorktree(t *testing.T) {
	cases := []struct {
		name string
		set  func(t *testing.T, dir, other string)
	}{
		{"core.worktree", func(t *testing.T, dir, other string) { git(t, dir, "config", "core.worktree", other) }},
		{"core.bare", func(t *testing.T, dir, other string) { git(t, dir, "config", "core.bare", "true") }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir, store, before := restoreRepoIn(t, "sha1")
			clean := worktreeFiles(t, dir)
			dirtyTheTree(t, dir)
			req := requestFor(t, store, before.ID, WholeTree())
			other := t.TempDir()
			atSeam(t, "10.indextime", func() { tc.set(t, dir, other) })

			result := mustRestore(t, store, req)

			if result.Outcome != OutcomeApplied || result.AfterTree != req.ResultTree {
				t.Fatalf("outcome %s, error %q", result.Outcome, result.Error)
			}
			if !maps.Equal(clean, worktreeFiles(t, dir)) {
				t.Error("the write did not land in the resolved worktree")
			}
			if entries, err := os.ReadDir(other); err != nil || len(entries) > 0 {
				t.Errorf("the other directory holds %d entries, %v", len(entries), err)
			}
			assertLockFree(t, store)
		})
	}
}

func TestRestoreUnderSplitIndexLeavesTheGitDirectoryUnchanged(t *testing.T) {
	for _, format := range objectFormats {
		t.Run(format, func(t *testing.T) {
			dir, store, before := restoreRepoIn(t, format)
			git(t, dir, "config", "core.splitIndex", "true")
			git(t, dir, "update-index", "--split-index")
			pattern := filepath.Join(git(t, dir, "rev-parse", "--absolute-git-dir"), "sharedindex.*")
			shared, err := filepath.Glob(pattern)
			if err != nil || len(shared) == 0 {
				t.Fatalf("the real index is not split: %v %v", shared, err)
			}
			monthAgo := time.Now().Add(-30 * 24 * time.Hour)
			for _, path := range shared {
				if err := os.Chtimes(path, monthAgo, monthAgo); err != nil {
					t.Fatal(err)
				}
			}
			dirtyTheTree(t, dir)
			req := requestFor(t, store, before.ID, scopeOf(t, "dir"))
			assertLockFree(t, store)
			root := scratchRoot(t)
			gitDir := cfgGitDirFiles(t, dir)
			index, err := os.ReadFile(filepath.Join(dir, ".git", "index"))
			if err != nil {
				t.Fatal(err)
			}

			result := mustRestore(t, store, req)

			if result.Outcome != OutcomeApplied || result.AfterTree != req.ResultTree {
				t.Fatalf("outcome %s, error %q", result.Outcome, result.Error)
			}
			if changes := gitDirChanges(gitDir, cfgGitDirFiles(t, dir), "objects/"); len(changes) > 0 {
				t.Errorf("the restore changed the Git directory outside objects:\n%s", strings.Join(changes, "\n"))
			}
			if now, _ := filepath.Glob(pattern); len(now) != len(shared) {
				t.Errorf("the shared index files went from %v to %v", shared, now)
			}
			if after, err := os.ReadFile(filepath.Join(dir, ".git", "index")); err != nil || !bytes.Equal(index, after) {
				t.Errorf("the real index changed: %v", err)
			}
			assertEmpty(t, root, "a restore")
			git(t, dir, "status", "--porcelain")
		})
	}
}

func cfgReplacementTree(t *testing.T, dir, tree string) string {
	t.Helper()
	index := filepath.Join(t.TempDir(), "index")
	run := func(stdin string, args ...string) string {
		cmd := gitCommand(dir, append(sanitizedEnv(), "GIT_INDEX_FILE="+index), args...)
		cmd.Stdin = strings.NewReader(stdin)
		out, err := cmd.Output()
		if err != nil {
			t.Fatalf("git %v: %v", args, err)
		}
		return strings.TrimSpace(string(out))
	}
	run("", "read-tree", tree)
	changed := run("replaced\n", "hash-object", "-w", "--stdin")
	extra := run("extra\n", "hash-object", "-w", "--stdin")
	run("", "update-index", "--add", "--cacheinfo", "100644,"+changed+",dir/change.txt")
	run("", "update-index", "--add", "--cacheinfo", "100644,"+extra+",cfg-extra.txt")
	return run("", "write-tree")
}

func TestRestoreIgnoresReplaceRefs(t *testing.T) {
	for _, format := range objectFormats {
		t.Run(format, func(t *testing.T) {
			dir, store, before := restoreRepoIn(t, format)
			clean := worktreeFiles(t, dir)
			tree := get(t, store, before.ID).Tree
			replacement := cfgReplacementTree(t, dir, tree)
			git(t, dir, "replace", tree, replacement)
			if listed := git(t, dir, "ls-tree", "-r", "--name-only", tree); !strings.Contains(listed, "cfg-extra.txt") {
				t.Fatalf("the replace ref does not change what plain Git reads: %s", listed)
			}
			dirtyTheTree(t, dir)
			req := requestFor(t, store, before.ID, WholeTree())

			result := mustRestore(t, store, req)

			if result.Outcome != OutcomeApplied || result.AfterTree != req.ResultTree || req.ResultTree != tree {
				t.Fatalf("outcome %s, error %q, after %s, want %s", result.Outcome, result.Error, result.AfterTree, tree)
			}
			files := worktreeFiles(t, dir)
			if _, made := files["cfg-extra.txt"]; made {
				t.Error("the restore created a path that only the replacement tree holds")
			}
			if !maps.Equal(clean, files) {
				t.Error("the working tree is not the snapshot's")
			}
		})
	}
}

func cfgTraceGit(t *testing.T) (trace string) {
	t.Helper()
	realGit, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	bin := t.TempDir()
	trace = filepath.Join(t.TempDir(), "trace")
	script := fmt.Sprintf("#!/bin/sh\nGIT_TRACE2_EVENT=%q\nexport GIT_TRACE2_EVENT\nexec %q \"$@\"\n", trace, realGit)
	if err := os.WriteFile(filepath.Join(bin, "git"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	return trace
}

func cfgWorkerStarts(t *testing.T, trace string) int {
	t.Helper()
	data, err := os.ReadFile(trace)
	if os.IsNotExist(err) {
		return 0
	}
	if err != nil {
		t.Fatal(err)
	}
	starts := 0
	for _, line := range strings.Split(string(data), "\n") {
		if strings.Contains(line, `"event":"child_start"`) && strings.Contains(line, `"checkout--worker"`) {
			starts++
		}
	}
	return starts
}

const cfgManyFiles = 200

func cfgManyFilesRepo(t *testing.T) (dir string, store *Store, before Snapshot) {
	t.Helper()
	dir = testRepo(t)
	for i := range cfgManyFiles {
		writeFile(t, dir, fmt.Sprintf("many/f%03d.txt", i), "original\n")
	}
	git(t, dir, "add", "-A")
	git(t, dir, "commit", "-m", "many files")
	store = newStore(t, dir)
	return dir, store, create(t, store, "before")
}

func cfgWorkerConfig(t *testing.T, dir string) {
	t.Helper()
	git(t, dir, "config", "checkout.workers", "4")
	git(t, dir, "config", "checkout.thresholdForParallelism", "1")
}

func cfgRequireParallelCheckout(t *testing.T, trace string) {
	t.Helper()
	dir, _, _ := cfgManyFilesRepo(t)
	if err := os.RemoveAll(filepath.Join(dir, "many")); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(trace); err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	cfgWorkerConfig(t, dir)
	git(t, dir, "checkout", "--", ".")
	if cfgWorkerStarts(t, trace) == 0 {
		t.Skip("this Git starts no checkout--worker under checkout.workers=4, so there is no control")
	}
	if err := os.Remove(trace); err != nil {
		t.Fatal(err)
	}
}

func cfgScratchIndexRun(t *testing.T, dir string, pins []string, args ...string) {
	t.Helper()
	index := filepath.Join(t.TempDir(), "index")
	cmd := exec.Command("git", append(pins, args...)...)
	cmd.Dir = dir
	cmd.Env = append(sanitizedEnv(), "GIT_INDEX_FILE="+index)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
}

type cfgProgramKind struct {
	name string
	// late installs it after the step-10 configuration read, which the
	// fingerprint cannot see.
	late    bool
	install func(t *testing.T, dir, log string)
}

func cfgInstallHookFile(t *testing.T, dir, log string) {
	t.Helper()
	logScript(t, filepath.Join(dir, ".git", "hooks", "post-index-change"), "hook-file", log, "")
}

func cfgInstallConfigHook(name string) func(t *testing.T, dir, log string) {
	return func(t *testing.T, dir, log string) {
		t.Helper()
		git(t, dir, "config", "hook."+name+".command", fmt.Sprintf("echo config-hook >> '%s'", filepath.ToSlash(log)))
		git(t, dir, "config", "hook."+name+".event", "post-index-change")
	}
}

func cfgInstallFsmonitor(t *testing.T, dir, log string) {
	t.Helper()
	hook := filepath.Join(t.TempDir(), "fsmonitor")
	logScript(t, hook, "fsmonitor", log, "token\\0/\\0")
	git(t, dir, "config", "core.fsmonitor", filepath.ToSlash(hook))
	git(t, dir, "config", "core.fsmonitorHookVersion", "2")
}

// Shows that plain Git starts the program in a scratch repository, so an empty
// log after a restore means something.
func cfgRequireProgramRuns(t *testing.T, install func(t *testing.T, dir, log string), pins ...string) {
	t.Helper()
	dir := testRepo(t)
	writeFile(t, dir, "tracked.txt", "changed\n")
	log := filepath.Join(t.TempDir(), "runs")
	install(t, dir, log)
	cfgScratchIndexRun(t, dir, nil, "read-tree", "HEAD")
	cfgScratchIndexRun(t, dir, nil, "add", "-A", "--", ".")
	if got := runs(t, log); len(got) == 0 {
		t.Skip("plain Git never ran the program, so there is no control")
	}
	if len(pins) == 0 {
		return
	}
	if err := os.Remove(log); err != nil {
		t.Fatal(err)
	}
	cfgScratchIndexRun(t, dir, pins, "read-tree", "HEAD")
	cfgScratchIndexRun(t, dir, pins, "add", "-A", "--", ".")
	if got := runs(t, log); len(got) == 0 {
		return
	}
	t.Skip("this Git has no hook.<event>.enabled, so a hook added after the read cannot be stopped")
}

func cfgSparseRemovesFiles(t *testing.T) {
	t.Helper()
	dir := testRepo(t)
	writeFile(t, dir, "dir/in.txt", "in\n")
	git(t, dir, "add", "-A")
	git(t, dir, "commit", "-m", "two directories")
	git(t, dir, "config", "core.sparseCheckout", "true")
	if err := os.MkdirAll(filepath.Join(dir, ".git", "info"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".git", "info", "sparse-checkout"), []byte("/dir/\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	git(t, dir, "read-tree", "-m", "-u", "HEAD")
	if _, err := os.Stat(filepath.Join(dir, "tracked.txt")); err == nil {
		t.Skip("plain Git leaves a file outside the sparse pattern, so there is no control")
	}
}

func TestRestoreHoldsItsPinsAfterTheConfigurationRead(t *testing.T) {
	t.Run("sparse checkout keeps the unplanned files", func(t *testing.T) {
		cfgSparseRemovesFiles(t)
		dir, store, before := restoreRepoIn(t, "sha1")
		dirtyTheTree(t, dir)
		req := requestFor(t, store, before.ID, scopeOf(t, "dir"))
		files := worktreeFiles(t, dir)
		atSeam(t, "10.indextime", func() {
			git(t, dir, "config", "core.sparseCheckout", "true")
			if err := os.MkdirAll(filepath.Join(dir, ".git", "info"), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, ".git", "info", "sparse-checkout"), []byte("/dir/\n"), 0o644); err != nil {
				t.Fatal(err)
			}
		})

		result := mustRestore(t, store, req)

		if result.Outcome != OutcomeApplied || len(result.Unplanned) != 0 {
			t.Fatalf("outcome %s, unplanned %v, error %q", result.Outcome, result.Unplanned, result.Error)
		}
		after := worktreeFiles(t, dir)
		for path, state := range files {
			if path != "dir" && !strings.HasPrefix(path, "dir/") && after[path] != state {
				t.Errorf("%s was %q and is now %q", path, state, after[path])
			}
		}
	})

	kinds := []cfgProgramKind{
		{name: "a hook file in place from the start", install: cfgInstallHookFile},
		{name: "a hook file added after the read", late: true, install: cfgInstallHookFile},
		{name: "a config hook added after the read", late: true, install: cfgInstallConfigHook("late")},
		{name: "a config hook named at step 5", install: cfgInstallConfigHook("early")},
		{name: "an fsmonitor hook added after the read", late: true, install: cfgInstallFsmonitor},
	}
	for _, kind := range kinds {
		t.Run(kind.name+" never runs", func(t *testing.T) {
			var pins []string
			if kind.name == "a config hook added after the read" {
				pins = []string{"-c", "hook.post-index-change.enabled=false"}
			}
			cfgRequireProgramRuns(t, kind.install, pins...)
			dir, store, before := restoreRepoIn(t, "sha1")
			log := filepath.Join(t.TempDir(), "runs")
			if !kind.late {
				kind.install(t, dir, log)
			}
			dirtyTheTree(t, dir)
			req := requestFor(t, store, before.ID, scopeOf(t, "dir"))
			if kind.late {
				atSeam(t, "10.indextime", func() { kind.install(t, dir, log) })
			}

			result := mustRestore(t, store, req)

			if result.Outcome != OutcomeApplied {
				t.Fatalf("outcome %s, error %q", result.Outcome, result.Error)
			}
			if got := runs(t, log); len(got) > 0 {
				t.Errorf("the restore ran %d repository programs: %v", len(got), got)
			}
		})
	}

	t.Run("parallel checkout workers never start", func(t *testing.T) {
		trace := cfgTraceGit(t)
		cfgRequireParallelCheckout(t, trace)
		dir, store, before := cfgManyFilesRepo(t)
		clean := worktreeFiles(t, dir)
		for i := range cfgManyFiles {
			writeFile(t, dir, fmt.Sprintf("many/f%03d.txt", i), "edited\n")
		}
		req := requestFor(t, store, before.ID, WholeTree())
		if err := os.Remove(trace); err != nil && !os.IsNotExist(err) {
			t.Fatal(err)
		}
		atSeam(t, "10.indextime", func() { cfgWorkerConfig(t, dir) })

		result := mustRestore(t, store, req)

		if result.Outcome != OutcomeApplied || result.Totals.Planned != cfgManyFiles || !maps.Equal(clean, worktreeFiles(t, dir)) {
			t.Fatalf("outcome %s, planned %d, error %q", result.Outcome, result.Totals.Planned, result.Error)
		}
		if starts := cfgWorkerStarts(t, trace); starts != 0 {
			t.Errorf("the restore started %d checkout--worker processes", starts)
		}
	})
}

func TestPlanRunsNoFsmonitorOnReads(t *testing.T) {
	dir, store, before := restoreRepoIn(t, "sha1")
	log := filepath.Join(t.TempDir(), "runs")
	cfgInstallFsmonitor(t, dir, log)
	git(t, dir, "update-index", "--fsmonitor")
	git(t, dir, "status", "--porcelain")
	realIndex := filepath.Join(dir, ".git", "index")
	if index, err := os.ReadFile(realIndex); err != nil || !bytes.Contains(index, []byte("FSMN")) {
		t.Fatalf("the real index has no fsmonitor extension: %v", err)
	}
	dirtyTheTree(t, dir)

	clear := func() {
		if err := os.Remove(log); err != nil && !os.IsNotExist(err) {
			t.Fatal(err)
		}
	}
	clear()
	git(t, dir, "ls-files", "-z", "-s", "-v")
	git(t, dir, "diff-index", "--cached", "HEAD")
	if got := runs(t, log); len(got) == 0 {
		t.Skip("plain Git runs no fsmonitor hook on a read of this index, so there is no control")
	}
	clear()

	if _, err := store.PlanRestore(context.Background(), before.ID, PlanQuery{Scope: WholeTree()}); err != nil {
		t.Fatal(err)
	}
	if got := runs(t, log); len(got) > 0 {
		t.Errorf("a plan ran the fsmonitor hook %d times", len(got))
	}

	req := requestFor(t, store, before.ID, WholeTree())
	result := mustRestore(t, store, req)

	if result.Outcome != OutcomeApplied {
		t.Fatalf("outcome %s, error %q", result.Outcome, result.Error)
	}
	if got := runs(t, log); len(got) > 0 {
		t.Errorf("a plan and a restore ran the fsmonitor hook %d times", len(got))
	}
	if index, err := os.ReadFile(realIndex); err != nil || !bytes.Contains(index, []byte("FSMN")) {
		t.Errorf("the real index lost its fsmonitor extension: %v", err)
	}
}
