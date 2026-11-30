//go:build darwin || linux

package snapshot

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"sort"
	"strings"
	"syscall"
	"testing"
	"time"
	"unicode/utf8"
)

const wrForgedName = "x\nEntry 'q' not uptodate. Cannot merge.\ny"

type wrSetting struct{ key, value string }

func wrRepo(t *testing.T, settings []wrSetting, files map[string]string) (string, *Store, Snapshot) {
	t.Helper()
	dir := testRepo(t)
	for _, s := range settings {
		git(t, dir, "config", s.key, s.value)
	}
	for name, content := range files {
		writeFile(t, dir, name, content)
	}
	git(t, dir, "add", "-A")
	git(t, dir, "commit", "-m", "tracked files")
	store := newStore(t, dir)
	return dir, store, create(t, store, "before")
}

// A user that can create a file in a 0555 directory, such as root, is not bound by it.
func wrReadOnly(t *testing.T, dir, rel string) {
	t.Helper()
	path := filepath.Join(dir, rel)
	if err := os.Chmod(path, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(path, 0o755) })
	probe := filepath.Join(path, "wr-probe")
	if f, err := os.Create(probe); err == nil {
		f.Close()
		_ = os.Remove(probe)
		t.Skip("directory permissions do not bind this user")
	}
}

func wrGitWrapper(t *testing.T, body string) {
	t.Helper()
	realGit, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	bin := t.TempDir()
	script := fmt.Sprintf("#!/bin/sh\nREAL=%q\n%s\nexec \"$REAL\" \"$@\"\n", realGit, body)
	if err := os.WriteFile(filepath.Join(bin, "git"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
}

func wrExists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}

func wrRead(t *testing.T, dir, name string) string {
	t.Helper()
	got, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil {
		t.Fatal(err)
	}
	return string(got)
}

func wrWantLists(t *testing.T, result RestoreResult, target, current, neither, unplanned []string) {
	t.Helper()
	for _, l := range []struct {
		name      string
		got, want []string
		total     int
	}{
		{"at_target", result.AtTarget, target, result.Totals.AtTarget},
		{"at_current", result.AtCurrent, current, result.Totals.AtCurrent},
		{"at_neither", result.AtNeither, neither, result.Totals.AtNeither},
		{"unplanned", result.Unplanned, unplanned, result.Totals.Unplanned},
	} {
		if l.got == nil || !slices.Equal(l.got, l.want) {
			t.Errorf("%s = %q (nil %v), want %q", l.name, l.got, l.got == nil, l.want)
		}
		if l.total != len(l.want) {
			t.Errorf("totals.%s = %d, want %d", l.name, l.total, len(l.want))
		}
	}
	if planned := len(target) + len(current) + len(neither); result.Totals.Planned != planned {
		t.Errorf("totals.planned = %d, want %d", result.Totals.Planned, planned)
	}
}

func wrCommandOutput(dir string, args ...string) (string, int) {
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(sanitizedEnv(), "GIT_AUTHOR_NAME=Test", "GIT_AUTHOR_EMAIL=test@example.com", "GIT_COMMITTER_NAME=Test", "GIT_COMMITTER_EMAIL=test@example.com")
	out, err := cmd.CombinedOutput()
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return string(out), exit.ExitCode()
	}
	if err != nil {
		return err.Error(), -1
	}
	return string(out), 0
}

func wrCheckout(t *testing.T, dir, tree string) (files map[string]string, out string, code int) {
	t.Helper()
	oracle := filepath.Join(t.TempDir(), "oracle")
	if out, err := exec.Command("cp", "-a", dir, oracle).CombinedOutput(); err != nil {
		t.Fatalf("copy the repository: %v: %s", err, out)
	}
	git(t, oracle, "add", "-A")
	git(t, oracle, "commit", "-q", "--allow-empty", "-m", "current")
	commit := git(t, oracle, "commit-tree", tree, "-p", "HEAD", "-m", "snapshot")
	out, code = wrCommandOutput(oracle, "checkout", "-q", commit)
	return worktreeFiles(t, oracle), out, code
}

func wrPlannedNames(prefix string, from, to int) []string {
	names := make([]string, 0, to-from)
	for i := from; i < to; i++ {
		names = append(names, fmt.Sprintf("%s%d", prefix, i))
	}
	return names
}

func wrFirst(paths []string, n int) []string {
	sorted := slices.Clone(paths)
	sort.Strings(sorted)
	return sorted[:min(n, len(sorted))]
}

func wrChmod(t *testing.T, dir, name string, mode os.FileMode) {
	t.Helper()
	if err := os.Chmod(filepath.Join(dir, name), mode); err != nil {
		t.Fatal(err)
	}
}

func TestRestoreAfterGitStartsIgnoresCleanupFailures(t *testing.T) {
	injected := errors.New("injected failure")
	cases := []struct {
		name      string
		operation string
		inject    func(t *testing.T, armed *bool)
	}{
		{"the write lock line", "write the lock line", func(t *testing.T, armed *bool) {
			real := writeLockLine
			replaceVar(t, &writeLockLine, func(f *os.File, role lockRole, id int) error {
				if *armed && role == lockWrite {
					return injected
				}
				return real(f, role, id)
			})
		}},
		{"the truncation before LOCK_UN", "end the restore lock", func(t *testing.T, armed *bool) {
			real := truncateLockFile
			replaceVar(t, &truncateLockFile, func(f *os.File) error {
				if *armed {
					return injected
				}
				return real(f)
			})
		}},
		{"LOCK_UN", "end the restore lock", func(t *testing.T, armed *bool) {
			real := flockFile
			replaceVar(t, &flockFile, func(f *os.File, how int) error {
				if *armed && how == syscall.LOCK_UN {
					return injected
				}
				return real(f, how)
			})
		}},
		{"the scratch removal", "remove the scratch directory", func(t *testing.T, armed *bool) {
			real := removeScratch
			replaceVar(t, &removeScratch, func(path string) error {
				if *armed {
					return injected
				}
				return real(path)
			})
		}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			dir, store, before := restoreRepoIn(t, "sha1")
			clean := worktreeFiles(t, dir)
			dirtyTheTree(t, dir)
			req := requestFor(t, store, before.ID, WholeTree())
			scratchRoot(t)
			var log bytes.Buffer
			replaceVar(t, &restoreLog, io.Writer(&log))
			armed := false
			c.inject(t, &armed)

			armed = true
			result := mustRestore(t, store, req)
			armed = false

			if result.Outcome != OutcomeApplied || result.Error != "" || result.AfterTree != req.ResultTree {
				t.Fatalf("outcome %s, error %q, after %s; want applied at %s", result.Outcome, result.Error, result.AfterTree, req.ResultTree)
			}
			if !maps.Equal(clean, worktreeFiles(t, dir)) {
				t.Fatal("the working tree is not the snapshot's")
			}
			want := fmt.Sprintf("agent-snap: restore: %s: %v\n", c.operation, injected)
			if log.String() != want {
				t.Fatalf("the core logged %q, want %q", log.String(), want)
			}
			assertLockFree(t, store)
		})
	}
}

func TestRestoreAfterGitStartsAlwaysAnswersWithAResult(t *testing.T) {
	edit := func(t *testing.T, dir string, names ...string) {
		for _, name := range names {
			writeFile(t, dir, name, "edited after step 8\n")
		}
	}

	t.Run("two edited paths", func(t *testing.T) {
		dir, store, before := restoreRepoIn(t, "sha1")
		dirtyTheTree(t, dir)
		req := requestFor(t, store, before.ID, WholeTree())
		atSeam(t, "9", func() { edit(t, dir, "dir/change.txt", "tracked.txt") })

		result := mustRestore(t, store, req)

		if result.Outcome != OutcomeStopped || !strings.HasPrefix(result.Error, "git exited with status 128") {
			t.Fatalf("outcome %s, error %q", result.Outcome, result.Error)
		}
		wrWantLists(t, result, nil, []string{"dir/remove.txt", "dir/sub/new.go", "new.txt"}, []string{"dir/change.txt", "tracked.txt"}, nil)
		assertLockFree(t, store)
	})
	t.Run("three edited paths", func(t *testing.T) {
		dir, store, before := restoreRepoIn(t, "sha1")
		dirtyTheTree(t, dir)
		req := requestFor(t, store, before.ID, WholeTree())
		atSeam(t, "9", func() { edit(t, dir, "dir/change.txt", "new.txt", "tracked.txt") })

		result := mustRestore(t, store, req)

		if result.Outcome != OutcomeStopped {
			t.Fatalf("outcome %s, error %q", result.Outcome, result.Error)
		}
		wrWantLists(t, result, nil, []string{"dir/remove.txt", "dir/sub/new.go"}, []string{"dir/change.txt", "new.txt", "tracked.txt"}, nil)
	})
	t.Run("a clean filter that prints to standard error, with every entry racy", func(t *testing.T) {
		dir, store, before := wrRepo(t, []wrSetting{{"filter.noisy.clean", "cat; echo noise-from-the-clean-filter >&2"}}, map[string]string{
			".gitattributes": "*.txt filter=noisy\n",
			"a.txt":          "a-snapshot\n",
			"b.txt":          "b-snapshot\n",
			"c.txt":          "c-snapshot\n",
		})
		for _, name := range []string{"a.txt", "b.txt", "c.txt"} {
			writeFile(t, dir, name, strings.Replace(name, ".txt", "-current-side\n", 1))
		}
		req := requestFor(t, store, before.ID, WholeTree())
		// An index time of 1 makes every entry racy, so Git runs the clean filter on a.txt before it reaches the first edited path.
		replaceVar(t, &lockFileTime, func(time.Time) time.Time { return time.Unix(1, 0) })
		atSeam(t, "9", func() {
			writeFile(t, dir, "b.txt", "b-edited-later\n")
			writeFile(t, dir, "c.txt", "c-edited-later\n")
		})

		result := mustRestore(t, store, req)

		if result.Outcome != OutcomeStopped || !strings.HasPrefix(result.Error, "git exited with status 128") {
			t.Fatalf("outcome %s, error %q", result.Outcome, result.Error)
		}
		wrWantLists(t, result, nil, []string{"a.txt"}, []string{"b.txt", "c.txt"}, nil)
		if !strings.Contains(result.Error, "noise-from-the-clean-filter") {
			t.Errorf("the error lacks what the filter printed: %q", result.Error)
		}
	})
}

func TestRestoreAfterGitStartsAnswersAForgedFailureAsAResult(t *testing.T) {
	forged := "ro/" + wrForgedName

	t.Run("a modify in a read-only directory and two deletes", func(t *testing.T) {
		dir, store, before := wrRepo(t, nil, map[string]string{forged: "snapshot\n"})
		writeFile(t, dir, forged, "current\n")
		writeFile(t, dir, "gone1.txt", "one\n")
		writeFile(t, dir, "gone2.txt", "two\n")
		wrReadOnly(t, dir, "ro")
		req := requestFor(t, store, before.ID, WholeTree())

		result := mustRestore(t, store, req)

		if result.Outcome != OutcomeStopped || !strings.HasPrefix(result.Error, "git exited with status 128") {
			t.Fatalf("outcome %s, error %q", result.Outcome, result.Error)
		}
		wrWantLists(t, result, []string{"gone1.txt", "gone2.txt"}, []string{forged}, nil, nil)
		if wrExists(filepath.Join(dir, "gone1.txt")) || wrExists(filepath.Join(dir, "gone2.txt")) {
			t.Fatal("a planned delete is still on disk")
		}
		assertLockFree(t, store)
	})
	t.Run("deletes only", func(t *testing.T) {
		dir, store, before := wrRepo(t, nil, map[string]string{"keep.txt": "keep\n"})
		writeFile(t, dir, forged, "current\n")
		writeFile(t, dir, "gone1.txt", "one\n")
		wrReadOnly(t, dir, "ro")
		req := requestFor(t, store, before.ID, WholeTree())

		result := mustRestore(t, store, req)

		if result.Outcome != OutcomeUnknown || result.Error != "" || result.AfterTree == "" || result.AfterTree == req.ResultTree {
			t.Fatalf("outcome %s, error %q, after %s", result.Outcome, result.Error, result.AfterTree)
		}
		wrWantLists(t, result, []string{"gone1.txt"}, []string{forged}, nil, nil)
	})
	t.Run("a required smudge filter that fails", func(t *testing.T) {
		dir, store, before := wrRepo(t, []wrSetting{
			{"filter.fail.clean", "cat"},
			{"filter.fail.smudge", "cat >/dev/null; exit 1"},
			{"filter.fail.required", "true"},
		}, map[string]string{".gitattributes": "*y filter=fail\n", wrForgedName: "snapshot\n"})
		writeFile(t, dir, wrForgedName, "current\n")
		req := requestFor(t, store, before.ID, WholeTree())

		result := mustRestore(t, store, req)

		if result.Outcome != OutcomeStopped || !strings.HasPrefix(result.Error, "git exited with status 128") {
			t.Fatalf("outcome %s, error %q", result.Outcome, result.Error)
		}
		wrWantLists(t, result, nil, nil, []string{wrForgedName}, nil)
		if wrExists(filepath.Join(dir, wrForgedName)) {
			t.Fatal("Git left the old file in place")
		}
	})
}

func wrReadOnlyRestore(t *testing.T) (string, *Store, RestoreRequest) {
	t.Helper()
	dir, store, before := wrRepo(t, nil, map[string]string{
		"src/zz/f":    "f-snapshot\n",
		"src/zz/g":    "g-snapshot\n",
		"src/zz2.txt": "z-snapshot\n",
		"src/new.go":  "package src\n",
		"other.txt":   "other\n",
	})
	writeFile(t, dir, "src/zz/f", "f-current\n")
	writeFile(t, dir, "src/zz/g", "g-current\n")
	writeFile(t, dir, "src/zz2.txt", "z-current\n")
	writeFile(t, dir, "other.txt", "other, edited outside the scope\n")
	if err := os.Remove(filepath.Join(dir, "src/new.go")); err != nil {
		t.Fatal(err)
	}
	wrReadOnly(t, dir, "src/zz")
	return dir, store, requestFor(t, store, before.ID, scopeOf(t, "src"))
}

func TestRestoreAReadOnlyDirectoryStopsWithTheSection86Lists(t *testing.T) {
	dir, store, req := wrReadOnlyRestore(t)
	root := scratchRoot(t)

	result := mustRestore(t, store, req)

	wantError := "git exited with status 128\n" +
		"error: unable to unlink old 'src/zz/f': Permission denied\n" +
		"error: unable to unlink old 'src/zz/g': Permission denied"
	if result.Outcome != OutcomeStopped || result.Error != wantError {
		t.Fatalf("outcome %s, error %q\nwant stopped with %q", result.Outcome, result.Error, wantError)
	}
	if result.AfterTree == "" || result.AfterTree == req.ResultTree || result.AfterTree == req.CurrentTree {
		t.Fatalf("after tree %s, result %s, current %s", result.AfterTree, req.ResultTree, req.CurrentTree)
	}
	if !slices.Equal(result.Paths, []string{"src"}) {
		t.Fatalf("paths %v", result.Paths)
	}
	wrWantLists(t, result, []string{"src/new.go", "src/zz2.txt"}, []string{"src/zz/f", "src/zz/g"}, nil, nil)
	if result.Totals != (RestoreTotals{Planned: 4, AtTarget: 2, AtCurrent: 2}) {
		t.Fatalf("totals %+v", result.Totals)
	}
	for name, want := range map[string]string{
		"src/zz/f": "f-current\n", "src/zz/g": "g-current\n", "src/zz2.txt": "z-snapshot\n",
		"src/new.go": "package src\n", "other.txt": "other, edited outside the scope\n",
	} {
		if got := wrRead(t, dir, name); got != want {
			t.Errorf("%s holds %q, want %q", name, got, want)
		}
	}
	assertEmpty(t, root, "a stopped restore")
	assertLockFree(t, store)
}

func TestRestoreWritesAPlannedModifyThatSomeoneRemovedAfterStepEight(t *testing.T) {
	dir, store, before := restoreRepoIn(t, "sha1")
	clean := worktreeFiles(t, dir)
	dirtyTheTree(t, dir)
	req := requestFor(t, store, before.ID, WholeTree())
	atSeam(t, "9", func() {
		if err := os.Remove(filepath.Join(dir, "dir/change.txt")); err != nil {
			t.Error(err)
		}
	})

	result := mustRestore(t, store, req)

	if result.Outcome != OutcomeApplied || result.Error != "" || result.AfterTree != req.ResultTree {
		t.Fatalf("outcome %s, error %q, after %s", result.Outcome, result.Error, result.AfterTree)
	}
	wrWantLists(t, result, []string{"dir/change.txt", "dir/remove.txt", "dir/sub/new.go", "new.txt", "tracked.txt"}, nil, nil, nil)
	if !maps.Equal(clean, worktreeFiles(t, dir)) {
		t.Fatal("the working tree is not the snapshot's")
	}
	backup := get(t, store, req.Backup)
	if held := git(t, dir, "cat-file", "blob", backup.Commit+":dir/change.txt"); held != "agent edit" {
		t.Fatalf("the backup holds %q for the removed file, want the capture's %q", held, "agent edit")
	}
}

func TestRestoreAGitFailureWhoseCaptureEqualsTheResultTreeIsUnknown(t *testing.T) {
	dir, store, before := wrRepo(t, []wrSetting{
		{"filter.sm.clean", "cat"},
		{"filter.sm.smudge", "rm -f \"$GIT_INDEX_FILE.lock\"; cat"},
	}, map[string]string{
		".gitattributes": "*.sm filter=sm\n",
		"a.sm":           "snapshot\n",
		"b.txt":          "b-snapshot\n",
	})
	writeFile(t, dir, "a.sm", "current\n")
	writeFile(t, dir, "b.txt", "b-current\n")
	req := requestFor(t, store, before.ID, WholeTree())

	result := mustRestore(t, store, req)

	if result.Outcome != OutcomeUnknown || result.AfterTree != req.ResultTree {
		t.Fatalf("outcome %s, after %s, error %q; want unknown at %s", result.Outcome, result.AfterTree, result.Error, req.ResultTree)
	}
	if !strings.HasPrefix(result.Error, "git exited with status 128") || !strings.Contains(result.Error, "unable to write new index file") {
		t.Fatalf("error %q", result.Error)
	}
	wrWantLists(t, result, []string{"a.sm", "b.txt"}, nil, nil, nil)
	if got := wrRead(t, dir, "a.sm"); got != "snapshot\n" {
		t.Fatalf("a.sm holds %q", got)
	}
	if repeat := mustRestore(t, store, req); repeat.Outcome != OutcomeAlreadyApplied {
		t.Fatalf("a repeat answers %s", repeat.Outcome)
	}
}

func TestRestoreACaptureFailureAfterTheWriteIsUnknownWithNoAfterTree(t *testing.T) {
	captureFails := func(t *testing.T) string {
		fired := filepath.Join(t.TempDir(), "fired")
		wrGitWrapper(t, fmt.Sprintf("case \"$GIT_INDEX_FILE\" in */after-index) echo fired >> %q; echo 'injected capture failure' >&2; exit 97;; esac", fired))
		return fired
	}
	listingFails := func(t *testing.T) string {
		dir := t.TempDir()
		fired, marker := filepath.Join(dir, "fired"), filepath.Join(dir, "marker")
		wrGitWrapper(t, fmt.Sprintf("if [ -e %q ]; then for a in \"$@\"; do case \"$a\" in --git-dir=*evidence.git) echo fired >> %q; echo 'injected listing failure' >&2; exit 97;; esac; done; fi", marker, fired))
		atSeam(t, "10", func() {
			if err := os.WriteFile(marker, nil, 0o644); err != nil {
				t.Error(err)
			}
		})
		return fired
	}
	assertUnknown := func(t *testing.T, store *Store, req RestoreRequest, fired string, wantError string, wantPlanned int) {
		t.Helper()
		root := scratchRoot(t)
		result, err := restoreWith(context.Background(), store, req, nil)
		if err != nil {
			t.Fatalf("a restore whose Git started returned the error %v", err)
		}
		if !wrExists(fired) {
			t.Fatal("the injected failure never fired")
		}
		if result.Outcome != OutcomeUnknown || result.AfterTree != "" {
			t.Fatalf("outcome %s, after %q; want unknown and none", result.Outcome, result.AfterTree)
		}
		if wantError == "" && result.Error != "" || wantError != "" && !strings.HasPrefix(result.Error, wantError) {
			t.Fatalf("error %q, want one that starts with %q", result.Error, wantError)
		}
		if result.Totals != (RestoreTotals{Planned: wantPlanned}) {
			t.Fatalf("totals %+v, want only planned %d", result.Totals, wantPlanned)
		}
		unplanned := result
		unplanned.Totals.Planned = 0
		wrWantLists(t, unplanned, nil, nil, nil, nil)
		out, _ := json.Marshal(result)
		if strings.Contains(string(out), "after_tree") || !strings.Contains(string(out), "\"at_target\":[]") {
			t.Fatalf("result JSON %s", out)
		}
		assertEmpty(t, root, "a restore whose capture failed")
		assertLockFree(t, store)
	}

	t.Run("Git exited zero", func(t *testing.T) {
		dir, store, before := restoreRepoIn(t, "sha1")
		clean := worktreeFiles(t, dir)
		dirtyTheTree(t, dir)
		req := requestFor(t, store, before.ID, WholeTree())
		fired := captureFails(t)

		assertUnknown(t, store, req, fired, "", 5)

		if !maps.Equal(clean, worktreeFiles(t, dir)) {
			t.Fatal("the write did not run to its end")
		}
	})
	t.Run("Git failed", func(t *testing.T) {
		_, store, req := wrReadOnlyRestore(t)
		fired := captureFails(t)

		assertUnknown(t, store, req, fired, "git exited with status 128\nerror: unable to unlink old", 4)
	})
	t.Run("the tree cannot be listed, Git exited zero", func(t *testing.T) {
		dir, store, before := wrRepo(t, nil, map[string]string{"a.txt": "a\n"})
		writeFile(t, dir, "a.txt", "current\n")
		req := requestFor(t, store, before.ID, WholeTree())
		fired := listingFails(t)
		atSeam(t, "10", func() { writeFile(t, dir, "made-during-the-write.txt", "x\n") })

		assertUnknown(t, store, req, fired, "", 1)
	})
	t.Run("the tree cannot be listed, Git failed", func(t *testing.T) {
		_, store, req := wrReadOnlyRestore(t)
		fired := listingFails(t)

		assertUnknown(t, store, req, fired, "git exited with status 128\nerror: unable to unlink old", 4)
	})
}

func TestRestoreAKillOfGitPartWayLeavesATreeThatANewRestoreCompletes(t *testing.T) {
	b := newBlocker(t)
	dir, store, before := wrRepo(t, []wrSetting{
		{"filter.slow.clean", "cat"},
		{"filter.slow.smudge", b.wait + "; cat"},
	}, map[string]string{
		".gitattributes": "*.slow filter=slow\n",
		"aa.txt":         "aa-snapshot\n",
		"mm.slow":        "mm-snapshot\n",
		"zz.txt":         "zz-snapshot\n",
	})
	clean := worktreeFiles(t, dir)
	for _, name := range []string{"aa.txt", "mm.slow", "zz.txt"} {
		writeFile(t, dir, name, "current\n")
	}
	req := requestFor(t, store, before.ID, WholeTree())

	done := make(chan RestoreResult, 1)
	go func() {
		result, err := restoreWith(context.Background(), store, req, nil)
		if err != nil {
			t.Errorf("restore: %v", err)
		}
		done <- result
	}()
	waitFor := func(what string, ready func() bool) {
		t.Helper()
		for deadline := time.Now().Add(20 * time.Second); !ready(); time.Sleep(10 * time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatalf("timed out waiting for %s", what)
			}
		}
	}
	waitFor("the smudge filter", func() bool { return wrExists(b.started) })
	var group int
	line := regexp.MustCompile("^write ([1-9][0-9]*)\n$")
	waitFor("the write line in the lock file", func() bool {
		held, _ := os.ReadFile(store.restoreLockPath())
		m := line.FindSubmatch(held)
		if m == nil {
			return false
		}
		fmt.Sscan(string(m[1]), &group)
		return true
	})
	if err := syscall.Kill(-group, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	var first RestoreResult
	select {
	case first = <-done:
	case <-time.After(30 * time.Second):
		t.Fatal("the restore did not answer after its Git was killed")
	}

	if first.Outcome != OutcomeStopped || !strings.HasPrefix(first.Error, "git died from signal ") {
		t.Fatalf("outcome %s, error %q", first.Outcome, first.Error)
	}
	wrWantLists(t, first, []string{"aa.txt"}, []string{"zz.txt"}, []string{"mm.slow"}, nil)
	if maps.Equal(clean, worktreeFiles(t, dir)) {
		t.Fatal("the killed write left the snapshot's tree")
	}
	assertLockFree(t, store)

	if err := os.WriteFile(b.release, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	next := requestFor(t, store, before.ID, WholeTree())
	if next.ResultTree != req.ResultTree || next.CurrentTree == req.CurrentTree {
		t.Fatalf("the new plan binds current %s and result %s", next.CurrentTree, next.ResultTree)
	}
	second := mustRestore(t, store, next)
	if second.Outcome != OutcomeApplied || second.AfterTree != req.ResultTree {
		t.Fatalf("outcome %s, after %s, error %q", second.Outcome, second.AfterTree, second.Error)
	}
	if !maps.Equal(clean, worktreeFiles(t, dir)) {
		t.Fatal("the second restore did not reach the snapshot's tree")
	}
}

func TestRestoreMatchesGitCheckoutOfTheResult(t *testing.T) {
	cases := []struct {
		name     string
		settings []wrSetting
		before   map[string]string
		modes    map[string]os.FileMode
		dirty    map[string]string
		dirtyDo  func(t *testing.T, dir string)
		want     map[string]string
	}{
		{
			name:   "a .gitattributes change to an end-of-line rule",
			before: map[string]string{".gitattributes": "*.txt text eol=crlf\n", "a.txt": "line 1\r\nline 2\r\n"},
			dirty:  map[string]string{".gitattributes": "*.txt -text\n", "a.txt": "plain\n"},
			want:   map[string]string{"a.txt": "line 1\r\nline 2\r\n"},
		},
		{
			name:   "a .gitattributes change that drops an end-of-line rule",
			before: map[string]string{".gitattributes": "*.txt -text\n", "a.txt": "line 1\nline 2\n"},
			dirty:  map[string]string{".gitattributes": "*.txt text eol=crlf\n", "a.txt": "other 1\r\nother 2\r\n"},
			want:   map[string]string{"a.txt": "line 1\nline 2\n"},
		},
		{
			name: "a smudge filter",
			settings: []wrSetting{
				{"filter.low.clean", "tr a-z A-Z"}, {"filter.low.smudge", "tr A-Z a-z"}, {"filter.low.required", "true"},
			},
			before: map[string]string{".gitattributes": "*.low filter=low\n", "x.low": "hello\n"},
			dirty:  map[string]string{"x.low": "goodbye\n"},
			want:   map[string]string{"x.low": "hello\n"},
		},
		{
			name:     "line endings under core.autocrlf",
			settings: []wrSetting{{"core.autocrlf", "true"}},
			before:   map[string]string{"win.txt": "one\r\ntwo\r\n"},
			dirty:    map[string]string{"win.txt": "unix\n"},
			want:     map[string]string{"win.txt": "one\r\ntwo\r\n"},
		},
		{
			name:    "the executable bit",
			before:  map[string]string{"run.sh": "#!/bin/sh\n", "plain.txt": "plain\n"},
			modes:   map[string]os.FileMode{"run.sh": 0o755},
			dirty:   map[string]string{"run.sh": "#!/bin/sh\necho edited\n", "plain.txt": "plain, edited\n"},
			dirtyDo: func(t *testing.T, dir string) { wrChmod(t, dir, "run.sh", 0o644); wrChmod(t, dir, "plain.txt", 0o755) },
			want:    map[string]string{"run.sh": "#!/bin/sh\n", "plain.txt": "plain\n"},
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			dir := testRepo(t)
			for _, s := range c.settings {
				git(t, dir, "config", s.key, s.value)
			}
			for name, content := range c.before {
				writeFile(t, dir, name, content)
			}
			for name, mode := range c.modes {
				wrChmod(t, dir, name, mode)
			}
			git(t, dir, "add", "-A")
			git(t, dir, "commit", "-m", "tracked files")
			store := newStore(t, dir)
			snap := create(t, store, "before")
			for name, content := range c.dirty {
				writeFile(t, dir, name, content)
			}
			if c.dirtyDo != nil {
				c.dirtyDo(t, dir)
			}
			req := requestFor(t, store, snap.ID, WholeTree())
			oracle, out, code := wrCheckout(t, dir, req.ResultTree)
			if code != 0 {
				t.Fatalf("git checkout of the result exited %d: %s", code, out)
			}

			result := mustRestore(t, store, req)

			if result.Outcome != OutcomeApplied || result.AfterTree != req.ResultTree {
				t.Fatalf("outcome %s, after %s, error %q", result.Outcome, result.AfterTree, result.Error)
			}
			if got := worktreeFiles(t, dir); !maps.Equal(got, oracle) {
				t.Fatalf("the restore and git checkout differ:\nrestore  %v\ncheckout %v", got, oracle)
			}
			for name, content := range c.want {
				if got := wrRead(t, dir, name); got != content {
					t.Errorf("%s holds %q, want %q", name, got, content)
				}
			}
			for name, mode := range c.modes {
				if info, err := os.Stat(filepath.Join(dir, name)); err != nil || info.Mode().Perm() != mode {
					t.Errorf("%s is %v, %v; want %v", name, info, err, mode)
				}
			}
		})
	}
}

func TestRestoreAGitattributesChangeLeavesAPathWithAnUnchangedBlobAsGitCheckoutDoes(t *testing.T) {
	dir, store, before := wrRepo(t, nil, map[string]string{".gitattributes": "*.txt -text\n", "a.txt": "line 1\nline 2\n"})
	writeFile(t, dir, ".gitattributes", "*.txt text eol=crlf\n")
	writeFile(t, dir, "a.txt", "line 1\r\nline 2\r\n")
	req := requestFor(t, store, before.ID, WholeTree())
	oracle, out, code := wrCheckout(t, dir, req.ResultTree)
	if code != 0 {
		t.Fatalf("git checkout of the result exited %d: %s", code, out)
	}

	result := mustRestore(t, store, req)

	if got := worktreeFiles(t, dir); !maps.Equal(got, oracle) {
		t.Fatalf("the restore and git checkout differ:\nrestore  %v\ncheckout %v", got, oracle)
	}
	if result.Outcome != OutcomeUnknown || result.Error != "" {
		t.Fatalf("outcome %s, error %q", result.Outcome, result.Error)
	}
	wrWantLists(t, result, []string{".gitattributes"}, nil, nil, []string{"a.txt"})
	if got := wrRead(t, dir, "a.txt"); got != "line 1\r\nline 2\r\n" {
		t.Fatalf("a.txt holds %q", got)
	}
}

func TestRestoreAfterHeadMovedFromCRLFToLFUnderAutocrlfIsUnknown(t *testing.T) {
	dir := testRepo(t)
	git(t, dir, "config", "core.autocrlf", "false")
	writeFile(t, dir, "f.txt", "one\r\ntwo\r\n")
	git(t, dir, "add", "f.txt")
	git(t, dir, "commit", "-m", "crlf")
	git(t, dir, "config", "core.autocrlf", "true")
	store := newStore(t, dir)
	snap := create(t, store, "before")
	if held := git(t, dir, "cat-file", "-s", get(t, store, snap.ID).Tree+":f.txt"); held != "10" {
		t.Fatalf("the snapshot holds f.txt with %s bytes, want its 10 CRLF bytes", held)
	}
	git(t, dir, "config", "core.autocrlf", "false")
	writeFile(t, dir, "f.txt", "one\ntwo\n")
	git(t, dir, "add", "f.txt")
	git(t, dir, "commit", "-m", "lf")
	git(t, dir, "config", "core.autocrlf", "true")
	writeFile(t, dir, "f.txt", "edited\n")
	req := requestFor(t, store, snap.ID, WholeTree())

	result := mustRestore(t, store, req)

	if result.Outcome != OutcomeUnknown || result.Error != "" {
		t.Fatalf("outcome %s, error %q; want unknown with Git's exit 0", result.Outcome, result.Error)
	}
	if result.AfterTree == "" || result.AfterTree == req.ResultTree || result.AfterTree == req.CurrentTree {
		t.Fatalf("after tree %s, result %s, current %s", result.AfterTree, req.ResultTree, req.CurrentTree)
	}
	wrWantLists(t, result, nil, nil, []string{"f.txt"}, nil)
	if got := wrRead(t, dir, "f.txt"); got != "one\r\ntwo\r\n" {
		t.Fatalf("f.txt holds %q, want the snapshot's bytes", got)
	}
	wantRefusal(t, store, req, ErrStale)
}

func TestRestoreACreatedPathBelowAnNFDDirectoryIsApplied(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("needs APFS, which treats the two spellings of a name as one")
	}
	nfc, nfd := "café", "café"
	dir := testRepo(t)
	git(t, dir, "config", "core.precomposeunicode", "true")
	writeFile(t, dir, ".gitignore", "ign.log\n")
	git(t, dir, "add", ".gitignore")
	git(t, dir, "commit", "-m", "ignore")
	writeFile(t, dir, nfc+"/y", "y\n")
	store := newStore(t, dir)
	snap := create(t, store, "before")
	if err := os.RemoveAll(filepath.Join(dir, nfc)); err != nil {
		t.Fatal(err)
	}
	writeFile(t, dir, nfd+"/ign.log", "ignored\n")
	if entries, err := os.ReadDir(dir); err != nil || !slices.ContainsFunc(entries, func(e os.DirEntry) bool { return e.Name() == nfd }) {
		t.Skipf("the volume does not keep the decomposed spelling: %v", err)
	}
	req := requestFor(t, store, snap.ID, WholeTree())

	result := mustRestore(t, store, req)

	if result.Outcome != OutcomeApplied || result.AfterTree != req.ResultTree {
		t.Fatalf("outcome %s, after %s, error %q", result.Outcome, result.AfterTree, result.Error)
	}
	wrWantLists(t, result, []string{nfc + "/y"}, nil, nil, nil)
	if got := wrRead(t, dir, nfd+"/y"); got != "y\n" {
		t.Fatalf("y holds %q", got)
	}
	if got := wrRead(t, dir, nfd+"/ign.log"); got != "ignored\n" {
		t.Fatalf("the ignored file holds %q", got)
	}
}

func TestRestoreAConcurrentChangeThatMakesTheWriteDifferIsUnknown(t *testing.T) {
	dir, store, before := wrRepo(t, []wrSetting{
		{"filter.sm.clean", "cat"},
		{"filter.sm.smudge", "echo concurrent > made-during-the-write.txt; cat"},
	}, map[string]string{".gitattributes": "*.sm filter=sm\n", "a.sm": "snapshot\n"})
	writeFile(t, dir, "a.sm", "current\n")
	req := requestFor(t, store, before.ID, WholeTree())

	result := mustRestore(t, store, req)

	if result.Outcome != OutcomeUnknown || result.Error != "" || result.AfterTree == "" || result.AfterTree == req.ResultTree {
		t.Fatalf("outcome %s, error %q, after %s", result.Outcome, result.Error, result.AfterTree)
	}
	wrWantLists(t, result, []string{"a.sm"}, nil, nil, []string{"made-during-the-write.txt"})
	if got := wrRead(t, dir, "a.sm"); got != "snapshot\n" {
		t.Fatalf("a.sm holds %q", got)
	}
}

func TestRestoreCapsEachListAtOneHundredPathsAndKeepsTheTotals(t *testing.T) {
	t.Run("at_target", func(t *testing.T) {
		files := map[string]string{}
		names := wrPlannedNames("n", 1, 131)
		for _, name := range names {
			files[name] = "created\n"
		}
		dir, store, before := wrRepo(t, nil, files)
		for _, name := range names {
			if err := os.Remove(filepath.Join(dir, name)); err != nil {
				t.Fatal(err)
			}
		}
		req := requestFor(t, store, before.ID, WholeTree())

		result := mustRestore(t, store, req)

		if result.Outcome != OutcomeApplied {
			t.Fatalf("outcome %s, error %q", result.Outcome, result.Error)
		}
		if result.Totals != (RestoreTotals{Planned: 130, AtTarget: 130}) {
			t.Fatalf("totals %+v", result.Totals)
		}
		if want := wrFirst(names, 100); !slices.Equal(result.AtTarget, want) {
			t.Fatalf("at_target %q, want the first 100 in byte order %q", result.AtTarget, want)
		}
	})
	t.Run("at_current and at_neither", func(t *testing.T) {
		files := map[string]string{}
		names := wrPlannedNames("p", 100, 360)
		for _, name := range names {
			files[name] = "snapshot\n"
		}
		dir, store, before := wrRepo(t, nil, files)
		var edited, untouched []string
		for i, name := range names {
			writeFile(t, dir, name, "current\n")
			if i%2 == 0 {
				edited = append(edited, name)
			} else {
				untouched = append(untouched, name)
			}
		}
		req := requestFor(t, store, before.ID, WholeTree())
		atSeam(t, "9", func() {
			for _, name := range edited {
				writeFile(t, dir, name, "edited after step 8\n")
			}
		})

		result := mustRestore(t, store, req)

		if result.Outcome != OutcomeStopped {
			t.Fatalf("outcome %s, error %q", result.Outcome, result.Error)
		}
		if result.Totals != (RestoreTotals{Planned: 260, AtCurrent: 130, AtNeither: 130}) {
			t.Fatalf("totals %+v", result.Totals)
		}
		if want := wrFirst(untouched, 100); !slices.Equal(result.AtCurrent, want) {
			t.Fatalf("at_current %q, want %q", result.AtCurrent, want)
		}
		if want := wrFirst(edited, 100); !slices.Equal(result.AtNeither, want) {
			t.Fatalf("at_neither %q, want %q", result.AtNeither, want)
		}
	})
	unplanned := func(t *testing.T, extra ...string) {
		dir, store, before := wrRepo(t, nil, map[string]string{"a.txt": "snapshot\n"})
		writeFile(t, dir, "a.txt", "current\n")
		req := requestFor(t, store, before.ID, WholeTree())
		names := append(wrPlannedNames("u", 100, 230), extra...)
		atSeam(t, "9", func() {
			for _, name := range names {
				if err := os.WriteFile(filepath.Join(dir, name), []byte("x\n"), 0o644); err != nil {
					t.Skipf("this file system refuses %q: %v", name, err)
				}
			}
		})

		result := mustRestore(t, store, req)

		if result.Outcome != OutcomeUnknown {
			t.Fatalf("outcome %s, error %q", result.Outcome, result.Error)
		}
		if result.Totals != (RestoreTotals{Planned: 1, AtTarget: 1, Unplanned: len(names)}) {
			t.Fatalf("totals %+v", result.Totals)
		}
		want := wrFirst(names, 100)
		for i, name := range want {
			want[i] = strings.ToValidUTF8(name, "�")
		}
		if !slices.Equal(result.Unplanned, want) {
			t.Fatalf("unplanned %q, want %q", result.Unplanned, want)
		}
		for _, path := range result.Unplanned {
			if !utf8.ValidString(path) {
				t.Errorf("unplanned holds %q, which is not valid UTF-8", path)
			}
		}
		if _, err := json.Marshal(result); err != nil {
			t.Fatal(err)
		}
	}
	t.Run("unplanned", func(t *testing.T) { unplanned(t) })
	t.Run("unplanned with a path that is not valid UTF-8", func(t *testing.T) {
		unplanned(t, "bad\xffname", "u150\xfe")
	})
}

func TestRestoreAppliedStandsWhenANonRequiredSmudgeFilterFails(t *testing.T) {
	for _, c := range []struct {
		name, clean, smudge, printed, disk, status string
		outcome                                    RestoreOutcome
		atTarget, atNeither                        []string
	}{
		{"the filter exits non-zero", "cat", "cat >/dev/null; echo TRANSFORMED; exit 1", "failed 1", "snapshot\n", "", OutcomeApplied, []string{"a.sm"}, nil},
		{"the filter dies by a signal", "cat", "cat >/dev/null; kill -9 $$", "died of signal 9", "snapshot\n", "", OutcomeApplied, []string{"a.sm"}, nil},
		{"the clean filter does not map the raw blob back", "sed 's/^/C:/'", "cat >/dev/null; exit 1", "failed 1", "C:snapshot\n", "M a.sm", OutcomeUnknown, nil, []string{"a.sm"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir, store, before := wrRepo(t, []wrSetting{{"filter.sm.clean", c.clean}, {"filter.sm.smudge", c.smudge}}, map[string]string{
				".gitattributes": "*.sm filter=sm\n",
				"a.sm":           "snapshot\n",
			})
			writeFile(t, dir, "a.sm", "current\n")
			req := requestFor(t, store, before.ID, WholeTree())
			oracle, out, code := wrCheckout(t, dir, req.ResultTree)
			if code != 0 || !strings.Contains(out, "external filter") || !strings.Contains(out, c.printed) {
				t.Fatalf("git checkout of the result exited %d and printed %q", code, out)
			}

			printed := filepath.Join(t.TempDir(), "write-stderr")
			status := filepath.Join(t.TempDir(), "write-status")
			wrGitWrapper(t, fmt.Sprintf("case \" $* \" in *' read-tree -m -u '*) \"$REAL\" \"$@\" 2>>%q; rc=$?; echo $rc >> %q; exit $rc;; esac", printed, status))
			result := mustRestore(t, store, req)

			if got, _ := os.ReadFile(status); string(got) != "0\n" {
				t.Fatalf("the write's Git exited %q", got)
			}
			if got, _ := os.ReadFile(printed); !strings.Contains(string(got), "external filter") || !strings.Contains(string(got), c.printed) {
				t.Fatalf("the write's Git printed %q", got)
			}
			if result.Outcome != c.outcome || result.Error != "" {
				t.Fatalf("outcome %s, error %q, want %s with no error", result.Outcome, result.Error, c.outcome)
			}
			wrWantLists(t, result, c.atTarget, nil, c.atNeither, nil)
			if got := wrRead(t, dir, "a.sm"); got != c.disk {
				t.Fatalf("a.sm holds %q, want the raw blob %q", got, c.disk)
			}
			if got := worktreeFiles(t, dir); !maps.Equal(got, oracle) {
				t.Fatalf("the restore and git checkout differ:\nrestore  %v\ncheckout %v", got, oracle)
			}
			if c.outcome == OutcomeApplied {
				if result.AfterTree != req.ResultTree {
					t.Fatalf("after tree %s, want %s", result.AfterTree, req.ResultTree)
				}
				if repeat := mustRestore(t, store, req); repeat.Outcome != OutcomeAlreadyApplied {
					t.Fatalf("a repeat answers %s", repeat.Outcome)
				}
			} else {
				wantRefusal(t, store, req, ErrStale)
			}
			if porcelain := git(t, dir, "status", "--porcelain"); porcelain != c.status {
				t.Fatalf("git status after the restore is %q, want %q", porcelain, c.status)
			}
		})
	}
}
