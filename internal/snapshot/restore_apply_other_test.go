//go:build !darwin && !linux

package snapshot

import (
	"context"
	"errors"
	"maps"
	"runtime"
	"testing"
)

func TestRestoreRefusesOnASystemWithoutIt(t *testing.T) {
	want := "restore is not supported on " + runtime.GOOS
	if runtime.GOOS == "windows" {
		want = "restore is not supported on Windows yet"
	}
	dir := testRepo(t)
	store := newStore(t, dir)
	snap := create(t, store, "before")
	writeFile(t, dir, "tracked.txt", "edited\n")
	tree := get(t, store, snap.ID).Tree
	files := worktreeFiles(t, dir)
	req := RestoreRequest{Snapshot: snap.ID, Backup: snap.ID, Scope: WholeTree(), CurrentTree: tree, ResultTree: tree}

	err := store.Restore(context.Background(), req, nil, func(RestoreResult) { t.Fatal("a refused restore answered") })

	if !errors.Is(err, ErrRestoreUnsupported) || err.Error() != want {
		t.Fatalf("error = %v, want %s", err, want)
	}
	if !maps.Equal(files, worktreeFiles(t, dir)) {
		t.Fatal("a refused restore changed the working tree")
	}

	req.Scope = Scope{}
	if err := store.Restore(context.Background(), req, nil, func(RestoreResult) {}); !errors.Is(err, ErrNoScope) {
		t.Fatalf("an unset scope: error = %v, want ErrNoScope", err)
	}
}

func TestRestoreSupportRefusesOnASystemWithoutIt(t *testing.T) {
	store := newStore(t, testRepo(t))

	if err := CheckRestoreMachine(context.Background()); !errors.Is(err, ErrRestoreUnsupported) {
		t.Fatalf("CheckRestoreMachine = %v, want %v", err, ErrRestoreUnsupported)
	}
	if err := store.CheckRestoreSupport(); !errors.Is(err, ErrRestoreUnsupported) {
		t.Fatalf("CheckRestoreSupport = %v, want %v", err, ErrRestoreUnsupported)
	}
}
