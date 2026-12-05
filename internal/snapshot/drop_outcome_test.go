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
	"reflect"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

func eachConfigWhere(t *testing.T, keep func(repoConfig) bool, run func(t *testing.T, dir string)) {
	t.Helper()
	for _, c := range retentionConfigs {
		if !keep(c) {
			continue
		}
		t.Run(c.name(), func(t *testing.T) {
			dir := t.TempDir()
			initRepoIn(t, dir, c)
			run(t, dir)
		})
	}
}

func isSHA1(c repoConfig) bool { return c.objectFormat == "sha1" }

func isFiles(c repoConfig) bool { return c.refFormat == "files" }

func isReftableConfig(c repoConfig) bool { return c.refFormat == "reftable" }

func hooksPathOf(t *testing.T, cmd *exec.Cmd) string {
	t.Helper()
	for _, arg := range cmd.Args {
		if path, ok := strings.CutPrefix(arg, "core.hooksPath="); ok {
			return path
		}
	}
	t.Fatalf("Git has no core.hooksPath pin: %v", cmd.Args)
	return ""
}

func waitForFile(t *testing.T, path string) {
	t.Helper()
	for deadline := time.Now().Add(20 * time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		if _, err := os.Stat(path); err == nil {
			return
		}
	}
	t.Fatalf("%s never appeared", path)
}

func standIn(cmd *exec.Cmd, script string) {
	sh, _ := exec.LookPath("sh")
	cmd.Path, cmd.Args = sh, []string{"sh", "-c", script}
}

func gatedCreator(store *Store, gate <-chan struct{}, arrived chan<- struct{}) *Store {
	gated := *store
	var once sync.Once
	gated.run = func(cmd *exec.Cmd, args []string) (string, error) {
		if slices.Contains(args, "update-ref") {
			once.Do(func() { arrived <- struct{}{}; <-gate })
		}
		return output(cmd, args)
	}
	return &gated
}

func TestDropRacesCreates(t *testing.T) {
	useDropCache(t)
	const rounds, creators, perCreator = 4, 3, 2
	realRun := runDropGit
	eachConfigWhere(t, isSHA1, func(t *testing.T, dir string) {
		store := newStore(t, dir)
		ns := store.ns
		for round := range rounds {
			makeSnapshots(t, dir, store, 3)
			digest := digestOfNamespace(t, store, ns)
			before := lines(git(t, dir, "for-each-ref", "--format=%(refname) %(objectname)", refsPrefix+ns+"/"))

			var wg sync.WaitGroup
			var mu sync.Mutex
			var failures []error
			gate, arrived := make(chan struct{}), make(chan struct{}, creators)
			startCreator := func(g int) {
				defer wg.Done()
				creator := gatedCreator(store, gate, arrived)
				for i := range perCreator {
					name := fmt.Sprintf("race-%d-%d-%d.txt", round, g, i)
					err := os.WriteFile(filepath.Join(dir, name), []byte(name), 0o644)
					if err == nil {
						_, err = creator.Create(context.Background(), "race", Origin{})
					}
					if err != nil && !strings.Contains(err.Error(), "may hold it") && !strings.Contains(err.Error(), "cannot lock references") {
						mu.Lock()
						failures = append(failures, err)
						mu.Unlock()
					}
				}
			}
			replace(t, &afterDropStep, func(point string) {
				switch point {
				case "5":
					for g := range creators {
						wg.Add(1)
						go startCreator(g)
					}
				case "7":
					for range creators {
						select {
						case <-arrived:
						case <-time.After(60 * time.Second):
							t.Fatalf("round %d: a create never reached its transaction", round)
						}
					}
				case "8":
					if round%2 == 0 {
						close(gate)
					}
				}
			})
			if round%2 == 1 {
				replace(t, &runDropGit, func(cmd *exec.Cmd) error {
					if err := cmd.Start(); err != nil {
						return err
					}
					close(gate)
					return cmd.Wait()
				})
			} else {
				replace(t, &runDropGit, realRun)
			}
			result, err := store.Drop(context.Background(), ns, digest, confirmDrop, goAhead)
			wg.Wait()
			if err != nil || len(failures) > 0 {
				t.Fatalf("round %d: drop error %v, create failures %v", round, err, failures)
			}

			t.Logf("round %d: %s", round, result.Outcome)
			switch result.Outcome {
			case DropRefused:
				now := lines(git(t, dir, "for-each-ref", "--format=%(refname) %(objectname)", refsPrefix+ns+"/"))
				for _, ref := range before {
					if !strings.Contains(ref, "/latest ") && !slices.Contains(now, ref) {
						t.Fatalf("round %d: a refused drop lost %q: %s", round, ref, describeDrop(result))
					}
				}
			case DropDropped:
				wantChainFromHead(t, dir, ns)
			default:
				t.Fatalf("round %d: %s", round, describeDrop(result))
			}
		}
	})
}

func wantChainFromHead(t *testing.T, dir, ns string) {
	t.Helper()
	items := lines(git(t, dir, "for-each-ref", "--format=%(objectname)", refsPrefix+ns+"/items/"))
	latest := refValue(t, dir, latestOf(ns))
	if latest == "" {
		if len(items) != 0 {
			t.Fatalf("the namespace has no latest and holds %v", items)
		}
		return
	}
	chain := lines(git(t, dir, "rev-list", latest, "^HEAD"))
	if len(chain) != len(items) {
		t.Fatalf("the chain holds %d commits past HEAD, and the namespace holds %d snapshots", len(chain), len(items))
	}
	for _, item := range items {
		if !slices.Contains(chain, item) {
			t.Fatalf("snapshot %s is not on the chain %v", item, chain)
		}
	}
	if oldest := chain[len(chain)-1]; git(t, dir, "rev-parse", oldest+"^") != git(t, dir, "rev-parse", "HEAD") {
		t.Fatalf("the chain starts at %s, not at HEAD", oldest)
	}
}

func TestDropKeepsALatestMovedAfterGitDied(t *testing.T) {
	useDropCache(t)
	eachConfigWhere(t, isFiles, func(t *testing.T, dir string) {
		store := newStore(t, dir)
		ns := store.ns
		makeSnapshots(t, dir, store, 3)
		moved := commitOf(t, dir, "moved")
		itemsOf := func() []string {
			return lines(git(t, dir, "for-each-ref", "--format=%(refname) %(objectname) %(symref)", refsPrefix+ns+"/items/"))
		}
		items := itemsOf()
		scratch := t.TempDir()
		ready, proceed := filepath.Join(scratch, "ready"), filepath.Join(scratch, "proceed")
		replace(t, &runDropGit, func(cmd *exec.Cmd) error {
			hook := fmt.Sprintf("#!/bin/sh\ncat >/dev/null\nif [ \"$1\" = prepared ]; then : > %q; while [ ! -e %q ]; do sleep 0.01; done; fi\n", ready, proceed)
			if err := os.WriteFile(filepath.Join(hooksPathOf(t, cmd), "reference-transaction"), []byte(hook), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := cmd.Start(); err != nil {
				return err
			}
			waitForFile(t, ready)
			if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
				t.Fatal(err)
			}
			err := cmd.Wait()
			plant(t, dir, latestOf(ns), moved)
			if err := os.WriteFile(proceed, nil, 0o644); err != nil {
				t.Fatal(err)
			}
			return err
		})

		result := mustDrop(t, store, ns)

		if result.Outcome != DropRefused || result.GitSignal != "SIGTERM" || result.GitExit != nil || result.Error == nil ||
			result.Totals != (DropTotals{Listed: 4, Unchanged: 3, Changed: 1}) {
			t.Fatalf("got %s", describeDrop(result))
		}
		if refValue(t, dir, latestOf(ns)) != moved {
			t.Fatalf("the moved latest was deleted")
		}
		if !reflect.DeepEqual(itemsOf(), items) {
			t.Fatalf("an item was deleted: %v", itemsOf())
		}
	})
}

func TestDropNeverTouchesOtherRefs(t *testing.T) {
	useDropCache(t)
	eachConfig(t, false, func(t *testing.T, dir string) {
		store := newStore(t, dir)
		makeSnapshots(t, dir, store, 2)
		c := commitOf(t, dir, "other")
		other := []string{refsPrefix + "tmp/x", refsPrefix + "README", itemRef("00000000000000b1", 1, c), latestOf("00000000000000b1"), "refs/heads/precious", "refs/tags/v1"}
		for _, ref := range other {
			plant(t, dir, ref, c)
		}

		wantDropped(t, mustDrop(t, store, store.ns), 3)

		for _, ref := range other {
			if refValue(t, dir, ref) != c {
				t.Fatalf("%s changed", ref)
			}
		}
	})
}

func TestDropUnderPackedRefs(t *testing.T) {
	useDropCache(t)
	eachConfigWhere(t, isFiles, func(t *testing.T, dir string) {
		store := newStore(t, dir)
		makeSnapshots(t, dir, store, 3)
		git(t, dir, "pack-refs", "--all")
		writeFile(t, dir, "tracked.txt", "after packing\n")
		create(t, store, "loose beside packed")
		packed, err := os.ReadFile(filepath.Join(commonDirOf(t, dir), "packed-refs"))
		if err != nil || !bytes.Contains(packed, []byte(store.ns)) {
			t.Fatalf("the namespace is not packed: %v", err)
		}

		wantDropped(t, mustDrop(t, store, store.ns), 5)

		if packed, _ := os.ReadFile(filepath.Join(commonDirOf(t, dir), "packed-refs")); bytes.Contains(packed, []byte(store.ns)) {
			t.Fatalf("packed-refs still names the namespace")
		}
	})
}

func TestDropOnReftable(t *testing.T) {
	useDropCache(t)
	eachConfigWhere(t, isReftableConfig, func(t *testing.T, dir string) {
		store := newStore(t, dir)
		makeSnapshots(t, dir, store, 3)
		linked := addWorktree(t, dir, "linked")
		linkedStore := newStore(t, linked)
		writeFile(t, linked, "linked.txt", "linked\n")
		create(t, linkedStore, "linked")

		wantDropped(t, mustDrop(t, store, store.ns), 4)

		if _, err := os.Stat(filepath.Join(commonDirOf(t, dir), "reftable", "tables.list.lock")); !errors.Is(err, fs.ErrNotExist) {
			t.Fatalf("the drop left the table list lock: %v", err)
		}
		git(t, dir, "pack-refs", "--all")
		git(t, dir, "fsck")
		if len(namespaceRefs(t, dir, linkedStore.ns)) != 2 {
			t.Fatalf("the linked worktree's namespace changed")
		}
	})
}

func TestDropDoesNotClaimARefDeletedByAnotherProcess(t *testing.T) {
	useDropCache(t)
	eachConfig(t, false, func(t *testing.T, dir string) {
		store := newStore(t, dir)
		ns := store.ns
		makeSnapshots(t, dir, store, 3)
		refs := lines(git(t, dir, "for-each-ref", "--format=%(refname)", refsPrefix+ns+"/"))
		atStep(t, "8.synced", func() { git(t, dir, "update-ref", "--no-deref", "-d", refs[0]) })

		result := mustDrop(t, store, ns)

		if result.Outcome != DropUnknown || result.Totals != (DropTotals{Listed: 4, Unchanged: 3, Absent: 1}) ||
			!reflect.DeepEqual(result.Left, refs[1:]) || result.Error == nil {
			t.Fatalf("got %s, want unknown with %v left", describeDrop(result), refs[1:])
		}
		if len(namespaceRefs(t, dir, ns)) != 3 {
			t.Fatalf("the refused transaction deleted a ref")
		}
	})
}

func TestDropReportsUnknownWhenTheAfterReadFails(t *testing.T) {
	useDropCache(t)
	eachConfig(t, false, func(t *testing.T, dir string) {
		store := newStore(t, dir)
		makeSnapshots(t, dir, store, 2)
		var log bytes.Buffer
		replace[io.Writer](t, &dropLog, &log)
		replace(t, &readAfterDrop, func(*Store, context.Context, string) (namespaceView, error) {
			return namespaceView{}, errors.New("the after-read failed")
		})

		result := mustDrop(t, store, store.ns)

		if result.Outcome != DropUnknown || result.Totals != (DropTotals{Listed: 3}) || result.Left != nil ||
			result.GitExit == nil || *result.GitExit != 0 || result.Error != nil {
			t.Fatalf("got %s", describeDrop(result))
		}
		if !strings.Contains(log.String(), "the after-read failed") {
			t.Fatalf("the failure was not logged: %q", log.String())
		}
		if len(namespaceRefs(t, dir, store.ns)) != 0 {
			t.Fatalf("Git deleted nothing")
		}
	})
}

func TestDropDecidesTheOutcomeFromStatusAndRefs(t *testing.T) {
	useDropCache(t)
	exits := []struct{ name, script string }{{"exit 0", "exit 0"}, {"exit 128", "exit 128"}, {"SIGKILL", "kill -9 $$"}}
	actions := []struct {
		name string
		run  func(t *testing.T, dir, ns string, refs []string)
	}{
		{"deleted none", func(*testing.T, string, string, []string) {}},
		{"deleted half", func(t *testing.T, dir, ns string, refs []string) {
			for _, ref := range refs[:2] {
				git(t, dir, "update-ref", "--no-deref", "-d", ref)
			}
		}},
		{"deleted all", func(t *testing.T, dir, ns string, refs []string) {
			for _, ref := range refs {
				git(t, dir, "update-ref", "--no-deref", "-d", ref)
			}
		}},
		{"moved latest", func(t *testing.T, dir, ns string, refs []string) {
			plant(t, dir, latestOf(ns), commitOf(t, dir, "moved"))
		}},
	}
	want := map[string]map[string]struct {
		outcome DropOutcome
		totals  DropTotals
	}{
		"exit 0": {
			"deleted none": {DropUnknown, DropTotals{Listed: 4, Unchanged: 4}},
			"deleted half": {DropUnknown, DropTotals{Listed: 4, Unchanged: 2, Absent: 2}},
			"deleted all":  {DropDropped, DropTotals{Listed: 4, Absent: 4}},
			"moved latest": {DropUnknown, DropTotals{Listed: 4, Unchanged: 3, Changed: 1}},
		},
		"exit 128": {
			"deleted none": {DropRefused, DropTotals{Listed: 4, Unchanged: 4}},
			"deleted half": {DropUnknown, DropTotals{Listed: 4, Unchanged: 2, Absent: 2}},
			"deleted all":  {DropUnknown, DropTotals{Listed: 4, Absent: 4}},
			"moved latest": {DropRefused, DropTotals{Listed: 4, Unchanged: 3, Changed: 1}},
		},
		"SIGKILL": {
			"deleted none": {DropRefused, DropTotals{Listed: 4, Unchanged: 4}},
			"deleted half": {DropUnknown, DropTotals{Listed: 4, Unchanged: 2, Absent: 2}},
			"deleted all":  {DropUnknown, DropTotals{Listed: 4, Absent: 4}},
			"moved latest": {DropRefused, DropTotals{Listed: 4, Unchanged: 3, Changed: 1}},
		},
	}
	for _, exit := range exits {
		for _, action := range actions {
			t.Run(exit.name+"/"+action.name, func(t *testing.T) {
				dir := testRepo(t)
				store := newStore(t, dir)
				ns := store.ns
				makeSnapshots(t, dir, store, 3)
				refs := lines(git(t, dir, "for-each-ref", "--format=%(refname)", refsPrefix+ns+"/"))
				replace(t, &runDropGit, func(cmd *exec.Cmd) error {
					action.run(t, dir, ns, refs)
					standIn(cmd, exit.script)
					if err := cmd.Start(); err != nil {
						return err
					}
					return cmd.Wait()
				})

				result := mustDrop(t, store, ns)

				expected := want[exit.name][action.name]
				if result.Outcome != expected.outcome || result.Totals != expected.totals {
					t.Fatalf("got %s, want %s with %+v", describeDrop(result), expected.outcome, expected.totals)
				}
				if exit.name == "SIGKILL" && (result.GitSignal != "SIGKILL" || result.GitExit != nil) ||
					exit.name == "exit 128" && (result.GitSignal != "" || result.GitExit == nil || *result.GitExit != 128) ||
					exit.name == "exit 0" && (result.GitExit == nil || *result.GitExit != 0 || result.GitSignal != "") {
					t.Fatalf("Git's end is misreported: %s", describeDrop(result))
				}
				if (result.Error == nil) != (exit.name == "exit 0") {
					t.Fatalf("error text must be present exactly when Git did not exit 0: %s", describeDrop(result))
				}
				var left []string
				if expected.outcome == DropUnknown {
					left = lines(git(t, dir, "for-each-ref", "--format=%(refname)", refsPrefix+ns+"/"))
				}
				if !reflect.DeepEqual(result.Left, left) {
					t.Fatalf("left %v, want %v", result.Left, left)
				}
			})
		}
	}
}

func TestDropGitIgnoresACancelledContext(t *testing.T) {
	useDropCache(t)
	t.Run("at the record sync", func(t *testing.T) {
		dir := testRepo(t)
		store := newStore(t, dir)
		makeSnapshots(t, dir, store, 2)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		atStep(t, "8.synced", cancel)

		result, err := store.Drop(ctx, store.ns, digestOfNamespace(t, store, store.ns), confirmDrop, goAhead)

		if err != nil {
			t.Fatal(err)
		}
		wantDropped(t, result, 3)
	})

	t.Run("after Git started", func(t *testing.T) {
		dir := testRepo(t)
		store := newStore(t, dir)
		makeSnapshots(t, dir, store, 2)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		replace(t, &runDropGit, func(cmd *exec.Cmd) error {
			if err := cmd.Start(); err != nil {
				return err
			}
			cancel()
			return cmd.Wait()
		})

		result, err := store.Drop(ctx, store.ns, digestOfNamespace(t, store, store.ns), confirmDrop, goAhead)

		if err != nil {
			t.Fatal(err)
		}
		wantDropped(t, result, 3)
	})
}

func TestDropStartsNoGitWhenBeforeGitRefuses(t *testing.T) {
	cache := useDropCache(t)
	eachConfig(t, false, func(t *testing.T, dir string) {
		store := newStore(t, dir)
		makeSnapshots(t, dir, store, 2)
		started := 0
		replace(t, &runDropGit, func(cmd *exec.Cmd) error { started++; return cmd.Start() })
		before := refsFingerprint(t, dir)

		_, err := store.Drop(context.Background(), store.ns, digestOfNamespace(t, store, store.ns), confirmDrop, func() bool { return false })

		if !errors.Is(err, ErrDropDeclined) || started != 0 {
			t.Fatalf("err %v, Git started %d times", err, started)
		}
		if refsFingerprint(t, dir) != before {
			t.Fatalf("a declined drop deleted a ref")
		}
		if _, err := os.Stat(filepath.Join(cache, "agent-snap")); !errors.Is(err, fs.ErrNotExist) {
			t.Fatalf("a declined drop made a record: %v", err)
		}
	})
}

func TestDropReportsUnknownWhenGitsStatusIsUnreadable(t *testing.T) {
	useDropCache(t)
	dir := testRepo(t)
	store := newStore(t, dir)
	makeSnapshots(t, dir, store, 2)
	var log bytes.Buffer
	replace[io.Writer](t, &dropLog, &log)
	replace(t, &runDropGit, func(cmd *exec.Cmd) error {
		if err := cmd.Run(); err != nil {
			t.Fatal(err)
		}
		return errors.New("wait: no child processes")
	})

	result := mustDrop(t, store, store.ns)

	if result.Outcome != DropUnknown || result.GitExit != nil || result.GitSignal != "" || result.Error == nil ||
		result.Totals != (DropTotals{Listed: 3, Absent: 3}) || result.Left != nil {
		t.Fatalf("got %s", describeDrop(result))
	}
	if !strings.Contains(log.String(), "wait: no child processes") {
		t.Fatalf("the failure was not logged: %q", log.String())
	}
}
