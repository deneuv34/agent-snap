//go:build darwin || linux

package snapshot

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"
)

const holdLockArg = "agent-snap-test-hold-lock"

// heldLock keeps the lock's file reachable, because its finalizer would close
// the descriptor and end the lock.
var heldLock *restoreLock

func init() {
	childModes[holdLockArg] = func(args []string) error {
		store, err := New(args[0])
		if err != nil {
			return err
		}
		lock, err := store.lockRestore()
		if err != nil {
			return err
		}
		heldLock = lock
		fmt.Println("locked")
		time.Sleep(time.Hour)
		return nil
	}
}

func holdLockInAnotherProcess(t *testing.T, dir string) *exec.Cmd {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	holder := exec.Command(self, holdLockArg, dir)
	out, err := holder.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := holder.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = holder.Process.Kill()
		_ = holder.Wait()
	})
	line, err := bufio.NewReader(out).ReadString('\n')
	if err != nil || line != "locked\n" {
		t.Fatalf("the holder printed %q, %v", line, err)
	}
	return holder
}

func TestCheckGitVersionAcceptsTheFloorAndAboveOnly(t *testing.T) {
	for out, want := range map[string]error{
		"git version 2.30.0\n":                 nil,
		"git version 2.54.0 (Apple Git-157)\n": nil,
		"git version 2.45.1.windows.1\n":       nil,
		"git version 3.0.1\n":                  nil,
		"git version 2.29.3\n":                 ErrGitTooOld,
		"git version 2.9.5\n":                  ErrGitTooOld,
		"git version 1.9.0\n":                  ErrGitTooOld,
		"git version 2.100.0\n":                nil,
	} {
		if err := checkGitVersion(out); !errors.Is(err, want) || (want == nil && err != nil) {
			t.Errorf("%q: %v, want %v", out, err, want)
		}
	}
	for _, out := range []string{"", "git version\n", "not git 2.40.0\n"} {
		if err := checkGitVersion(out); err == nil || errors.Is(err, ErrGitTooOld) {
			t.Errorf("%q: %v, want an error that is not ErrGitTooOld", out, err)
		}
	}
}

func TestRestoreRefusesAnOldGitBeforeAnyOtherGitWork(t *testing.T) {
	dir, store, before := restoreRepoIn(t, "sha1")
	dirtyTheTree(t, dir)
	req := requestFor(t, store, before.ID, WholeTree())
	bin, log := t.TempDir(), filepath.Join(t.TempDir(), "runs")
	script := fmt.Sprintf("#!/bin/sh\necho \"$@\" >> %q\nif [ \"$1\" = version ]; then echo 'git version 2.29.3'; exit 0; fi\nexit 99\n", log)
	if err := os.WriteFile(filepath.Join(bin, "git"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))

	wantRefusal(t, store, req, ErrGitTooOld)

	if got, _ := os.ReadFile(log); string(got) != "version\n" {
		t.Fatalf("Git ran %q, want only version", got)
	}
}

func TestCheckRestoreMachineRefusesWhatStepTwoRefuses(t *testing.T) {
	if err := CheckRestoreMachine(context.Background()); err != nil {
		t.Fatalf("this machine's Git: %v", err)
	}
	fakeGit := func(t *testing.T, versionLine string) {
		t.Helper()
		bin := t.TempDir()
		script := fmt.Sprintf("#!/bin/sh\necho '%s'\n", versionLine)
		if err := os.WriteFile(filepath.Join(bin, "git"), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
		t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	}
	t.Run("a Git older than 2.30", func(t *testing.T) {
		fakeGit(t, "git version 2.29.3")
		if err := CheckRestoreMachine(context.Background()); !errors.Is(err, ErrGitTooOld) {
			t.Fatalf("error = %v, want %v", err, ErrGitTooOld)
		}
	})
	t.Run("a version that does not parse", func(t *testing.T) {
		fakeGit(t, "not a version")
		err := CheckRestoreMachine(context.Background())
		if err == nil || errors.Is(err, ErrGitTooOld) || !strings.Contains(err.Error(), "read git version") {
			t.Fatalf("error = %v, want a read git version failure", err)
		}
	})
	t.Run("a Git that cannot run", func(t *testing.T) {
		t.Setenv("PATH", t.TempDir())
		err := CheckRestoreMachine(context.Background())
		if err == nil || !strings.HasPrefix(err.Error(), "read git version: ") {
			t.Fatalf("error = %v, want a read git version failure", err)
		}
	})
}

func TestRestoreWriteWaitFailureNamesItself(t *testing.T) {
	end := (&restoreWrite{cmd: exec.Command("git", "version")}).wait()

	if end.status != writeUnobserved || !strings.HasPrefix(end.errorText, "git exit status unreadable: ") {
		t.Fatalf("end = %+v", end)
	}
}

func TestRestoreRefusesARequestThatDoesNotMatchItsPlan(t *testing.T) {
	setup := func(t *testing.T) (string, *Store, Snapshot, RestoreRequest) {
		dir, store, before := restoreRepoIn(t, "sha1")
		writeFile(t, dir, "made.txt", "made\n")
		before = create(t, store, "before with made.txt")
		if err := os.Remove(filepath.Join(dir, "made.txt")); err != nil {
			t.Fatal(err)
		}
		dirtyTheTree(t, dir)
		return dir, store, before, requestFor(t, store, before.ID, WholeTree())
	}

	t.Run("stale after an edit", func(t *testing.T) {
		dir, store, _, req := setup(t)
		writeFile(t, dir, "tracked.txt", "an edit after the plan\n")
		wantRefusal(t, store, req, ErrStale)
		assertLockFree(t, store)
	})
	t.Run("a backup of another tree", func(t *testing.T) {
		_, store, before, req := setup(t)
		req.Backup = before.ID
		wantRefusal(t, store, req, ErrBackupMismatch)
	})
	t.Run("a result tree of another scope", func(t *testing.T) {
		dir, store, before, _ := setup(t)
		req := requestFor(t, store, before.ID, scopeOf(t, "dir"))
		req.ResultTree = get(t, store, before.ID).Tree
		wantRefusal(t, store, req, ErrResultMismatch)
		if got := worktreeFiles(t, dir); got["dir/change.txt"] == "" {
			t.Fatal("the working tree lost a file")
		}
	})
	t.Run("a whole-tree result that is not the snapshot's tree", func(t *testing.T) {
		_, store, _, req := setup(t)
		req.ResultTree = req.CurrentTree
		wantRefusal(t, store, req, ErrResultMismatch)
	})
	t.Run("a snapshot that does not exist", func(t *testing.T) {
		_, store, _, req := setup(t)
		req.Snapshot = "20200101T000000.000000000Z-0123456789ab"
		wantRefusal(t, store, req, ErrNotFound)
	})
	t.Run("a backup that does not exist", func(t *testing.T) {
		_, store, _, req := setup(t)
		req.Backup = "20200101T000000.000000000Z-0123456789ab"
		wantRefusal(t, store, req, ErrNotFound)
	})
	t.Run("blocked after an ignored file appears at a created path", func(t *testing.T) {
		dir, store, _, req := setup(t)
		exclude := filepath.Join(dir, ".git", "info", "exclude")
		if err := os.WriteFile(exclude, []byte("made.txt\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		writeFile(t, dir, "made.txt", "ignored and precious\n")
		wantRefusal(t, store, req, ErrNotApplicable)
		if got, _ := os.ReadFile(filepath.Join(dir, "made.txt")); string(got) != "ignored and precious\n" {
			t.Fatalf("the ignored file holds %q", got)
		}
	})
	t.Run("a busy lock names its holder", func(t *testing.T) {
		_, store, _, req := setup(t)
		holder := holdLockInAnotherProcess(t, store.Repo())
		wantRefusal(t, store, req, ErrRestoreBusy)
		_, err := restoreWith(context.Background(), store, req, nil)
		if want := fmt.Sprintf(": core %d", holder.Process.Pid); err == nil || !strings.HasSuffix(err.Error(), want) {
			t.Fatalf("error = %v, want one that ends in %q", err, want)
		}
	})
	t.Run("a lock that a kill -9 released", func(t *testing.T) {
		dir, store, before, req := setup(t)
		clean := worktreeFiles(t, dir)
		_ = clean
		holder := holdLockInAnotherProcess(t, store.Repo())
		wantRefusal(t, store, req, ErrRestoreBusy)
		if err := holder.Process.Signal(syscall.SIGKILL); err != nil {
			t.Fatal(err)
		}
		_ = holder.Wait()
		if result := mustRestore(t, store, req); result.Outcome != OutcomeApplied || result.Snapshot.ID != before.ID {
			t.Fatalf("outcome %s after the holder was killed", result.Outcome)
		}
	})
}

func TestRestoreRefusesInTheOrderOfItsSteps(t *testing.T) {
	dir, store, before := restoreRepoIn(t, "sha1")
	dirtyTheTree(t, dir)
	scoped := requestFor(t, store, before.ID, scopeOf(t, "dir"))
	mustRestore(t, store, scoped)

	t.Run("a repeat apply writes nothing although its capture is not current_tree", func(t *testing.T) {
		if result := mustRestore(t, store, scoped); result.Outcome != OutcomeAlreadyApplied {
			t.Fatalf("outcome %s", result.Outcome)
		}
	})
	t.Run("a repeat apply of a scoped result without its paths refuses", func(t *testing.T) {
		whole := scoped
		whole.Scope = WholeTree()
		wantRefusal(t, store, whole, ErrResultMismatch)
	})

	dirtyTheTree(t, dir)
	fresh := requestFor(t, store, before.ID, WholeTree())
	holder := holdLockInAnotherProcess(t, dir)
	_ = holder
	t.Run("a whole-tree result mismatch comes before a busy lock", func(t *testing.T) {
		req := fresh
		req.ResultTree = fresh.CurrentTree
		wantRefusal(t, store, req, ErrResultMismatch)
	})
	t.Run("a backup mismatch comes before a busy lock", func(t *testing.T) {
		req := fresh
		req.Backup = before.ID
		wantRefusal(t, store, req, ErrBackupMismatch)
	})
	t.Run("a stale request meets a busy lock first", func(t *testing.T) {
		writeFile(t, dir, "tracked.txt", "an edit after the plan\n")
		wantRefusal(t, store, fresh, ErrRestoreBusy)
	})
}

func TestRestoreLooksTheBackupUpAgainAfterTheLock(t *testing.T) {
	dir, store, before := restoreRepoIn(t, "sha1")
	dirtyTheTree(t, dir)
	req := requestFor(t, store, before.ID, WholeTree())
	atSeam(t, "3", func() {
		git(t, dir, "update-ref", "-d", store.itemsRef()+req.Backup)
	})

	wantRefusal(t, store, req, ErrNotFound)
	assertLockFree(t, store)
}

func TestRestoreCancelledBeforeTheWriteWritesNothing(t *testing.T) {
	for _, point := range []string{"1", "2", "3", "4", "5", "6", "7", "8.plan", "8", "9", "10.indextime", "10.signals"} {
		t.Run(point, func(t *testing.T) {
			dir, store, before := restoreRepoIn(t, "sha1")
			dirtyTheTree(t, dir)
			req := requestFor(t, store, before.ID, WholeTree())
			root := scratchRoot(t)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			atSeam(t, point, cancel)
			state, files := repoState(t, dir), worktreeFiles(t, dir)

			_, err := restoreWith(ctx, store, req, nil)

			if err == nil || err.Error() != "restore cancelled before the write" || !errors.Is(err, context.Canceled) {
				t.Fatalf("error = %v, want restore cancelled before the write", err)
			}
			if got := worktreeFiles(t, dir); fmt.Sprint(got) != fmt.Sprint(files) {
				t.Fatal("a cancelled restore changed the working tree")
			}
			if got := repoState(t, dir); got != state {
				t.Fatalf("a cancelled restore changed the repository:\n%s\nwas\n%s", got, state)
			}
			assertEmpty(t, root, "a cancelled restore")
			assertLockFree(t, store)
		})
	}
}

func TestRestoreACancelAfterTheWriteDoesNotStopTheCheck(t *testing.T) {
	dir, store, before := restoreRepoIn(t, "sha1")
	dirtyTheTree(t, dir)
	req := requestFor(t, store, before.ID, WholeTree())
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	atSeam(t, "10.signals", func() { writeFile(t, dir, "tracked.txt", "an edit that Git refuses to overwrite\n") })
	atSeam(t, "10", cancel)

	result, err := restoreWith(ctx, store, req, nil)

	if err != nil {
		t.Fatalf("restore: %v", err)
	}
	if result.Outcome != OutcomeStopped || result.AfterTree == "" || !slices.Equal(result.AtNeither, []string{"tracked.txt"}) {
		t.Fatalf("outcome %s, after %q, at neither %v; want stopped with tracked.txt at neither", result.Outcome, result.AfterTree, result.AtNeither)
	}
	if !strings.HasPrefix(result.Error, "git exited with status 128") {
		t.Fatalf("error %q", result.Error)
	}
}

func TestRestoreACancelDuringTheWriteDoesNotStopIt(t *testing.T) {
	dir, store, before := restoreRepoIn(t, "sha1")
	b := newBlocker(t)
	git(t, dir, "config", "filter.slow.smudge", b.wait+"; cat")
	git(t, dir, "config", "filter.slow.clean", "cat")
	writeFile(t, dir, ".gitattributes", "*.slow filter=slow\n")
	writeFile(t, dir, "x.slow", "content\n")
	before = create(t, store, "before with a filtered file")
	writeFile(t, dir, "x.slow", "edited\n")
	req := requestFor(t, store, before.ID, WholeTree())
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	done := make(chan RestoreResult, 1)
	go func() {
		result, err := restoreWith(ctx, store, req, nil)
		if err != nil {
			t.Errorf("restore: %v", err)
		}
		done <- result
	}()
	for deadline := time.Now().Add(20 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		if _, err := os.Stat(b.started); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the smudge filter never ran")
		}
	}
	cancel()
	if err := os.WriteFile(b.release, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	select {
	case result := <-done:
		if result.Outcome != OutcomeApplied {
			t.Fatalf("outcome %s, error %q", result.Outcome, result.Error)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the restore did not finish")
	}
	if got, _ := os.ReadFile(filepath.Join(dir, "x.slow")); string(got) != "content\n" {
		t.Fatalf("x.slow holds %q", got)
	}
}
