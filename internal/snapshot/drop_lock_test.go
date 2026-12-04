//go:build darwin || linux

package snapshot

import (
	"bytes"
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func restoreLockHeld(t *testing.T, store *Store) bool {
	t.Helper()
	f, err := os.Open(lockPathOf(store))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
	if err == nil {
		_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
		return false
	}
	if !errors.Is(err, syscall.EWOULDBLOCK) {
		t.Fatal(err)
	}
	return true
}

func TestDropRefusesWhileARestoreHoldsItsLock(t *testing.T) {
	cache := useDropCache(t)
	setup := func(t *testing.T) (dir, linked string, store, linkedStore *Store) {
		dir = testRepo(t)
		store = newStore(t, dir)
		makeSnapshots(t, dir, store, 2)
		linked = addWorktree(t, dir, "linked")
		linkedStore = newStore(t, linked)
		writeFile(t, linked, "linked.txt", "linked\n")
		create(t, linkedStore, "linked")
		return dir, linked, store, linkedStore
	}

	t.Run("the namespace's own worktree", func(t *testing.T) {
		dir, _, store, _ := setup(t)
		holder := holdLockInAnotherProcess(t, dir)
		before := refsFingerprint(t, dir)

		_, err := dropNamespace(t, store, store.ns)

		if !errors.Is(err, ErrRestoreRunning) || err.Error() != "a restore is running in the worktree" {
			t.Fatalf("want ErrRestoreRunning, got %v", err)
		}
		if refsFingerprint(t, dir) != before {
			t.Fatalf("a refused drop deleted a ref")
		}
		if _, err := os.Stat(dropDir(cache)); !errors.Is(err, fs.ErrNotExist) {
			t.Fatalf("a refused drop made a record directory: %v", err)
		}
		_ = holder.Process.Kill()
		_ = holder.Wait()
		wantDropped(t, mustDrop(t, store, store.ns), 3)
	})

	t.Run("a worktree that maps to the namespace is not the current one", func(t *testing.T) {
		dir, linked, store, linkedStore := setup(t)
		_ = holdLockInAnotherProcess(t, linked)

		_, err := dropNamespace(t, store, linkedStore.ns)
		if !errors.Is(err, ErrRestoreRunning) {
			t.Fatalf("want ErrRestoreRunning for the linked namespace, got %v", err)
		}
		wantDropped(t, mustDrop(t, store, store.ns), 3)
		if len(namespaceRefs(t, dir, linkedStore.ns)) != 2 {
			t.Fatalf("the linked namespace changed")
		}
	})
}

func TestDropHoldsTheRestoreLock(t *testing.T) {
	useDropCache(t)
	dir := testRepo(t)
	store := newStore(t, dir)
	makeSnapshots(t, dir, store, 2)
	held := map[string]bool{}
	replace(t, &afterDropStep, func(point string) {
		switch point {
		case "6", "7", "8.synced", "8", "9", "10":
			held[point] = restoreLockHeld(t, store)
		}
	})

	wantDropped(t, mustDrop(t, store, store.ns), 3)

	for _, point := range []string{"6", "7", "8.synced", "8", "9"} {
		if !held[point] {
			t.Errorf("the lock is free after step %s", point)
		}
	}
	if held["10"] {
		t.Errorf("the lock is still held after step 10")
	}
	takeLock(t, store)
}

func TestDropGitInheritsTheRestoreLock(t *testing.T) {
	useDropCache(t)
	dir := testRepo(t)
	store := newStore(t, dir)
	makeSnapshots(t, dir, store, 2)
	var log bytes.Buffer
	replace[io.Writer](t, &dropLog, &log)
	replace(t, &runDropGit, func(cmd *exec.Cmd) error {
		if len(cmd.ExtraFiles) != 1 || cmd.SysProcAttr == nil || !cmd.SysProcAttr.Setsid {
			t.Errorf("Git must inherit the lock descriptor only, in a new session: %v %+v", cmd.ExtraFiles, cmd.SysProcAttr)
		}
		standIn(cmd, "sleep 1")
		if err := cmd.Start(); err != nil {
			return err
		}
		if err := cmd.ExtraFiles[0].Close(); err != nil {
			t.Errorf("close the parent's descriptor: %v", err)
		}
		if !restoreLockHeld(t, store) {
			t.Errorf("the lock must stay held by Git after the CLI's descriptor is gone")
		}
		err := cmd.Wait()
		if restoreLockHeld(t, store) {
			t.Errorf("the lock must end with Git")
		}
		return err
	})

	mustDrop(t, store, store.ns)
}

func TestDropCreatesOnlyTheRestoreLockFile(t *testing.T) {
	useDropCache(t)
	eachConfig(t, false, func(t *testing.T, dir string) {
		store := newStore(t, dir)
		makeSnapshots(t, dir, store, 2)
		if err := os.Remove(lockPathOf(store)); err != nil && !errors.Is(err, fs.ErrNotExist) {
			t.Fatal(err)
		}
		before := gitDirFiles(t, dir)

		wantDropped(t, mustDrop(t, store, store.ns), 3)

		after := gitDirFiles(t, dir)
		changes := gitDirChanges(before, after, "packed-refs", "reftable/", "refs/agent-snapshots/"+store.ns)
		if len(changes) != 1 || changes[0] != "added "+restoreLockName {
			t.Fatalf("the Git directory changed beyond the lock file: %v", changes)
		}
		if info, err := os.Stat(lockPathOf(store)); err != nil || info.Size() != 0 || info.Mode().Perm() != 0o600 {
			t.Fatalf("the lock file must be empty with mode 0600: %v %v", info, err)
		}
	})
}

func TestDropNeverWritesTheRestoreLockFile(t *testing.T) {
	useDropCache(t)
	dir := testRepo(t)
	store := newStore(t, dir)
	makeSnapshots(t, dir, store, 2)
	const stale = "core 1\n"
	if err := os.WriteFile(lockPathOf(store), []byte(stale), 0o600); err != nil {
		t.Fatal(err)
	}
	old := time.Unix(1_000_000_000, 0)
	if err := os.Chtimes(lockPathOf(store), old, old); err != nil {
		t.Fatal(err)
	}

	wantDropped(t, mustDrop(t, store, store.ns), 3)

	if got := readLockFile(t, lockPathOf(store)); got != stale {
		t.Fatalf("the lock file holds %q", got)
	}
	if info := statOf(t, lockPathOf(store)); !info.ModTime().Equal(old) {
		t.Fatalf("the drop touched the lock file: %v", info.ModTime())
	}
}

func TestDropRefusesAnUnusableRestoreLockFile(t *testing.T) {
	useDropCache(t)
	plantAt := map[string]func(t *testing.T, path string){
		"a symbolic link": func(t *testing.T, path string) {
			target := filepath.Join(t.TempDir(), "outside")
			writeFile(t, filepath.Dir(target), filepath.Base(target), "outside\n")
			if err := os.Symlink(target, path); err != nil {
				t.Fatal(err)
			}
		},
		"a hard link": func(t *testing.T, path string) {
			target := filepath.Join(filepath.Dir(path), "other")
			writeFile(t, filepath.Dir(target), filepath.Base(target), "other\n")
			if err := os.Link(target, path); err != nil {
				t.Fatal(err)
			}
		},
		"a FIFO": func(t *testing.T, path string) {
			if err := syscall.Mkfifo(path, 0o600); err != nil {
				t.Skipf("no FIFOs: %v", err)
			}
		},
	}
	for name, plant := range plantAt {
		t.Run(name, func(t *testing.T) {
			dir := testRepo(t)
			store := newStore(t, dir)
			makeSnapshots(t, dir, store, 2)
			plant(t, lockPathOf(store))
			before := refsFingerprint(t, dir)

			done := make(chan error, 1)
			go func() {
				_, err := store.Drop(context.Background(), store.ns, digestOfNamespace(t, store, store.ns), confirmDrop, goAhead)
				done <- err
			}()
			var err error
			select {
			case err = <-done:
			case <-time.After(20 * time.Second):
				t.Fatal("the drop blocked on the lock path")
			}

			if err == nil || errors.Is(err, ErrRestoreRunning) {
				t.Fatalf("want an internal refusal, got %v", err)
			}
			if refsFingerprint(t, dir) != before {
				t.Fatalf("a refused drop deleted a ref")
			}
		})
	}
}
