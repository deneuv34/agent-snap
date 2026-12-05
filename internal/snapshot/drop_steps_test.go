//go:build darwin || linux

package snapshot

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
)

func TestDropValidatesNamespaceAndDigest(t *testing.T) {
	for name, want := range map[string]bool{
		"0123456789abcdef": true, "0123456789ABCDEF": false, "0123456789abcde": false, "0123456789abcdef0": false,
		"0123456789abcdeg": false, "": false, "../../../../etc/x": false,
	} {
		if got := ValidNamespace(name); got != want {
			t.Errorf("ValidNamespace(%q) = %v", name, got)
		}
	}
	for digest, want := range map[string]bool{
		strings.Repeat("a", 64): true, strings.Repeat("A", 64): false, strings.Repeat("a", 63): false, strings.Repeat("a", 65): false,
		strings.Repeat("g", 64): false, "": false,
	} {
		if got := ValidDigest(digest); got != want {
			t.Errorf("ValidDigest(%q) = %v", digest, got)
		}
	}
}

func TestDropRefusesAMalformedRequest(t *testing.T) {
	useDropCache(t)
	store := newStore(t, testRepo(t))
	for _, c := range []struct{ ns, digest string }{
		{"short", strings.Repeat("a", 64)}, {strings.Repeat("a", 16), "short"}, {"../../../../tmp/xxxx", strings.Repeat("a", 64)},
	} {
		_, err := store.Drop(context.Background(), c.ns, c.digest, func(DropPrompt) bool { t.Error("the prompt must not show"); return true }, goAhead)
		if err == nil || errors.Is(err, ErrNamespaceNotFound) {
			t.Errorf("%+v: got %v", c, err)
		}
	}
}

func TestDropRefusesAnUnknownNamespace(t *testing.T) {
	useDropCache(t)
	eachConfig(t, false, func(t *testing.T, dir string) {
		store := newStore(t, dir)
		makeSnapshots(t, dir, store, 1)
		git(t, dir, "symbolic-ref", latestOf("00000000000000a2"), "refs/heads/ghost")

		for _, c := range []struct {
			ns   string
			want error
		}{{"00000000000000a1", ErrNamespaceNotFound}, {"00000000000000a2", ErrNamespaceNotFound}} {
			if c.ns == "00000000000000a2" && danglingSymrefIsBroken() {
				c.want = ErrBrokenRef
			}
			_, err := store.Drop(context.Background(), c.ns, strings.Repeat("0", 64), confirmDrop, goAhead)
			if !errors.Is(err, c.want) {
				t.Errorf("%s: want %v, got %v", c.ns, c.want, err)
			}
		}
	})
}

func TestDropRefusesADigestThatIsNotTheNamespaces(t *testing.T) {
	useDropCache(t)
	dir := testRepo(t)
	store := newStore(t, dir)
	makeSnapshots(t, dir, store, 1)
	before := refsFingerprint(t, dir)

	_, err := store.Drop(context.Background(), store.ns, strings.Repeat("0", 64), confirmDrop, goAhead)

	if !errors.Is(err, ErrNamespaceChanged) || refsFingerprint(t, dir) != before {
		t.Fatalf("got %v", err)
	}
}

func TestDropDeclines(t *testing.T) {
	cache := useDropCache(t)
	setup := func(t *testing.T) (string, *Store, string) {
		dir := testRepo(t)
		store := newStore(t, dir)
		makeSnapshots(t, dir, store, 2)
		return dir, store, digestOfNamespace(t, store, store.ns)
	}
	wantUntouched := func(t *testing.T, dir string, store *Store, before string) {
		t.Helper()
		if refsFingerprint(t, dir) != before {
			t.Fatalf("a declined drop deleted a ref")
		}
		takeLock(t, store)
	}

	t.Run("the person does not confirm", func(t *testing.T) {
		dir, store, digest := setup(t)
		before := refsFingerprint(t, dir)
		_, err := store.Drop(context.Background(), store.ns, digest, func(DropPrompt) bool { return false }, func() bool {
			t.Error("beforeGit must not run after a decline")
			return true
		})
		if !errors.Is(err, ErrDropDeclined) {
			t.Fatalf("got %v", err)
		}
		wantUntouched(t, dir, store, before)
		if _, err := os.Stat(filepath.Join(cache, "agent-snap")); err == nil {
			t.Fatalf("a declined drop made a record")
		}
	})

	t.Run("the context ended before the first read", func(t *testing.T) {
		dir, store, digest := setup(t)
		before := refsFingerprint(t, dir)
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		_, err := store.Drop(ctx, store.ns, digest, func(DropPrompt) bool { t.Error("the prompt must not show"); return true }, goAhead)
		if !errors.Is(err, ErrDropDeclined) || !errors.Is(err, context.Canceled) {
			t.Fatalf("a read stopped by the person's signal declines, got %v", err)
		}
		wantUntouched(t, dir, store, before)
	})

	t.Run("the context ended while the prompt waited", func(t *testing.T) {
		dir, store, digest := setup(t)
		before := refsFingerprint(t, dir)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		_, err := store.Drop(ctx, store.ns, digest, func(DropPrompt) bool { cancel(); return true }, func() bool {
			t.Error("beforeGit must not run after the second read failed")
			return true
		})
		if !errors.Is(err, ErrDropDeclined) {
			t.Fatalf("got %v", err)
		}
		wantUntouched(t, dir, store, before)
	})

	t.Run("beforeGit", func(t *testing.T) {
		dir, store, digest := setup(t)
		before := refsFingerprint(t, dir)
		_, err := store.Drop(context.Background(), store.ns, digest, confirmDrop, func() bool { return false })
		if !errors.Is(err, ErrDropDeclined) {
			t.Fatalf("got %v", err)
		}
		wantUntouched(t, dir, store, before)
	})
}

func TestDropStepsRunInOrder(t *testing.T) {
	useDropCache(t)
	dir := testRepo(t)
	store := newStore(t, dir)
	makeSnapshots(t, dir, store, 2)
	var points []string
	replace(t, &afterDropStep, func(point string) { points = append(points, point) })

	mustDrop(t, store, store.ns)

	if got, want := strings.Join(points, " "), "4 5 6 7 8.synced 8 9 10"; got != want {
		t.Fatalf("steps %q, want %q", got, want)
	}
}

func TestDropFailsBeforeGitWhenItCannotStart(t *testing.T) {
	useDropCache(t)
	for name, runner := range map[string]func(*exec.Cmd) error{
		"the start fails":              func(*exec.Cmd) error { return errors.New("no fork") },
		"the runner starts no process": func(*exec.Cmd) error { return nil },
	} {
		t.Run(name, func(t *testing.T) {
			dir := testRepo(t)
			store := newStore(t, dir)
			makeSnapshots(t, dir, store, 2)
			replace(t, &runDropGit, runner)
			before := refsFingerprint(t, dir)

			_, err := dropNamespace(t, store, store.ns)

			if err == nil || !strings.HasPrefix(err.Error(), "start git: ") {
				t.Fatalf("got %v", err)
			}
			if refsFingerprint(t, dir) != before {
				t.Fatalf("a drop that never started Git deleted a ref")
			}
			takeLock(t, store)
		})
	}
}

func TestDropSupportRefusesAnOldGit(t *testing.T) {
	fake := func(t *testing.T, version string) {
		bin := t.TempDir()
		script := fmt.Sprintf("#!/bin/sh\necho %q\n", version)
		if err := os.WriteFile(filepath.Join(bin, "git"), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
		t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	}

	t.Run("2.29.3", func(t *testing.T) {
		fake(t, "git version 2.29.3")
		if err := CheckDropSupport(context.Background()); !errors.Is(err, ErrDropGitTooOld) || err.Error() != "drop needs git 2.30 or later" {
			t.Fatalf("got %v", err)
		}
	})
	t.Run("2.30.0", func(t *testing.T) {
		fake(t, "git version 2.30.0")
		if err := CheckDropSupport(context.Background()); err != nil {
			t.Fatalf("got %v", err)
		}
	})
	t.Run("output that is no version", func(t *testing.T) {
		fake(t, "not git")
		if err := CheckDropSupport(context.Background()); err == nil || errors.Is(err, ErrDropGitTooOld) {
			t.Fatalf("got %v", err)
		}
	})
	t.Run("the Git on this machine", func(t *testing.T) {
		if err := CheckDropSupport(context.Background()); err != nil {
			t.Fatalf("got %v", err)
		}
	})
}

func TestDropNamesSignalsByTheirConstant(t *testing.T) {
	for sig, want := range map[syscall.Signal]string{syscall.SIGKILL: "SIGKILL", syscall.SIGTERM: "SIGTERM", syscall.SIGINT: "SIGINT", syscall.Signal(99): "signal 99"} {
		if got := signalName(sig); got != want {
			t.Errorf("signalName(%d) = %q, want %q", sig, got, want)
		}
	}
}

func TestDropTakesNoLockForAnUnmappedNamespace(t *testing.T) {
	useDropCache(t)
	const ns = "00000000000000c9"
	dir := testRepo(t)
	store := newStore(t, dir)
	plantNamespace(t, dir, ns, 2)
	holder := holdLockInAnotherProcess(t, dir)
	defer func() { _ = holder.Process.Kill(); _ = holder.Wait() }()

	result := mustDrop(t, store, ns)

	wantDropped(t, result, 2)
}

func TestDropPromptNamesTheNamespace(t *testing.T) {
	cache := useDropCache(t)
	dir := testRepo(t)
	store := newStore(t, dir)
	makeSnapshots(t, dir, store, 2)
	const unmapped = "00000000000000c8"
	plantNamespace(t, dir, unmapped, 1)
	var prompts []DropPrompt
	confirm := func(p DropPrompt) bool { prompts = append(prompts, p); return true }
	report := reportOf(t, store)

	var results []DropResult
	for _, ns := range []string{store.ns, unmapped} {
		result, err := store.Drop(context.Background(), ns, entryFor(t, report, ns).Digest, confirm, goAhead)
		if err != nil {
			t.Fatal(err)
		}
		results = append(results, result)
	}

	own, other := prompts[0], prompts[1]
	if !reflect.DeepEqual(own.Namespace, entryFor(t, report, store.ns)) || !own.Namespace.Current || !own.Mapped || own.Namespace.Worktree != realPath(t, dir) {
		t.Errorf("prompt of the worktree's namespace: %+v", own)
	}
	if !reflect.DeepEqual(other.Namespace, entryFor(t, report, unmapped)) || other.Namespace.Current || other.Mapped || other.Namespace.Worktree != "" {
		t.Errorf("prompt of a namespace that no worktree maps to: %+v", other)
	}
	for i, p := range prompts {
		if p.Record != results[i].Record || filepath.Dir(p.Record) != dropDir(cache) {
			t.Errorf("prompt %d names %s, the result names %s", i, p.Record, results[i].Record)
		}
	}
}

func TestDropLogsNothingWhenItSucceeds(t *testing.T) {
	useDropCache(t)
	dir := testRepo(t)
	store := newStore(t, dir)
	makeSnapshots(t, dir, store, 2)
	var log bytes.Buffer
	replace[io.Writer](t, &dropLog, &log)

	result := mustDrop(t, store, store.ns)

	wantDropped(t, result, 3)
	if log.Len() != 0 {
		t.Fatalf("a clean drop logged %q", log.String())
	}
}

func TestDropRefusesANamespaceThatChangedWhilePromptWaited(t *testing.T) {
	cache := useDropCache(t)
	eachConfig(t, false, func(t *testing.T, dir string) {
		store := newStore(t, dir)
		makeSnapshots(t, dir, store, 2)
		started := 0
		replace(t, &runDropGit, func(cmd *exec.Cmd) error { started++; return cmd.Run() })
		var before string
		confirm := func(DropPrompt) bool {
			writeFile(t, dir, "tracked.txt", "created while the prompt waited\n")
			create(t, store, "while the prompt waited")
			before = refsFingerprint(t, dir)
			return true
		}

		_, err := store.Drop(context.Background(), store.ns, digestOfNamespace(t, store, store.ns), confirm, func() bool {
			t.Error("beforeGit must not run for a changed namespace")
			return true
		})

		if !errors.Is(err, ErrNamespaceChanged) || started != 0 {
			t.Fatalf("err %v, Git started %d times", err, started)
		}
		if refsFingerprint(t, dir) != before || len(namespaceRefs(t, dir, store.ns)) != 4 {
			t.Fatalf("a drop of a changed namespace deleted a ref")
		}
		if _, err := os.Stat(filepath.Join(cache, "agent-snap")); err == nil {
			t.Fatalf("a drop of a changed namespace made a record")
		}
		takeLock(t, store)
	})
}
