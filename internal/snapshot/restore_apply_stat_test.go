//go:build darwin || linux

package snapshot

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"
)

const (
	stPlanned = "dir/change.txt"
	stEdit    = "agent EDIT\n"
)

func stName(i int) string { return fmt.Sprintf("f%03d.txt", i) }

func stRepo(t *testing.T, n int) (string, *Store, Snapshot) {
	t.Helper()
	dir := testRepo(t)
	for i := range n {
		writeFile(t, dir, stName(i), "one\n")
	}
	git(t, dir, "add", "-A")
	git(t, dir, "commit", "-m", "files")
	store := newStore(t, dir)
	before := create(t, store, "before")
	for i := range n {
		writeFile(t, dir, stName(i), "two\n")
	}
	return dir, store, before
}

func stNewestChange(t *testing.T, dir string) time.Time {
	t.Helper()
	var newest time.Time
	err := filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if path == filepath.Join(dir, ".git") {
			return filepath.SkipDir
		}
		info, err := os.Lstat(path)
		if err != nil {
			return err
		}
		if c := changeTime(info.Sys().(*syscall.Stat_t)); c.After(newest) {
			newest = c
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return newest
}

func stWaitUntil(t *testing.T, when time.Time) {
	t.Helper()
	for deadline := time.Now().Add(time.Until(when) + 5*time.Second); time.Now().Before(when); time.Sleep(2 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the clock did not reach", when)
		}
	}
}

// Waits until the newest change lies in an earlier second than any later lock,
// so no planned path is racy or has a change time in T's second.
func stAge(t *testing.T, dir string) {
	t.Helper()
	stWaitUntil(t, time.Unix(stNewestChange(t, dir).Unix()+1, 0).Add(50*time.Millisecond))
}

func stChangeSecond(t *testing.T, path string) int64 {
	t.Helper()
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	return changeTime(info.Sys().(*syscall.Stat_t)).Unix()
}

func stRecordT(t *testing.T) *time.Time {
	t.Helper()
	var got time.Time
	replaceVar(t, &lockFileTime, func(changed time.Time) time.Time { got = changed; return changed })
	return &got
}

func stSetTimes(t *testing.T, path string, at time.Time) {
	t.Helper()
	if err := os.Chtimes(path, at, at); err != nil {
		t.Fatal(err)
	}
}

func stEditKeepingTimes(t *testing.T, path, content string) {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if int(info.Size()) != len(content) {
		t.Fatalf("the edit holds %d bytes, the file %d", len(content), info.Size())
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	stSetTimes(t, path, info.ModTime())
}

// Creating the marker changes nothing that the configuration fingerprint reads.
type stFilter struct{ marker, log string }

func stInstallFilter(t *testing.T, dir string) stFilter {
	t.Helper()
	root := t.TempDir()
	f := stFilter{marker: filepath.Join(root, "marker"), log: filepath.Join(root, "runs")}
	script := filepath.Join(root, "filter.sh")
	body := fmt.Sprintf("#!/bin/sh\nif [ -e '%s' ]; then printf '%%s\\n' \"$1\" >> '%s'; fi\ncat\n", f.marker, f.log)
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	git(t, dir, "config", "filter.stlog.clean", fmt.Sprintf("sh '%s' %%f", script))
	attributes := filepath.Join(dir, ".git", "info", "attributes")
	if err := os.MkdirAll(filepath.Dir(attributes), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(attributes, []byte("f*.txt filter=stlog\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	return f
}

func (f stFilter) arm(t *testing.T) {
	t.Helper()
	if err := os.WriteFile(f.marker, nil, 0o644); err != nil {
		t.Errorf("create the marker: %v", err)
	}
}

func (f stFilter) runs(t *testing.T) []string {
	t.Helper()
	data, err := os.ReadFile(f.log)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		t.Errorf("read the filter log: %v", err)
		return nil
	}
	return strings.Split(strings.TrimSuffix(string(data), "\n"), "\n")
}

func stScratchIndex(t *testing.T, root string) string {
	t.Helper()
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 1 {
		t.Errorf("the scratch root holds %d entries, %v", len(entries), err)
		return ""
	}
	return filepath.Join(root, entries[0].Name(), captureIndexName)
}

func stInternal(err error) bool {
	for _, known := range []error{ErrStale, ErrNotApplicable, ErrBackupMismatch, ErrResultMismatch, ErrRestoreBusy, ErrNotFound, ErrNoScope, ErrInvalidID, ErrGitTooOld, context.Canceled} {
		if errors.Is(err, known) {
			return false
		}
	}
	return err != nil
}

func stGitWrote(t *testing.T, log string) bool {
	t.Helper()
	return slices.ContainsFunc(recordedRuns(t, log), func(run recordedRun) bool {
		return slices.Contains(run.args, "read-tree") && slices.Contains(run.args, "-m") && slices.Contains(run.args, "-u")
	})
}

type stRefusal struct {
	t     *testing.T
	store *Store
	root  string
	log   string
	steps *[]string
}

func stExpectRefusal(t *testing.T, store *Store) stRefusal {
	t.Helper()
	return stRefusal{t: t, store: store, root: scratchRoot(t), log: recordGit(t), steps: recordSeams(t)}
}

func (r stRefusal) check(req RestoreRequest) error {
	r.t.Helper()
	result, err := restoreWith(context.Background(), r.store, req, nil)
	if err == nil {
		r.t.Fatalf("restore ended in %s, want a refusal", result.Outcome)
	}
	if len(recordedRuns(r.t, r.log)) == 0 {
		r.t.Fatal("the recording Git saw no command")
	}
	if stGitWrote(r.t, r.log) {
		r.t.Fatal("Git ran the write")
	}
	for _, point := range []string{"10.signals", "10", "11"} {
		if slices.Contains(*r.steps, point) {
			r.t.Fatalf("the restore reached %s: %v", point, *r.steps)
		}
	}
	assertEmpty(r.t, r.root, "a refused restore")
	return err
}

func stDirtyRepo(t *testing.T) (string, *Store, Snapshot) {
	t.Helper()
	dir, store, before := restoreRepoIn(t, "sha1")
	dirtyTheTree(t, dir)
	return dir, store, before
}

func TestRestoreKeepsAnEditUnderWeakStatConfig(t *testing.T) {
	hookRuns := filepath.Join(t.TempDir(), "runs")
	hook := filepath.Join(t.TempDir(), "fsmonitor")
	if err := os.WriteFile(hook, []byte(fmt.Sprintf("#!/bin/sh\necho run >> '%s'\nprintf '\\0'\n", hookRuns)), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct{ name, key, value string }{
		{"the defaults", "", ""},
		{"core.trustctime=false", "core.trustctime", "false"},
		{"core.checkStat=minimal", "core.checkStat", "minimal"},
		{"core.ignoreStat=true", "core.ignoreStat", "true"},
		{"an fsmonitor hook that reports no changes", "core.fsmonitor", hook},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir, store, before := restoreRepoIn(t, "sha1")
			dirtyTheTree(t, dir)
			if c.key != "" {
				git(t, dir, "config", c.key, c.value)
			}
			stAge(t, dir)
			req := requestFor(t, store, before.ID, WholeTree())
			var held map[string]string
			atSeam(t, "9", func() {
				stEditKeepingTimes(t, filepath.Join(dir, stPlanned), stEdit)
				held = worktreeFiles(t, dir)
			})

			result := mustRestore(t, store, req)

			if result.Outcome != OutcomeStopped {
				t.Fatalf("outcome %s, error %q, want stopped", result.Outcome, result.Error)
			}
			if !strings.HasPrefix(result.Error, "git exited with status") {
				t.Fatalf("error %q", result.Error)
			}
			if want := []string{stPlanned}; !slices.Equal(result.AtNeither, want) {
				t.Fatalf("at neither %v, want %v", result.AtNeither, want)
			}
			if want := []string{"dir/remove.txt", "dir/sub/new.go", "new.txt", "tracked.txt"}; !slices.Equal(result.AtCurrent, want) || len(result.AtTarget) != 0 {
				t.Fatalf("at current %v, at target %v, want %v", result.AtCurrent, result.AtTarget, want)
			}
			if got, _ := os.ReadFile(filepath.Join(dir, stPlanned)); string(got) != stEdit {
				t.Fatalf("the edit was overwritten, the file holds %q", got)
			}
			if !maps.Equal(held, worktreeFiles(t, dir)) {
				t.Fatal("a refusing Git changed the working tree")
			}
			if _, err := os.Stat(hookRuns); err == nil {
				t.Fatal("the fsmonitor hook ran")
			}
			assertLockFree(t, store)
		})
	}
}

func TestRestoreSetsTheIndexTimeToTheLockTime(t *testing.T) {
	dir, store, before := restoreRepoIn(t, "sha1")
	dirtyTheTree(t, dir)
	req := requestFor(t, store, before.ID, WholeTree())
	root := scratchRoot(t)
	started := changeTimeFloor()
	lockTime := stRecordT(t)
	var lockChange int64
	var index time.Time
	atSeam(t, "4", func() { lockChange = stChangeSecond(t, lockPathOf(store)) })
	atSeam(t, "10.indextime", func() {
		info, err := os.Stat(stScratchIndex(t, root))
		if err != nil {
			t.Errorf("stat the step-5 index: %v", err)
			return
		}
		index = info.ModTime()
	})

	result := mustRestore(t, store, req)

	if result.Outcome != OutcomeApplied {
		t.Fatalf("outcome %s, error %q", result.Outcome, result.Error)
	}
	if !index.Equal(*lockTime) || index.Nanosecond() != 0 || index.Unix() == 0 {
		t.Fatalf("the index time is %v, T is %v", index, *lockTime)
	}
	if lockTime.Before(started) || lockTime.Unix() > lockChange || lockChange-lockTime.Unix() > 1 {
		t.Fatalf("T is %v, the lock file's change time at step 4 is second %d, the test started at %v", *lockTime, lockChange, started)
	}
}

func TestRestoreIgnoresASetBackBeforeT(t *testing.T) {
	dir, store, before := stRepo(t, 50)
	stAge(t, dir)
	req := requestFor(t, store, before.ID, WholeTree())
	filter := stInstallFilter(t, dir)
	started := changeTimeFloor()
	lockTime := stRecordT(t)
	realStat, calls := lockFileStat, 0
	replaceLockFileStat(t, func(f *os.File) (time.Time, error) {
		calls++
		if calls == 1 {
			setBack, err := os.OpenFile(lockPathOf(store), os.O_RDWR, 0)
			if err != nil {
				t.Errorf("open the lock file: %v", err)
			} else {
				defer setBack.Close()
				if err := setBackModTime(setBack); err != nil {
					t.Errorf("set the lock file's time back: %v", err)
				}
			}
		}
		return realStat(f)
	})
	var logged []string
	atSeam(t, "9", func() { filter.arm(t) })
	atSeam(t, "10", func() { logged = filter.runs(t) })

	result := mustRestore(t, store, req)

	if result.Outcome != OutcomeApplied || result.Totals.Planned != 50 {
		t.Fatalf("outcome %s, planned %d, error %q", result.Outcome, result.Totals.Planned, result.Error)
	}
	if calls == 0 || lockTime.Before(started) {
		t.Fatalf("the set-back ran %d times, T is %v after it, the test started at %v", calls, *lockTime, started)
	}
	if len(logged) != 0 {
		t.Fatalf("the write ran the clean filter %d times: %v", len(logged), logged)
	}
}

func TestRestoreRefusesAnIndexTimeItCannotReadBack(t *testing.T) {
	for _, c := range []struct {
		name, want string
		arrange    func(t *testing.T)
	}{
		{"an index that stores T plus one second", "set index time: the index reads back as", func(t *testing.T) {
			replaceVar(t, &chtimesFile, func(name string, atime, mtime time.Time) error {
				return os.Chtimes(name, atime.Add(time.Second), mtime.Add(time.Second))
			})
		}},
		{"a T of 0", "set index time: restore time 0 is not a time Git compares", func(t *testing.T) {
			replaceVar(t, &lockFileTime, func(time.Time) time.Time { return time.Unix(0, 0) })
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir, store, before := restoreRepoIn(t, "sha1")
			dirtyTheTree(t, dir)
			req := requestFor(t, store, before.ID, WholeTree())
			files := worktreeFiles(t, dir)
			c.arrange(t)
			refusal := stExpectRefusal(t, store)

			err := refusal.check(req)
			assertLockFree(t, store)

			if !stInternal(err) || !strings.HasPrefix(err.Error(), c.want) {
				t.Fatalf("error = %v, want an internal error that starts with %q", err, c.want)
			}
			if !slices.Contains(*refusal.steps, "9") || slices.Contains(*refusal.steps, "10.indextime") {
				t.Fatalf("seams %v, want 9 and not 10.indextime", *refusal.steps)
			}
			if !maps.Equal(files, worktreeFiles(t, dir)) {
				t.Fatal("a refused restore changed the working tree")
			}
		})
	}
}

func TestRestoreComparesTheContentOfPathsChangedAtOrAfterT(t *testing.T) {
	run := func(t *testing.T, pinnedLater time.Duration) ([]string, RestoreResult) {
		dir, store, before := stRepo(t, 20)
		t0 := time.Unix(max(stNewestChange(t, dir).Unix(), time.Now().Unix())+1, 0)
		stSetTimes(t, filepath.Join(dir, "f007.txt"), t0.Add(100*time.Second))
		req := requestFor(t, store, before.ID, WholeTree())
		filter := stInstallFilter(t, dir)
		replaceVar(t, &lockFileTime, func(time.Time) time.Time { return t0.Add(pinnedLater) })
		var logged []string
		atSeam(t, "9", func() { filter.arm(t) })
		atSeam(t, "10", func() { logged = filter.runs(t) })
		result := mustRestore(t, store, req)
		return logged, result
	}

	t.Run("T one second after every change time", func(t *testing.T) {
		logged, result := run(t, 0)
		if result.Outcome != OutcomeApplied || result.Totals.Planned != 20 {
			t.Fatalf("outcome %s, planned %d, error %q", result.Outcome, result.Totals.Planned, result.Error)
		}
		if want := []string{"f007.txt"}; !slices.Equal(logged, want) {
			t.Fatalf("the write ran the clean filter for %v, want %v", logged, want)
		}
	})

	t.Run("control: T 200 seconds later makes no entry racy", func(t *testing.T) {
		logged, result := run(t, 200*time.Second)
		if result.Outcome != OutcomeApplied || len(logged) != 0 {
			t.Fatalf("outcome %s, filter runs %v", result.Outcome, logged)
		}
	})
}

func TestRestoreRunsNoCleanFilterOnUnchangedPaths(t *testing.T) {
	const files = 200
	run := func(t *testing.T, atIndexTime func(index string)) ([]string, RestoreResult) {
		dir, store, before := stRepo(t, files)
		stAge(t, dir)
		req := requestFor(t, store, before.ID, WholeTree())
		filter := stInstallFilter(t, dir)
		root := scratchRoot(t)
		var logged []string
		atSeam(t, "9", func() { filter.arm(t) })
		if atIndexTime != nil {
			atSeam(t, "10.indextime", func() { atIndexTime(stScratchIndex(t, root)) })
		}
		atSeam(t, "10", func() { logged = filter.runs(t) })
		result := mustRestore(t, store, req)
		return logged, result
	}

	t.Run("T as the index time", func(t *testing.T) {
		logged, result := run(t, nil)
		if result.Outcome != OutcomeApplied || result.Totals.Planned != files {
			t.Fatalf("outcome %s, planned %d, error %q", result.Outcome, result.Totals.Planned, result.Error)
		}
		if len(logged) != 0 {
			t.Fatalf("the write ran the clean filter %d times, the first for %s", len(logged), logged[0])
		}
	})

	t.Run("control: an index time of 1 second makes every entry racy", func(t *testing.T) {
		logged, result := run(t, func(index string) { stSetTimes(t, index, time.Unix(1, 0)) })
		if result.Outcome != OutcomeApplied {
			t.Fatalf("outcome %s, error %q", result.Outcome, result.Error)
		}
		if len(logged) != files {
			t.Fatalf("the write ran the clean filter %d times, want %d", len(logged), files)
		}
	})
}

func TestRestoreRefusesAPathRecordedWithAnOlderModificationTime(t *testing.T) {
	for _, c := range []struct {
		name string
		then func(t *testing.T, path string)
	}{
		{"set back before the capture", func(*testing.T, string) {}},
		{"saved normally after the capture, so the disk looks fine", func(t *testing.T, path string) {
			if err := os.WriteFile(path, []byte("agent edit\n"), 0o644); err != nil {
				t.Fatal(err)
			}
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir, store, before := restoreRepoIn(t, "sha1")
			dirtyTheTree(t, dir)
			req := requestFor(t, store, before.ID, WholeTree())
			path := filepath.Join(dir, stPlanned)
			files := worktreeFiles(t, dir)
			refusal := stExpectRefusal(t, store)
			atSeam(t, "4", func() { stSetTimes(t, path, time.Unix(0, 0)) })
			atSeam(t, "5", func() { c.then(t, path) })

			err := refusal.check(req)
			assertLockFree(t, store)

			if !errors.Is(err, ErrPlannedFileChanged) || !errors.Is(err, ErrStale) || err.Error() != "a planned file changed during the restore" {
				t.Fatalf("error = %v, want a planned file changed during the restore", err)
			}
			if last := (*refusal.steps)[len(*refusal.steps)-1]; last != "8.plan" {
				t.Fatalf("seams %v, want the refusal at step 8", *refusal.steps)
			}
			if !maps.Equal(files, worktreeFiles(t, dir)) {
				t.Fatal("a refused restore changed the working tree")
			}
		})
	}

	for _, c := range []struct {
		name  string
		mtime func(second int64) time.Time
		want  error
	}{
		{"a change time in T's own second is at or after T", func(int64) time.Time { return time.Unix(0, 0) }, ErrPlannedFileChanged},
		{"a modification time in T's own second is racy and not refused", func(second int64) time.Time { return time.Unix(second, 0) }, nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir, store, before := restoreRepoIn(t, "sha1")
			dirtyTheTree(t, dir)
			req := requestFor(t, store, before.ID, WholeTree())
			path := filepath.Join(dir, stPlanned)
			second := time.Now().Unix() + 2
			replaceVar(t, &lockFileTime, func(time.Time) time.Time { return time.Unix(second, 0) })
			var changed int64
			atSeam(t, "4", func() {
				stWaitUntil(t, time.Unix(second, 0).Add(50*time.Millisecond))
				stSetTimes(t, path, c.mtime(second))
				changed = stChangeSecond(t, path)
			})

			result, err := restoreWith(context.Background(), store, req, nil)

			if changed != second {
				t.Fatalf("the file's change time is in second %d, T is %d", changed, second)
			}
			switch {
			case c.want != nil && !errors.Is(err, c.want):
				t.Fatalf("restore = %+v, %v; want %v", result, err, c.want)
			case c.want == nil && (err != nil || result.Outcome != OutcomeApplied):
				t.Fatalf("restore = %+v, %v; want applied", result, err)
			}
			assertLockFree(t, store)
		})
	}
}

func TestRestoreRefusesTheRulegapSequence(t *testing.T) {
	t.Run("a same-size edit with time 0 after the capture", func(t *testing.T) {
		dir, store, before := stDirtyRepo(t)
		req := requestFor(t, store, before.ID, WholeTree())
		path := filepath.Join(dir, stPlanned)
		refusal := stExpectRefusal(t, store)
		var held map[string]string
		atSeam(t, "4", func() { stSetTimes(t, path, time.Unix(0, 0)) })
		atSeam(t, "5", func() {
			if err := os.WriteFile(path, []byte("agent edit\n"), 0o644); err != nil {
				t.Errorf("save the file: %v", err)
			}
		})
		atSeam(t, "8.plan", func() {
			stEditKeepingTimes(t, path, stEdit)
			stSetTimes(t, path, time.Unix(0, 0))
			held = worktreeFiles(t, dir)
		})

		err := refusal.check(req)
		assertLockFree(t, store)

		if !errors.Is(err, ErrPlannedFileChanged) || err.Error() != "a planned file changed during the restore" {
			t.Fatalf("error = %v, want a planned file changed during the restore", err)
		}
		if got, _ := os.ReadFile(path); string(got) != stEdit || !maps.Equal(held, worktreeFiles(t, dir)) {
			t.Fatalf("the edit did not stay, the file holds %q", got)
		}
	})

	t.Run("control: a rule that sees a change time before T lets Git overwrite the edit", func(t *testing.T) {
		const (
			overwritten = "overwritten"
			refused     = "refused"
		)
		var verdict string
		for attempt := 1; attempt <= 3 && verdict == ""; attempt++ {
			t.Run(fmt.Sprintf("attempt %d", attempt), func(t *testing.T) {
				dir, store, before := stDirtyRepo(t)
				req := requestFor(t, store, before.ID, WholeTree())
				path := filepath.Join(dir, stPlanned)
				realRecords := recordedStat
				replaceVar(t, &recordedStat, func(out string) (map[string]statRecord, error) {
					records, err := realRecords(out)
					if err == nil {
						rec := records[stPlanned]
						rec.ctime = 0
						records[stPlanned] = rec
					}
					return records, err
				})
				var recorded, edited int64
				atSeam(t, "4", func() {
					stSetTimes(t, path, time.Unix(0, 0))
					recorded = stChangeSecond(t, path)
				})
				atSeam(t, "5", func() {
					if err := os.WriteFile(path, []byte("agent edit\n"), 0o644); err != nil {
						t.Errorf("save the file: %v", err)
					}
				})
				atSeam(t, "8.plan", func() {
					stEditKeepingTimes(t, path, stEdit)
					stSetTimes(t, path, time.Unix(0, 0))
					edited = stChangeSecond(t, path)
				})
				for time.Now().Nanosecond() > 20_000_000 {
					time.Sleep(time.Millisecond)
				}

				result := mustRestore(t, store, req)

				if recorded != edited {
					t.Logf("the capture recorded change second %d and the edit landed in %d", recorded, edited)
					return
				}
				got, _ := os.ReadFile(path)
				switch {
				case result.Outcome == OutcomeApplied && string(got) == "original\n":
					verdict = overwritten
				case result.Outcome == OutcomeStopped && string(got) == stEdit:
					verdict = refused
				default:
					t.Fatalf("outcome %s, file %q, error %q", result.Outcome, got, result.Error)
				}
			})
		}
		switch verdict {
		case "":
			t.Fatal("no run of 3 shared one change-time second between the capture and the edit")
		case refused:
			t.Skip("this Git compares change times to the nanosecond, so it refuses an edit in the recorded second")
		}
	})

	t.Run("control: time 0 set more than a second before the restore", func(t *testing.T) {
		dir, store, before := stDirtyRepo(t)
		stSetTimes(t, filepath.Join(dir, stPlanned), time.Unix(0, 0))
		stAge(t, dir)
		req := requestFor(t, store, before.ID, WholeTree())

		if result := mustRestore(t, store, req); result.Outcome != OutcomeApplied {
			t.Fatalf("outcome %s, error %q", result.Outcome, result.Error)
		}
	})

	t.Run("control: Git refuses the same edit on the change time", func(t *testing.T) {
		dir, store, before := stDirtyRepo(t)
		path := filepath.Join(dir, stPlanned)
		stSetTimes(t, path, time.Unix(0, 0))
		stAge(t, dir)
		req := requestFor(t, store, before.ID, WholeTree())
		atSeam(t, "9", func() {
			stEditKeepingTimes(t, path, stEdit)
			stSetTimes(t, path, time.Unix(0, 0))
		})

		result := mustRestore(t, store, req)

		if result.Outcome != OutcomeStopped || !slices.Equal(result.AtNeither, []string{stPlanned}) {
			t.Fatalf("outcome %s, at neither %v, error %q", result.Outcome, result.AtNeither, result.Error)
		}
		if got, _ := os.ReadFile(path); string(got) != stEdit {
			t.Fatalf("the edit was overwritten, the file holds %q", got)
		}
	})
}

func TestRestoreRefusesAPlannedPathWithoutARecord(t *testing.T) {
	dir, store, before := restoreRepoIn(t, "sha1")
	dirtyTheTree(t, dir)
	req := requestFor(t, store, before.ID, WholeTree())
	files := worktreeFiles(t, dir)
	realRecords := recordedStat
	replaceVar(t, &recordedStat, func(out string) (map[string]statRecord, error) {
		records, err := realRecords(out)
		if _, ok := records[stPlanned]; err == nil && !ok {
			t.Errorf("Git recorded no stat for %s", stPlanned)
		}
		delete(records, stPlanned)
		return records, err
	})
	refusal := stExpectRefusal(t, store)

	err := refusal.check(req)
	assertLockFree(t, store)

	if want := fmt.Sprintf("read recorded stat: Git printed no record for planned path %q", stPlanned); !stInternal(err) || err.Error() != want {
		t.Fatalf("error = %v, want an internal error %q", err, want)
	}
	if !maps.Equal(files, worktreeFiles(t, dir)) {
		t.Fatal("a refused restore changed the working tree")
	}
}

func TestRestoreRefusesAFileSystemWithoutChangeTimes(t *testing.T) {
	dir, store, before := restoreRepoIn(t, "sha1")
	dirtyTheTree(t, dir)
	req := requestFor(t, store, before.ID, WholeTree())
	files := worktreeFiles(t, dir)
	realStat := lockFileStat
	replaceLockFileStat(t, changeTimeFollowsSetBack())
	refusal := stExpectRefusal(t, store)

	err := refusal.check(req)
	lockFileStat = realStat
	assertLockFree(t, store)

	if !stInternal(err) || err.Error() != "restore needs a file system that records change times" {
		t.Fatalf("error = %v, want the change-time refusal", err)
	}
	if want := []string{"1", "2", "3"}; !slices.Equal(*refusal.steps, want) {
		t.Fatalf("seams %v, want %v", *refusal.steps, want)
	}
	if !maps.Equal(files, worktreeFiles(t, dir)) {
		t.Fatal("a refused restore changed the working tree")
	}
	if got := readLockFile(t, lockPathOf(store)); got != "" {
		t.Fatalf("the refusal left %q in the lock file", got)
	}
}

func TestRestoreRefusesAPathOnAnotherDevice(t *testing.T) {
	dir, store, before := restoreRepoIn(t, "sha1")
	dirtyTheTree(t, dir)
	req := requestFor(t, store, before.ID, WholeTree())
	files := worktreeFiles(t, dir)
	realRecords := recordedStat
	replaceVar(t, &recordedStat, func(out string) (map[string]statRecord, error) {
		records, err := realRecords(out)
		rec, ok := records[stPlanned]
		if err == nil && !ok {
			t.Errorf("Git recorded no stat for %s", stPlanned)
		}
		rec.device = ^rec.device
		records[stPlanned] = rec
		return records, err
	})
	refusal := stExpectRefusal(t, store)

	err := refusal.check(req)
	assertLockFree(t, store)

	if !errors.Is(err, ErrOneFileSystem) || !stInternal(err) || err.Error() != "restore needs the git directory and the restored files on one file system" {
		t.Fatalf("error = %v, want the one file system refusal", err)
	}
	if last := (*refusal.steps)[len(*refusal.steps)-1]; last != "8.plan" {
		t.Fatalf("seams %v, want the refusal at step 8", *refusal.steps)
	}
	if !maps.Equal(files, worktreeFiles(t, dir)) {
		t.Fatal("a refused restore changed the working tree")
	}
}

func stRecord(path string, ctime, mtime int64, dev string) string {
	return fmt.Sprintf("%s\x00  ctime: %d:123\n  mtime: %d:456\n  dev: %s\tino: 7\n  uid: 501\tgid: 20\n  size: 9\tflags: 0\n", path, ctime, mtime, dev)
}

func TestRestoreParsesRecordedStat(t *testing.T) {
	good := stRecord("a.txt", 10, 20, "5")
	for _, c := range []struct {
		name string
		out  string
		want map[string]statRecord
	}{
		{"no record", "", map[string]statRecord{}},
		{"a valid record", good, map[string]statRecord{"a.txt": {ctime: 10, mtime: 20, device: 5}}},
		{"two records", good + stRecord("dir/b.txt", 30, 40, "6"), map[string]statRecord{
			"a.txt": {ctime: 10, mtime: 20, device: 5}, "dir/b.txt": {ctime: 30, mtime: 40, device: 6},
		}},
		{"a path that holds a newline", stRecord("a\nb.txt", 10, 20, "5") + good, map[string]statRecord{
			"a\nb.txt": {ctime: 10, mtime: 20, device: 5}, "a.txt": {ctime: 10, mtime: 20, device: 5},
		}},
		{"the largest 32-bit device", stRecord("a.txt", 10, 20, "4294967295"), map[string]statRecord{"a.txt": {ctime: 10, mtime: 20, device: 4294967295}}},
		{"flags in hex", strings.Replace(good, "flags: 0", "flags: 4000c000", 1), map[string]statRecord{"a.txt": {ctime: 10, mtime: 20, device: 5}}},
		{"flags of hex letters only", strings.Replace(good, "flags: 0", "flags: abcdef", 1), map[string]statRecord{"a.txt": {ctime: 10, mtime: 20, device: 5}}},
		{"flags that are not hex", strings.Replace(good, "flags: 0", "flags: 4000g000", 1), nil},
		{"empty flags", strings.Replace(good, "flags: 0", "flags: ", 1), nil},
		{"a missing line", strings.Replace(good, "  uid: 501\tgid: 20\n", "", 1), nil},
		{"a missing last line", strings.TrimSuffix(good, "  size: 9\tflags: 0\n"), nil},
		{"a wrong key", strings.Replace(good, "mtime:", "atime:", 1), nil},
		{"a negative time", strings.Replace(good, "ctime: 10", "ctime: -10", 1), nil},
		{"a non-numeric device", stRecord("a.txt", 10, 20, "five"), nil},
		{"an empty device", stRecord("a.txt", 10, 20, ""), nil},
		{"a device above 32 bits", stRecord("a.txt", 10, 20, "4294967296"), nil},
		{"trailing bytes without a NUL", good + "tail", nil},
		{"trailing bytes after a NUL", good + "tail\x00", nil},
		{"a record without a NUL", "a.txt", nil},
		{"a good record after a bad one", stRecord("a.txt", 10, 20, "x") + good, nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			got, err := parseRecordedStat(c.out)
			switch {
			case c.want == nil && err == nil:
				t.Fatalf("parsed %v, want an error", got)
			case c.want == nil && !strings.HasPrefix(err.Error(), "read recorded stat:"):
				t.Fatalf("error %q does not start with the operation", err)
			case c.want != nil && (err != nil || !maps.Equal(got, c.want)):
				t.Fatalf("parsed %v, %v; want %v", got, err, c.want)
			}
		})
	}
}

func lsFilesDebug(t *testing.T, dir string) string {
	t.Helper()
	cmd := exec.Command("git", "ls-files", "--debug", "-z")
	cmd.Dir = dir
	cmd.Env = sanitizedEnv()
	out, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	return string(out)
}

func TestRestoreReadsTheFlagsThatGitPrintsInHex(t *testing.T) {
	dir := testRepo(t)
	writeFile(t, dir, "a.txt", "a\n")
	writeFile(t, dir, "b.txt", "b\n")
	git(t, dir, "add", "-A")
	git(t, dir, "update-index", "--assume-unchanged", "a.txt")
	git(t, dir, "update-index", "--skip-worktree", "b.txt")
	git(t, dir, "update-index", "--assume-unchanged", "b.txt")
	out := lsFilesDebug(t, dir)
	for _, want := range []string{"flags: 8000\n", "flags: 4000c000\n"} {
		if !strings.Contains(out, want) {
			t.Fatalf("Git printed %q, want a line %q", out, want)
		}
	}

	records, err := parseRecordedStat(out)
	if err != nil {
		t.Fatalf("parse what Git printed: %v", err)
	}
	for _, path := range []string{"a.txt", "b.txt", "tracked.txt"} {
		if _, ok := records[path]; !ok {
			t.Errorf("no record for %q in %v", path, records)
		}
	}
}

func TestRestoreReadsTheStatThatGitRecords(t *testing.T) {
	dir := testRepo(t)
	writeFile(t, dir, "a b.txt", "a\n")
	writeFile(t, dir, "n\nl.txt", "newline\n")
	writeFile(t, dir, "dir/c.txt", "c\n")
	git(t, dir, "add", "-A")
	store := newStore(t, dir)
	out := lsFilesDebug(t, dir)

	records, err := parseRecordedStat(out)
	if err != nil {
		t.Fatalf("parse what Git printed: %v", err)
	}
	if len(records) != 4 {
		t.Fatalf("parsed %d records from %q", len(records), out)
	}
	lock := takeLock(t, store)
	device, err := lock.device()
	if err != nil {
		t.Fatal(err)
	}
	for path, rec := range records {
		info, err := os.Lstat(filepath.Join(dir, path))
		if err != nil {
			t.Fatal(err)
		}
		changed := changeTime(info.Sys().(*syscall.Stat_t)).Unix()
		if rec.ctime != changed || rec.mtime != info.ModTime().Unix() || rec.device != device {
			t.Errorf("%q: Git recorded %+v, the disk holds change %d, modification %d, and the lock file's device is %d", path, rec, changed, info.ModTime().Unix(), device)
		}
	}
}
