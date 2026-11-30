package snapshot

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func disturbTransactions(store *Store, disturb, settle func(n int)) func() int {
	sent := 0
	run := store.run
	store.run = func(cmd *exec.Cmd, args []string) (string, error) {
		if !slices.Contains(args, "update-ref") {
			return run(cmd, args)
		}
		sent++
		if disturb != nil {
			disturb(sent)
		}
		out, err := run(cmd, args)
		if settle != nil {
			settle(sent)
		}
		return out, err
	}
	return func() int { return sent }
}

func dirtyTree(t *testing.T, dir string) {
	t.Helper()
	writeFile(t, dir, "tracked.txt", "changed\n")
}

func deleteRef(t *testing.T, dir, ref string) {
	t.Helper()
	git(t, dir, "update-ref", "--no-deref", "-d", ref)
}

func otherCommit(t *testing.T, dir string, n int) string {
	t.Helper()
	return git(t, dir, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", fmt.Sprintf("another writer %d", n))
}

func TestCreateRetriesWhenLatestWasDeleted(t *testing.T) {
	eachConfig(t, false, func(t *testing.T, dir string) {
		store := newStore(t, dir)
		first := create(t, store, "first")
		dirtyTree(t, dir)
		head := git(t, dir, "rev-parse", "HEAD")
		sent := disturbTransactions(store, func(n int) {
			if n == 1 {
				deleteRef(t, dir, store.latestRef())
				deleteRef(t, dir, store.itemsRef()+first.ID)
			}
		}, nil)

		snap, err := store.Create(context.Background(), "second", Origin{})
		if err != nil {
			t.Fatalf("a create whose latest was deleted must retry: %v", err)
		}
		if got := sent(); got != 2 {
			t.Fatalf("the create sent %d transactions, want 2", got)
		}
		if got := git(t, dir, "rev-parse", snap.Commit+"^"); got != head {
			t.Fatalf("the retry's parent is %s, want HEAD %s", got, head)
		}
		if got := git(t, dir, "rev-parse", store.latestRef()); got != snap.Commit {
			t.Fatalf("latest is %s, want %s", got, snap.Commit)
		}
		if got := git(t, dir, "rev-parse", store.itemsRef()+snap.ID); got != snap.Commit {
			t.Fatalf("the item ref is %s, want %s", got, snap.Commit)
		}
	})
}

func TestCreateDoesNotRetryABrokenLatest(t *testing.T) {
	eachConfig(t, true, func(t *testing.T, dir string) {
		store := newStore(t, dir)
		create(t, store, "first")
		dirtyTree(t, dir)
		sent := disturbTransactions(store, func(int) {
			writeRefFile(t, dir, store.latestRef(), "not an object id\n")
		}, nil)
		itemsBefore := git(t, dir, "for-each-ref", store.itemsRef())

		_, err := store.Create(context.Background(), "second", Origin{})
		want := "unable to resolve reference '" + store.latestRef() + "': reference broken"
		if err == nil || !strings.HasPrefix(err.Error(), "update refs: ") || !strings.Contains(err.Error(), want) {
			t.Fatalf("the error is not Git's message %q: %v", want, err)
		}
		if got := sent(); got != 1 {
			t.Fatalf("the create sent %d transactions, want 1", got)
		}
		if got := git(t, dir, "for-each-ref", store.itemsRef()); got != itemsBefore {
			t.Fatalf("the failed create changed the items from %q to %q", itemsBefore, got)
		}
	})
}

func TestCreateRetryIsBounded(t *testing.T) {
	cases := []struct {
		name    string
		first   bool
		message string
		disturb func(t *testing.T, dir string, store *Store, n int)
		settle  func(t *testing.T, dir string, store *Store, n int)
	}{
		{
			name: "latest deleted before each transaction", first: true, message: "unable to resolve reference '%s'",
			disturb: func(t *testing.T, dir string, store *Store, n int) { deleteRef(t, dir, store.latestRef()) },
			settle: func(t *testing.T, dir string, store *Store, n int) {
				git(t, dir, "update-ref", "--no-deref", store.latestRef(), otherCommit(t, dir, n))
			},
		},
		{
			name: "latest moved before each transaction", first: true, message: "but expected",
			disturb: func(t *testing.T, dir string, store *Store, n int) {
				git(t, dir, "update-ref", "--no-deref", store.latestRef(), otherCommit(t, dir, n))
			},
		},
		{
			name: "latest written before each transaction when the create read none", message: "reference already exists",
			disturb: func(t *testing.T, dir string, store *Store, n int) {
				git(t, dir, "update-ref", "--no-deref", store.latestRef(), otherCommit(t, dir, n))
			},
			settle: func(t *testing.T, dir string, store *Store, n int) { deleteRef(t, dir, store.latestRef()) },
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			eachConfig(t, false, func(t *testing.T, dir string) {
				store := newStore(t, dir)
				if tc.first {
					create(t, store, "first")
				}
				dirtyTree(t, dir)
				sent := disturbTransactions(store,
					func(n int) { tc.disturb(t, dir, store, n) },
					func(n int) {
						if tc.settle != nil {
							tc.settle(t, dir, store, n)
						}
					})
				ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
				defer cancel()

				_, err := store.Create(ctx, "second", Origin{})
				want := strings.ReplaceAll(tc.message, "%s", store.latestRef())
				if err == nil || !strings.HasPrefix(err.Error(), "update refs: ") || !strings.Contains(err.Error(), want) {
					t.Fatalf("the error is not Git's message %q: %v", want, err)
				}
				if got := sent(); got != latestAttempts {
					t.Fatalf("the create sent %d transactions, want %d", got, latestAttempts)
				}
			})
		})
	}
}

func TestCreateNamesADropOnALockTimeout(t *testing.T) {
	eachConfig(t, true, func(t *testing.T, dir string) {
		store := newStore(t, dir)
		create(t, store, "first")
		dirtyTree(t, dir)
		lock := filepath.Join(commonDirOf(t, dir), filepath.FromSlash(store.latestRef()+".lock"))
		if err := os.WriteFile(lock, nil, 0o644); err != nil {
			t.Fatal(err)
		}

		_, err := store.Create(context.Background(), "second", Origin{})
		if err == nil {
			t.Fatal("a create behind a held latest.lock must fail")
		}
		for _, want := range []string{
			"snapshot ref lock " + store.latestRef() + ".lock in the Git directory stayed held for 1s",
			"a drop or another create may hold it, and running the create again can succeed",
			"remove it only when no agent-snap or Git process is running",
		} {
			if !strings.Contains(err.Error(), want) {
				t.Fatalf("the error lacks %q: %v", want, err)
			}
		}
		if _, err := os.Stat(lock); err != nil {
			t.Fatalf("the create touched the held lock: %v", err)
		}
	})
}

func TestCreateWaitsForAReftableLock(t *testing.T) {
	for _, c := range retentionConfigs {
		if c.refFormat != "reftable" {
			continue
		}
		t.Run(c.name(), func(t *testing.T) {
			dir := t.TempDir()
			initRepoIn(t, dir, c)
			store := newStore(t, dir)
			dirtyTree(t, dir)
			lock := filepath.Join(commonDirOf(t, dir), "reftable", "tables.list.lock")
			var release *time.Timer
			t.Cleanup(func() {
				if release != nil {
					release.Stop()
				}
				os.Remove(lock)
			})
			disturbTransactions(store, func(int) {
				if err := os.WriteFile(lock, nil, 0o644); err != nil {
					t.Error(err)
				}
				release = time.AfterFunc(500*time.Millisecond, func() { os.Remove(lock) })
			}, nil)

			snap, err := store.Create(context.Background(), "waited", Origin{})
			if err != nil {
				t.Fatalf("a create must wait for a reftable lock that is released within 1 s: %v", err)
			}
			if got := git(t, dir, "rev-parse", store.latestRef()); got != snap.Commit {
				t.Fatalf("latest is %s, want %s", got, snap.Commit)
			}
		})
	}
}
