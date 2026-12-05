//go:build darwin || linux

package snapshot

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func gitStdin(t *testing.T, dir, stdin string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = sanitizedEnv()
	cmd.Stdin = strings.NewReader(stdin)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
}

func deleteLines(t *testing.T, dir, ns string) []string {
	t.Helper()
	return lines(git(t, dir, "for-each-ref", "--format=delete %(refname) %(objectname)", refsPrefix+ns+"/"))
}

func TestDropWritesTheRecordBeforeGit(t *testing.T) {
	useDropCache(t)
	eachConfig(t, false, func(t *testing.T, dir string) {
		store := newStore(t, dir)
		makeSnapshots(t, dir, store, 2)
		want := "start\n" + strings.Join(deleteLines(t, dir, store.ns), "\n") + "\nprepare\ncommit\n"
		var prompt DropPrompt
		ran := false
		replace(t, &runDropGit, func(cmd *exec.Cmd) error {
			ran = true
			stdin := cmd.Stdin.(*os.File)
			content, err := io.ReadAll(io.NewSectionReader(stdin, 0, 1<<20))
			if err != nil {
				t.Fatal(err)
			}
			if offset, _ := stdin.Seek(0, io.SeekCurrent); offset != 0 {
				t.Errorf("Git would read the record from offset %d", offset)
			}
			onDisk, err := os.ReadFile(prompt.Record)
			if err != nil || string(onDisk) != want || string(content) != want {
				t.Errorf("the record is %q, standard input is %q, want %q (%v)", onDisk, content, want, err)
			}
			if stdin.Name() != prompt.Record || cmd.Stdout.(*os.File).Name() != strings.TrimSuffix(prompt.Record, ".txt")+".out" ||
				cmd.Stderr.(*os.File).Name() != strings.TrimSuffix(prompt.Record, ".txt")+".err" {
				t.Errorf("Git's descriptors are %s, %s, %s", stdin.Name(), cmd.Stdout.(*os.File).Name(), cmd.Stderr.(*os.File).Name())
			}
			if len(namespaceRefs(t, dir, store.ns)) != 3 {
				t.Errorf("a ref was deleted before Git started")
			}
			return cmd.Run()
		})

		_, err := store.Drop(context.Background(), store.ns, digestOfNamespace(t, store, store.ns), func(p DropPrompt) bool { prompt = p; return true }, goAhead)

		if err != nil || !ran {
			t.Fatalf("err %v, Git ran %v", err, ran)
		}
	})
}

func TestDropRecordFile(t *testing.T) {
	setup := func(t *testing.T) (string, *Store, string) {
		cache := useDropCache(t)
		dir := testRepo(t)
		store := newStore(t, dir)
		makeSnapshots(t, dir, store, 2)
		return dir, store, cache
	}
	wantRefused := func(t *testing.T, dir string, store *Store, err error) {
		t.Helper()
		if err == nil || errors.Is(err, ErrDropDeclined) || errors.Is(err, ErrNamespaceChanged) {
			t.Fatalf("want an exit-1 refusal, got %v", err)
		}
		if len(namespaceRefs(t, dir, store.ns)) != 3 {
			t.Fatalf("a refused drop deleted a ref")
		}
	}

	t.Run("the modes", func(t *testing.T) {
		_, store, cache := setup(t)
		result := mustDrop(t, store, store.ns)
		for path, mode := range map[string]fs.FileMode{
			filepath.Join(cache, "agent-snap"): 0o700, dropDir(cache): 0o700, result.Record: 0o600,
		} {
			if info := statOf(t, path); info.Mode().Perm() != mode {
				t.Errorf("%s has mode %v, want %v", path, info.Mode().Perm(), mode)
			}
		}
	})

	t.Run("two drops in one second get two records", func(t *testing.T) {
		dir, store, cache := setup(t)
		first := mustDrop(t, store, store.ns)
		makeSnapshots(t, dir, store, 2)
		second := mustDrop(t, store, store.ns)
		if first.Record == second.Record {
			t.Fatalf("both drops wrote %s", first.Record)
		}
		entries, err := os.ReadDir(dropDir(cache))
		if err != nil || len(entries) != 8 {
			t.Fatalf("want two records with three companions each, got %d entries: %v", len(entries), err)
		}
	})

	t.Run("an existing record refuses", func(t *testing.T) {
		dir, store, _ := setup(t)
		fixed := time.Date(2026, 1, 2, 3, 4, 5, 6, time.UTC)
		store.now = func() time.Time { return fixed }
		first := mustDrop(t, store, store.ns)
		makeSnapshots(t, dir, store, 2)

		_, err := dropNamespace(t, store, store.ns)

		wantRefused(t, dir, store, err)
		if !errors.Is(err, fs.ErrExist) {
			t.Fatalf("want a refusal for the existing record %s, got %v", first.Record, err)
		}
	})

	t.Run("a directory with another mode", func(t *testing.T) {
		dir, store, cache := setup(t)
		if err := os.MkdirAll(dropDir(cache), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(dropDir(cache), 0o755); err != nil {
			t.Fatal(err)
		}
		_, err := dropNamespace(t, store, store.ns)
		wantRefused(t, dir, store, err)
	})

	t.Run("a directory of another owner", func(t *testing.T) {
		dir, store, _ := setup(t)
		replace(t, &dropOwner, func() int { return os.Geteuid() + 1 })
		_, err := dropNamespace(t, store, store.ns)
		wantRefused(t, dir, store, err)
	})

	t.Run("a symbolic link", func(t *testing.T) {
		dir, store, cache := setup(t)
		elsewhere := t.TempDir()
		if err := os.MkdirAll(filepath.Dir(dropDir(cache)), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(elsewhere, dropDir(cache)); err != nil {
			t.Fatal(err)
		}
		_, err := dropNamespace(t, store, store.ns)
		wantRefused(t, dir, store, err)
		if entries, _ := os.ReadDir(elsewhere); len(entries) != 0 {
			t.Fatalf("the drop wrote through the link: %v", entries)
		}
	})

	t.Run("a directory inside the worktree", func(t *testing.T) {
		dir, store, _ := setup(t)
		replace(t, &userCacheDir, func() (string, error) { return filepath.Join(dir, "sub", ".cache"), nil })
		_, err := store.Drop(context.Background(), store.ns, digestOfNamespace(t, store, store.ns), func(DropPrompt) bool {
			t.Error("the prompt must not show before the record path is accepted")
			return true
		}, goAhead)
		wantRefused(t, dir, store, err)
		if _, err := os.Stat(filepath.Join(dir, "sub")); !errors.Is(err, fs.ErrNotExist) {
			t.Fatalf("the drop wrote inside the worktree: %v", err)
		}
	})

	t.Run("a cache directory that cannot be found", func(t *testing.T) {
		dir, store, _ := setup(t)
		replace(t, &userCacheDir, func() (string, error) { return "", errors.New("no home") })
		_, err := dropNamespace(t, store, store.ns)
		wantRefused(t, dir, store, err)
	})
}

func TestDropCutsTheErrorText(t *testing.T) {
	useDropCache(t)
	dir := testRepo(t)
	store := newStore(t, dir)
	makeSnapshots(t, dir, store, 2)
	payload := strings.Repeat("a", 100) + "\xff" + strings.Repeat("b", 3994) + "é" + strings.Repeat("c", 500)
	path := filepath.Join(t.TempDir(), "stderr")
	if err := os.WriteFile(path, []byte(payload), 0o600); err != nil {
		t.Fatal(err)
	}
	replace(t, &runDropGit, func(cmd *exec.Cmd) error {
		standIn(cmd, fmt.Sprintf("cat %q >&2; exit 128", path))
		return cmd.Run()
	})

	result := mustDrop(t, store, store.ns)

	want := strings.Repeat("a", 100) + "�" + strings.Repeat("b", 3994) + "�"
	if result.Error == nil || *result.Error != want || !utf8.ValidString(*result.Error) {
		t.Fatalf("the error text has %d bytes, want %d cut and repaired", len(*result.Error), len(want))
	}
}

func TestDropRunsNoReferenceTransactionHook(t *testing.T) {
	useDropCache(t)
	installs := map[string]func(t *testing.T, dir string){
		"a script in the hooks directory": func(t *testing.T, dir string) {
			hook := filepath.Join(commonDirOf(t, dir), "hooks", "reference-transaction")
			if err := os.MkdirAll(filepath.Dir(hook), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(hook, []byte("#!/bin/sh\nexit 1\n"), 0o755); err != nil {
				t.Fatal(err)
			}
		},
		"a configured hook": func(t *testing.T, dir string) {
			git(t, dir, "config", "hook.abort.command", "exit 1")
			git(t, dir, "config", "hook.abort.event", "reference-transaction")
		},
	}
	for name, install := range installs {
		t.Run(name, func(t *testing.T) {
			dir := testRepo(t)
			store := newStore(t, dir)
			makeSnapshots(t, dir, store, 2)
			install(t, dir)
			probe := exec.Command("git", "update-ref", "refs/probe/x", "HEAD")
			probe.Dir, probe.Env = dir, sanitizedEnv()
			if probe.Run() == nil {
				t.Skip("this Git does not run the hook")
			}

			wantDropped(t, mustDrop(t, store, store.ns), 3)
		})
	}
}

func TestDropKeepsItsStreamFiles(t *testing.T) {
	useDropCache(t)
	dir := testRepo(t)
	store := newStore(t, dir)
	makeSnapshots(t, dir, store, 2)

	result := mustDrop(t, store, store.ns)

	base := strings.TrimSuffix(result.Record, ".txt")
	for path, mode := range map[string]fs.FileMode{base + ".txt": 0o600, base + ".out": 0o600, base + ".err": 0o600, base + ".hooks": 0o700} {
		if info := statOf(t, path); info.Mode().Perm() != mode || info.IsDir() != strings.HasSuffix(path, ".hooks") {
			t.Errorf("%s is %v", path, info.Mode())
		}
	}
	if entries, err := os.ReadDir(base + ".hooks"); err != nil || len(entries) != 0 {
		t.Errorf("the hooks directory must stay empty: %v %v", entries, err)
	}

	t.Run("what Git printed", func(t *testing.T) {
		makeSnapshots(t, dir, store, 2)
		atStep(t, "8.synced", func() {
			writeFile(t, dir, "tracked.txt", "at the seam\n")
			create(t, store, "at the seam")
		})
		refused := mustDrop(t, store, store.ns)
		printed, err := os.ReadFile(strings.TrimSuffix(refused.Record, ".txt") + ".err")
		if err != nil || refused.Error == nil || string(printed) != *refused.Error || !strings.Contains(string(printed), "but expected") {
			t.Fatalf("Git printed %q, the result holds %s (%v)", printed, describeDrop(refused), err)
		}
	})
}

func TestDropStripsGitEnvironment(t *testing.T) {
	useDropCache(t)
	dir, other := testRepo(t), testRepo(t)
	store, otherStore := newStore(t, dir), newStore(t, other)
	makeSnapshots(t, dir, store, 2)
	makeSnapshots(t, other, otherStore, 2)
	index, err := os.ReadFile(filepath.Join(other, ".git", "index"))
	if err != nil {
		t.Fatal(err)
	}
	otherRefs, otherFiles := refsFingerprint(t, other), gitDirFiles(t, other)
	t.Setenv("GIT_DIR", filepath.Join(other, ".git"))
	t.Setenv("GIT_WORK_TREE", other)
	t.Setenv("GIT_INDEX_FILE", filepath.Join(other, ".git", "index"))

	wantDropped(t, mustDrop(t, store, store.ns), 3)

	if got := namespaceRefs(t, dir, store.ns); len(got) != 0 {
		t.Fatalf("the resolved repository still holds %v", got)
	}
	if after, _ := os.ReadFile(filepath.Join(other, ".git", "index")); !bytes.Equal(after, index) {
		t.Fatalf("the other repository's index changed")
	}
	if refsFingerprint(t, other) != otherRefs || len(namespaceRefs(t, other, otherStore.ns)) != 3 {
		t.Fatalf("the other repository's refs changed")
	}
	if changes := gitDirChanges(otherFiles, gitDirFiles(t, other)); len(changes) > 0 {
		t.Fatalf("the other repository's Git directory changed: %v", changes)
	}
}

func TestDropRefusesAHeldLock(t *testing.T) {
	useDropCache(t)
	eachConfigWhere(t, isFiles, func(t *testing.T, dir string) {
		store := newStore(t, dir)
		makeSnapshots(t, dir, store, 2)
		lock := filepath.Join(commonDirOf(t, dir), filepath.FromSlash(latestOf(store.ns))+".lock")
		if err := os.WriteFile(lock, nil, 0o644); err != nil {
			t.Fatal(err)
		}
		began := time.Now()

		result := mustDrop(t, store, store.ns)

		if result.Outcome != DropRefused || result.Totals != (DropTotals{Listed: 3, Unchanged: 3}) ||
			result.Error == nil || !strings.Contains(*result.Error, "Unable to create") || !strings.Contains(*result.Error, "latest.lock") {
			t.Fatalf("got %s", describeDrop(result))
		}
		if waited := time.Since(began); waited < 500*time.Millisecond {
			t.Fatalf("Git gave up after %v, and core.filesRefLockTimeout is 1000", waited)
		}
	})
}

func TestDropRefusesABrokenRef(t *testing.T) {
	cache := useDropCache(t)
	for name, plantBroken := range map[string]func(t *testing.T, dir string, c string) string{
		"an item file with no object ID": func(t *testing.T, dir, c string) string {
			ref := itemRef("00000000000000d1", 2, c)
			writeRefFile(t, dir, ref, "not an object id\n")
			return ref
		},
		"an item file named x y": func(t *testing.T, dir, c string) string {
			ref := refsPrefix + "00000000000000d1/items/x y"
			writeRefFile(t, dir, ref, c+"\n")
			return ref
		},
	} {
		t.Run(name, func(t *testing.T) {
			eachConfigWhere(t, isFiles, func(t *testing.T, dir string) {
				store := newStore(t, dir)
				c := commitOf(t, dir, "commit")
				plant(t, dir, itemRef("00000000000000d1", 1, c), c)
				plant(t, dir, latestOf("00000000000000d1"), c)
				broken := plantBroken(t, dir, c)
				before := refsFingerprint(t, dir)

				_, err := dropNamespace(t, store, "00000000000000d1")

				if !errors.Is(err, ErrBrokenRef) || !strings.HasSuffix(err.Error(), ": "+broken) {
					t.Fatalf("want ErrBrokenRef naming %q, got %v", broken, err)
				}
				if refsFingerprint(t, dir) != before {
					t.Fatalf("a refused drop deleted a ref")
				}
				if _, err := os.Stat(dropDir(cache)); !errors.Is(err, fs.ErrNotExist) {
					t.Fatalf("a refused drop made a record directory: %v", err)
				}
			})
		})
	}
}

func plantMany(t *testing.T, dir, ns string, items int) {
	t.Helper()
	c := commitOf(t, dir, "planted")
	var b strings.Builder
	for i := range items {
		fmt.Fprintf(&b, "create %s%s/items/20260101T120000.%09dZ-%s %s\n", refsPrefix, ns, i, c[:12], c)
	}
	fmt.Fprintf(&b, "create %s %s\n", latestOf(ns), c)
	gitStdin(t, dir, b.String(), "update-ref", "--stdin")
}

func TestDropRefusesMoreThanTheCap(t *testing.T) {
	cache := useDropCache(t)
	const ns = "00000000000000e1"
	eachConfigWhere(t, isSHA1, func(t *testing.T, dir string) {
		store := newStore(t, dir)
		plantMany(t, dir, ns, dropRefLimit)
		before := refsFingerprint(t, dir)

		_, err := dropNamespace(t, store, ns)

		if !errors.Is(err, ErrTooManyRefs) || err.Error() != tooManyRefs(ns).Error() {
			t.Fatalf("want ErrTooManyRefs with the by-hand commands, got %v", err)
		}
		for _, command := range []string{
			"git for-each-ref --format='delete %(refname) %(objectname)' refs/agent-snapshots/" + ns + "/ > \"$HOME/drop-" + ns + ".txt\"",
			"{ echo start; cat \"$HOME/drop-" + ns + ".txt\"; echo prepare; echo commit; } | git update-ref --no-deref --stdin",
		} {
			if !strings.Contains(err.Error(), command) {
				t.Errorf("the message lacks %q", command)
			}
		}
		if refsFingerprint(t, dir) != before {
			t.Fatalf("a refused drop deleted a ref")
		}
		if _, err := os.Stat(dropDir(cache)); !errors.Is(err, fs.ErrNotExist) {
			t.Fatalf("a refused drop made a record directory: %v", err)
		}
	})
}

func TestDropDeletesAtTheCap(t *testing.T) {
	useDropCache(t)
	const ns = "00000000000000e2"
	eachConfigWhere(t, isSHA1, func(t *testing.T, dir string) {
		store := newStore(t, dir)
		plantMany(t, dir, ns, dropRefLimit-1)

		began := time.Now()
		result := mustDrop(t, store, ns)

		t.Logf("%d refs dropped in %v", result.Totals.Listed, time.Since(began))
		wantDropped(t, result, dropRefLimit)
		if got := namespaceRefs(t, dir, ns); len(got) != 0 {
			t.Fatalf("%d refs are left", len(got))
		}
	})
}

func TestDropFreesObjectsAfterPrune(t *testing.T) {
	useDropCache(t)
	setup := func(t *testing.T, dir string) (store *Store, oldest, kept string) {
		store = newStore(t, dir)
		oldest = makeSnapshots(t, dir, store, 2)[0].Commit
		linked := addWorktree(t, dir, "linked")
		writeFile(t, linked, "linked.txt", "linked\n")
		kept = create(t, newStore(t, linked), "linked").Commit
		return store, oldest, kept
	}

	t.Run("git gc --prune=now", func(t *testing.T) {
		eachConfig(t, false, func(t *testing.T, dir string) {
			store, oldest, kept := setup(t, dir)
			if !objectExists(t, dir, oldest) {
				t.Fatal("the snapshot commit is missing before the drop")
			}
			mustDrop(t, store, store.ns)

			git(t, dir, "gc", "--prune=now")

			if objectExists(t, dir, oldest) {
				t.Errorf("the dropped commit survived git gc --prune=now")
			}
			if !objectExists(t, dir, kept) || !objectExists(t, dir, git(t, dir, "rev-parse", "HEAD")) {
				t.Errorf("git gc removed a commit that a ref holds")
			}
		})
	})

	// A plain git gc loosens an unreachable object of a young pack and prunes it
	// two weeks later, and drops it with a pack that is older than that.
	agePacks := func(t *testing.T, dir string, age time.Duration) {
		packs, err := filepath.Glob(filepath.Join(commonDirOf(t, dir), "objects", "pack", "pack-*"))
		if err != nil || len(packs) == 0 {
			t.Fatalf("no pack: %v", err)
		}
		old := time.Now().Add(-age)
		for _, pack := range packs {
			if err := os.Chtimes(pack, old, old); err != nil {
				t.Fatal(err)
			}
		}
	}

	t.Run("a plain git gc after the pack is 30 days old", func(t *testing.T) {
		eachConfig(t, false, func(t *testing.T, dir string) {
			store, oldest, kept := setup(t, dir)
			git(t, dir, "gc")
			mustDrop(t, store, store.ns)
			agePacks(t, dir, 30*24*time.Hour)

			git(t, dir, "gc")

			if objectExists(t, dir, oldest) {
				t.Errorf("a plain git gc kept the dropped commit in a 30 day old pack")
			}
			if !objectExists(t, dir, kept) {
				t.Errorf("git gc removed a commit that a ref holds")
			}
		})
	})

	t.Run("control: a plain git gc keeps it while the pack is young", func(t *testing.T) {
		eachConfigWhere(t, func(c repoConfig) bool { return isSHA1(c) && isFiles(c) }, func(t *testing.T, dir string) {
			store, oldest, _ := setup(t, dir)
			git(t, dir, "gc")
			mustDrop(t, store, store.ns)

			git(t, dir, "gc")

			if !objectExists(t, dir, oldest) {
				t.Errorf("a plain git gc removed the dropped commit at once")
			}
		})
	})
}

func TestDropRecordRecreatesTheNamespace(t *testing.T) {
	useDropCache(t)
	eachConfig(t, false, func(t *testing.T, dir string) {
		store := newStore(t, dir)
		ns := store.ns
		makeSnapshots(t, dir, store, 3)
		items := lines(git(t, dir, "for-each-ref", "--format=%(refname) %(objectname)", refsPrefix+ns+"/items/"))
		result := mustDrop(t, store, ns)
		writeFile(t, dir, "tracked.txt", "after the drop\n")
		created := create(t, store, "after the drop")

		out := recoverFromRecord(t, dir, result.Record)

		if want := "not recovered: " + latestOf(ns) + "\n"; out != want {
			t.Fatalf("the loop printed %q, want %q", out, want)
		}
		got := lines(git(t, dir, "for-each-ref", "--format=%(refname) %(objectname)", refsPrefix+ns+"/items/"))
		for _, item := range items {
			if !slices.Contains(got, item) {
				t.Errorf("item %q did not come back", item)
			}
		}
		if refValue(t, dir, latestOf(ns)) != created.Commit {
			t.Errorf("the recovery replaced the new latest")
		}
	})
}

// recoverFromRecord is the recovery loop of RETENTION.md, which the prompt and the
// runbook give to a person.
func recoverFromRecord(t *testing.T, dir, record string) string {
	t.Helper()
	const loop = `sed -n 's/^delete \(refs\/agent-snapshots\/[0-9a-f]\{16\}\/[^ ]*\) \([0-9a-f]\{40,64\}\)$/\1 \2/p' "$1" |
while read -r ref oid; do git update-ref --no-deref "$ref" "$oid" "" || echo "not recovered: $ref"; done`
	cmd := exec.Command("sh", "-c", loop, "sh", record)
	cmd.Dir, cmd.Env = dir, sanitizedEnv()
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("the recovery loop: %v", err)
	}
	return string(out)
}
