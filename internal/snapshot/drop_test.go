//go:build darwin || linux

package snapshot

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
)

// danglingSymrefIsBroken reports whether this Git's for-each-ref warns about a
// symbolic ref whose target does not exist. Git 2.30 does, so the drop reads
// such a ref as broken and refuses its namespace. Git 2.54 skips it silently.
var danglingSymrefIsBroken = sync.OnceValue(func() bool {
	dir, err := os.MkdirTemp("", "agent-snap-dangling-")
	if err != nil {
		return false
	}
	defer os.RemoveAll(dir)
	run := func(args ...string) ([]byte, error) {
		cmd := exec.Command("git", args...)
		cmd.Dir, cmd.Env = dir, sanitizedEnv()
		return cmd.CombinedOutput()
	}
	if _, err := run("init", "-q"); err != nil {
		return false
	}
	if _, err := run("symbolic-ref", "refs/probe/latest", "refs/heads/ghost"); err != nil {
		return false
	}
	out, _ := run("for-each-ref", "refs/probe/")
	return strings.Contains(string(out), "ignoring broken ref")
})

func replace[T any](t *testing.T, target *T, value T) {
	t.Helper()
	old := *target
	*target = value
	t.Cleanup(func() { *target = old })
}

func useDropCache(t *testing.T) string {
	t.Helper()
	cache := t.TempDir()
	replace(t, &userCacheDir, func() (string, error) { return cache, nil })
	return cache
}

func dropDir(cache string) string { return filepath.Join(cache, "agent-snap", "drops") }

func confirmDrop(DropPrompt) bool { return true }

func goAhead() bool { return true }

func digestOfNamespace(t *testing.T, store *Store, ns string) string {
	t.Helper()
	return entryFor(t, reportOf(t, store), ns).Digest
}

func dropNamespace(t *testing.T, store *Store, ns string) (DropResult, error) {
	t.Helper()
	return store.Drop(context.Background(), ns, digestOfNamespace(t, store, ns), confirmDrop, goAhead)
}

func mustDrop(t *testing.T, store *Store, ns string) DropResult {
	t.Helper()
	result, err := dropNamespace(t, store, ns)
	if err != nil {
		t.Fatalf("drop %s: %v", ns, err)
	}
	return result
}

func wantDropped(t *testing.T, result DropResult, listed int) {
	t.Helper()
	if result.GitExit == nil || *result.GitExit != 0 || result.Error != nil || result.Left != nil ||
		result.Outcome != DropDropped || result.Totals != (DropTotals{Listed: listed, Absent: listed}) {
		t.Fatalf("want a dropped namespace of %d refs, got %s", listed, describeDrop(result))
	}
}

func describeDrop(r DropResult) string {
	exit, text := "-", "-"
	if r.GitExit != nil {
		exit = fmt.Sprint(*r.GitExit)
	}
	if r.Error != nil {
		text = *r.Error
	}
	return fmt.Sprintf("{%s exit=%s signal=%q totals=%+v left=%v error=%q}", r.Outcome, exit, r.GitSignal, r.Totals, r.Left, text)
}

func makeSnapshots(t *testing.T, dir string, store *Store, n int) []Snapshot {
	t.Helper()
	var made []Snapshot
	for i := range n {
		writeFile(t, dir, "tracked.txt", fmt.Sprintf("edit %d\n", i))
		made = append(made, create(t, store, fmt.Sprintf("edit %d", i)))
	}
	return made
}

func namespaceRefs(t *testing.T, dir, ns string) []string {
	t.Helper()
	return lines(git(t, dir, "for-each-ref", "--format=%(refname) %(objectname) %(symref)", refsPrefix+ns+"/"))
}

// itemRefs reads standard output alone, because Git 2.30 adds a warning about
// a dangling symbolic latest to standard error.
func itemRefs(t *testing.T, dir, ns string) []string {
	t.Helper()
	cmd := exec.Command("git", "for-each-ref", "--format=%(refname) %(objectname)", refsPrefix+ns+"/items/")
	cmd.Dir, cmd.Env = dir, sanitizedEnv()
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("list item refs: %v", err)
	}
	return lines(strings.TrimSpace(string(out)))
}

func refValue(t *testing.T, dir, ref string) string {
	t.Helper()
	return git(t, dir, "for-each-ref", "--format=%(objectname)", ref)
}

func atStep(t *testing.T, step string, run func()) {
	t.Helper()
	replace(t, &afterDropStep, func(point string) {
		if point == step {
			run()
		}
	})
}

func without(fingerprint, prefix string) string {
	var kept []string
	for _, l := range strings.Split(fingerprint, "\n") {
		if !strings.HasPrefix(l, prefix) {
			kept = append(kept, l)
		}
	}
	return strings.Join(kept, "\n")
}

func TestDropDeletesEveryRefOfTheNamespaceOnly(t *testing.T) {
	cache := useDropCache(t)
	eachConfig(t, false, func(t *testing.T, dir string) {
		store := newStore(t, dir)
		ns := store.ns
		writeFile(t, dir, ".gitignore", "ignored.txt\n")
		git(t, dir, "add", ".gitignore")
		git(t, dir, "commit", "-m", "ignore")
		makeSnapshots(t, dir, store, 2)
		writeFile(t, dir, "staged.txt", "staged\n")
		git(t, dir, "add", "staged.txt")
		writeFile(t, dir, "untracked.txt", "untracked\n")
		writeFile(t, dir, "ignored.txt", "ignored\n")
		linked := addWorktree(t, dir, "linked")
		linkedStore := newStore(t, linked)
		writeFile(t, linked, "linked.txt", "linked\n")
		create(t, linkedStore, "linked")
		c := commitOf(t, dir, "planted")
		plant(t, dir, itemRef("00000000000000b1", 1, c), c)
		plant(t, dir, latestOf("00000000000000b1"), c)
		plant(t, dir, refsPrefix+"tmp/x", c)
		git(t, dir, "branch", "precious")

		type state struct {
			gitDir, mainTree, linkedTree map[string]string
			refs, linkedRefs             string
		}
		take := func() state {
			return state{gitDirFiles(t, dir), worktreeFingerprint(t, dir), worktreeFingerprint(t, linked), refsFingerprint(t, dir), refsFingerprint(t, linked)}
		}
		before := take()
		result := mustDrop(t, store, ns)
		after := take()

		wantDropped(t, result, 3)
		if got := namespaceRefs(t, dir, ns); len(got) != 0 {
			t.Fatalf("the namespace still holds %v", got)
		}
		if changes := gitDirChanges(before.gitDir, after.gitDir, "packed-refs", "reftable/", restoreLockName, "refs/agent-snapshots/"+ns); len(changes) > 0 {
			t.Fatalf("the drop changed the Git directory outside its namespace: %v", changes)
		}
		if _, ok := after.gitDir[restoreLockName]; !ok {
			t.Fatalf("the drop left no restore lock file")
		}
		if !reflect.DeepEqual(before.mainTree, after.mainTree) || !reflect.DeepEqual(before.linkedTree, after.linkedTree) {
			t.Fatalf("the drop changed a working tree")
		}
		prefix := refsPrefix + ns + "/"
		if without(before.refs, prefix) != after.refs || without(before.linkedRefs, prefix) != after.linkedRefs {
			t.Fatalf("the drop changed HEAD, a ref outside its namespace, the index, or the configuration:\n%s\n--- after\n%s", without(before.refs, prefix), after.refs)
		}
		for _, ref := range []string{latestOf(linkedStore.ns), latestOf("00000000000000b1"), refsPrefix + "tmp/x", "refs/heads/precious"} {
			if refValue(t, dir, ref) == "" {
				t.Fatalf("%s is gone", ref)
			}
		}
		if _, err := os.Stat(result.Record); err != nil {
			t.Fatalf("the record is missing: %v", err)
		}
		if !strings.HasPrefix(result.Record, dropDir(cache)+string(filepath.Separator)) || !strings.HasSuffix(result.Record, "-"+ns+".txt") {
			t.Fatalf("record path %s", result.Record)
		}
	})
}

func TestDropRefusesAStaleDigest(t *testing.T) {
	cache := useDropCache(t)
	eachConfig(t, false, func(t *testing.T, dir string) {
		store := newStore(t, dir)
		makeSnapshots(t, dir, store, 2)
		digest := digestOfNamespace(t, store, store.ns)
		writeFile(t, dir, "tracked.txt", "after the report\n")
		create(t, store, "after the report")
		before := refsFingerprint(t, dir)

		_, err := store.Drop(context.Background(), store.ns, digest, confirmDrop, goAhead)
		if !errors.Is(err, ErrNamespaceChanged) {
			t.Fatalf("want ErrNamespaceChanged, got %v", err)
		}
		if refsFingerprint(t, dir) != before {
			t.Fatalf("a stale digest deleted a ref")
		}
		if _, err := os.Stat(dropDir(cache)); !errors.Is(err, fs.ErrNotExist) {
			t.Fatalf("a refused drop made a record directory: %v", err)
		}
	})
}

func TestDropRefusesAConcurrentCreate(t *testing.T) {
	useDropCache(t)
	eachConfig(t, false, func(t *testing.T, dir string) {
		store := newStore(t, dir)
		ns := store.ns
		makeSnapshots(t, dir, store, 2)
		items := lines(git(t, dir, "for-each-ref", "--format=%(refname) %(objectname)", refsPrefix+ns+"/items/"))
		latest := refValue(t, dir, latestOf(ns))
		atStep(t, "8.synced", func() {
			writeFile(t, dir, "tracked.txt", "created at the seam\n")
			create(t, store, "at the seam")
		})

		result := mustDrop(t, store, ns)

		if result.Outcome != DropRefused || result.GitExit == nil || *result.GitExit == 0 || result.Totals != (DropTotals{Listed: 3, Unchanged: 2, Changed: 1}) ||
			result.Left != nil || result.Error == nil || !strings.Contains(*result.Error, "but expected") {
			t.Fatalf("want a refused drop with the items unchanged and latest changed, got %s", describeDrop(result))
		}
		now := lines(git(t, dir, "for-each-ref", "--format=%(refname) %(objectname)", refsPrefix+ns+"/items/"))
		for _, item := range items {
			if !slices.Contains(now, item) {
				t.Fatalf("item %q was deleted", item)
			}
		}
		if refValue(t, dir, latestOf(ns)) == latest {
			t.Fatalf("latest did not move")
		}
	})
}

func symbolicRefExists(t *testing.T, dir, ref string) bool {
	t.Helper()
	cmd := exec.Command("git", "symbolic-ref", "-q", ref)
	cmd.Dir = dir
	cmd.Env = sanitizedEnv()
	return cmd.Run() == nil
}

func plantNamespace(t *testing.T, dir, ns string, items int) []string {
	t.Helper()
	var commits []string
	for n := 1; n <= items; n++ {
		c := commitOf(t, dir, fmt.Sprintf("planted %d", n))
		plant(t, dir, itemRef(ns, n, c), c)
		commits = append(commits, c)
	}
	return commits
}

func TestDropEachLatestState(t *testing.T) {
	useDropCache(t)
	const ns = "00000000000000c1"
	states := []struct {
		name     string
		listed   int
		dangling bool
		plant    func(t *testing.T, dir string, commits []string)
	}{
		{"missing", 2, false, func(t *testing.T, dir string, commits []string) {}},
		{"a blob", 3, false, func(t *testing.T, dir string, commits []string) {
			blob := filepath.Join(t.TempDir(), "blob")
			if err := os.WriteFile(blob, []byte("not a commit\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			plant(t, dir, latestOf(ns), git(t, dir, "hash-object", "-w", blob))
		}},
		{"a symbolic ref", 3, false, func(t *testing.T, dir string, commits []string) {
			git(t, dir, "symbolic-ref", latestOf(ns), "refs/heads/main")
		}},
		{"a dangling symbolic ref", 3, true, func(t *testing.T, dir string, commits []string) {
			git(t, dir, "symbolic-ref", latestOf(ns), "refs/heads/ghost")
		}},
		{"a missing object", 3, false, func(t *testing.T, dir string, commits []string) {
			gone := commitOf(t, dir, "gone")
			plant(t, dir, latestOf(ns), gone)
			removeLooseObject(t, dir, gone)
		}},
		{"a symbolic item", 4, false, func(t *testing.T, dir string, commits []string) {
			plant(t, dir, latestOf(ns), commits[0])
			git(t, dir, "symbolic-ref", itemRef(ns, 3, commits[0]), "refs/heads/main")
		}},
	}
	for _, state := range states {
		t.Run(state.name, func(t *testing.T) {
			eachConfig(t, false, func(t *testing.T, dir string) {
				store := newStore(t, dir)
				state.plant(t, dir, plantNamespace(t, dir, ns, 2))
				main := refValue(t, dir, "refs/heads/main")
				if state.dangling && danglingSymrefIsBroken() {
					if _, err := dropNamespace(t, store, ns); !errors.Is(err, ErrBrokenRef) || len(itemRefs(t, dir, ns)) != 2 || !symbolicRefExists(t, dir, latestOf(ns)) {
						t.Fatalf("want a refusal of the broken latest with nothing deleted, got %v", err)
					}
					return
				}

				result := mustDrop(t, store, ns)

				wantDropped(t, result, state.listed)
				if got := namespaceRefs(t, dir, ns); len(got) != 0 || symbolicRefExists(t, dir, latestOf(ns)) {
					t.Fatalf("the namespace still holds %v", got)
				}
				if refValue(t, dir, "refs/heads/main") != main || refValue(t, dir, "refs/heads/ghost") != "" {
					t.Fatalf("the drop moved a branch")
				}
			})
		})
	}

	t.Run("missing, then written at the seam", func(t *testing.T) {
		eachConfig(t, false, func(t *testing.T, dir string) {
			store := newStore(t, dir)
			commits := plantNamespace(t, dir, ns, 2)
			digest := digestOfNamespace(t, store, ns)
			atStep(t, "8.synced", func() { plant(t, dir, latestOf(ns), commits[0]) })

			result, err := store.Drop(context.Background(), ns, digest, confirmDrop, goAhead)

			if err != nil {
				t.Fatal(err)
			}
			want := DropResult{Outcome: DropRefused, Namespace: ns, Digest: digest, Record: result.Record, GitExit: result.GitExit, Totals: DropTotals{Listed: 2, Unchanged: 2}, Error: result.Error}
			if !reflect.DeepEqual(result, want) || result.GitExit == nil || *result.GitExit == 0 || result.Error == nil || !strings.Contains(*result.Error, "reference already exists") {
				t.Fatalf("got %s", describeDrop(result))
			}
			if got := namespaceRefs(t, dir, ns); len(got) != 3 {
				t.Fatalf("the refused drop left %v", got)
			}
		})
	})
}

func TestDropDeletesARefToAMissingObject(t *testing.T) {
	useDropCache(t)
	const ns = "00000000000000c2"
	eachConfig(t, false, func(t *testing.T, dir string) {
		store := newStore(t, dir)
		goneItem, goneLatest := commitOf(t, dir, "gone item"), commitOf(t, dir, "gone latest")
		plant(t, dir, itemRef(ns, 1, goneItem), goneItem)
		plant(t, dir, latestOf(ns), goneLatest)
		removeLooseObject(t, dir, goneItem)
		removeLooseObject(t, dir, goneLatest)

		wantDropped(t, mustDrop(t, store, ns), 2)

		if got := namespaceRefs(t, dir, ns); len(got) != 0 {
			t.Fatalf("the namespace still holds %v", got)
		}
	})
}
