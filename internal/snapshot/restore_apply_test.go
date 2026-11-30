//go:build darwin || linux

package snapshot

import (
	"context"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
)

func replaceVar[T any](t *testing.T, target *T, value T) {
	t.Helper()
	old := *target
	t.Cleanup(func() { *target = old })
	*target = value
}

func recordSeams(t *testing.T) *[]string {
	t.Helper()
	var points []string
	replaceVar(t, &afterRestoreStep, func(point string) { points = append(points, point) })
	return &points
}

func atSeam(t *testing.T, point string, do func()) {
	t.Helper()
	previous := afterRestoreStep
	replaceVar(t, &afterRestoreStep, func(p string) {
		previous(p)
		if p == point {
			do()
		}
	})
}

func restoreRepoIn(t *testing.T, format string) (dir string, store *Store, before Snapshot) {
	t.Helper()
	dir = testRepoIn(t, format)
	writeFile(t, dir, "dir/keep.txt", "keep\n")
	writeFile(t, dir, "dir/change.txt", "original\n")
	writeFile(t, dir, "dir/remove.txt", "remove me\n")
	writeFile(t, dir, "run.sh", "#!/bin/sh\n")
	if err := os.Chmod(filepath.Join(dir, "run.sh"), 0o755); err != nil {
		t.Fatal(err)
	}
	git(t, dir, "add", "-A")
	git(t, dir, "commit", "-m", "tracked files")
	store = newStore(t, dir)
	return dir, store, create(t, store, "before")
}

func dirtyTheTree(t *testing.T, dir string) {
	t.Helper()
	writeFile(t, dir, "tracked.txt", "edited\n")
	writeFile(t, dir, "dir/change.txt", "agent edit\n")
	if err := os.Remove(filepath.Join(dir, "dir/remove.txt")); err != nil {
		t.Fatal(err)
	}
	writeFile(t, dir, "new.txt", "new\n")
	writeFile(t, dir, "dir/sub/new.go", "package sub\n")
}

func requestFor(t *testing.T, store *Store, snapID string, scope Scope) RestoreRequest {
	t.Helper()
	plan, err := store.PlanRestore(context.Background(), snapID, PlanQuery{Scope: scope})
	if err != nil {
		t.Fatalf("plan %s: %v", snapID, err)
	}
	backup, err := store.Create(context.Background(), "restore backup", Origin{Source: "restore-backup"})
	if err != nil {
		t.Fatal(err)
	}
	if tree := get(t, store, backup.ID).Tree; tree != plan.CurrentTree {
		t.Fatalf("the backup holds %s, the plan's current tree is %s", tree, plan.CurrentTree)
	}
	return RestoreRequest{Snapshot: snapID, Backup: backup.ID, Scope: scope, CurrentTree: plan.CurrentTree, ResultTree: plan.ResultTree}
}

func restoreWith(ctx context.Context, store *Store, req RestoreRequest, discarded func(RestoreStage, int)) (RestoreResult, error) {
	var result RestoreResult
	err := store.Restore(ctx, req, discarded, func(r RestoreResult) { result = r })
	return result, err
}

func mustRestore(t *testing.T, store *Store, req RestoreRequest) RestoreResult {
	t.Helper()
	result, err := restoreWith(context.Background(), store, req, nil)
	if err != nil {
		t.Fatalf("restore: %v", err)
	}
	return result
}

func assertLockFree(t *testing.T, store *Store) {
	t.Helper()
	lock, err := store.lockRestore()
	if err != nil {
		t.Fatalf("the restore lock is not free: %v", err)
	}
	if err := lock.release(); err != nil {
		t.Fatal(err)
	}
}

func wantRefusal(t *testing.T, store *Store, req RestoreRequest, want error) {
	t.Helper()
	before := worktreeFiles(t, store.Repo())
	result, err := restoreWith(context.Background(), store, req, nil)
	if !errors.Is(err, want) {
		t.Fatalf("restore = %+v, %v; want %v", result, err, want)
	}
	if after := worktreeFiles(t, store.Repo()); !maps.Equal(before, after) {
		t.Fatal("a refused restore changed the working tree")
	}
}

func TestRestoreAnswersOnceAfterItsCleanupAndNeverOnARefusal(t *testing.T) {
	dir, store, before := restoreRepoIn(t, "sha1")
	dirtyTheTree(t, dir)
	req := requestFor(t, store, before.ID, WholeTree())
	root := scratchRoot(t)
	var answers []RestoreResult
	answer := func(r RestoreResult) {
		assertLockFree(t, store)
		assertEmpty(t, root, "a restore that is answering")
		answers = append(answers, r)
	}

	if err := store.Restore(context.Background(), req, nil, answer); err != nil {
		t.Fatal(err)
	}
	if len(answers) != 1 || answers[0].Outcome != OutcomeApplied {
		t.Fatalf("answers %+v, want one applied", answers)
	}

	answers = nil
	if err := store.Restore(context.Background(), req, nil, answer); err != nil {
		t.Fatal(err)
	}
	if len(answers) != 1 || answers[0].Outcome != OutcomeAlreadyApplied {
		t.Fatalf("answers %+v, want one already_applied", answers)
	}

	answers = nil
	writeFile(t, dir, "tracked.txt", "edited after the plan\n")
	if err := store.Restore(context.Background(), req, nil, answer); !errors.Is(err, ErrStale) {
		t.Fatalf("error = %v, want ErrStale", err)
	}
	if len(answers) != 0 {
		t.Fatalf("a refused restore answered %+v", answers)
	}
}

func TestRestoreRefusesWithoutAnAnswerFunction(t *testing.T) {
	dir, store, before := restoreRepoIn(t, "sha1")
	dirtyTheTree(t, dir)
	req := requestFor(t, store, before.ID, WholeTree())
	files := worktreeFiles(t, dir)

	if err := store.Restore(context.Background(), req, nil, nil); err == nil {
		t.Fatal("a restore with no answer function ran")
	}
	if !maps.Equal(files, worktreeFiles(t, dir)) {
		t.Fatal("a refused restore changed the working tree")
	}
	assertLockFree(t, store)
}

func TestRestoreAppliesAWholeTreeRestore(t *testing.T) {
	for _, format := range objectFormats {
		t.Run(format, func(t *testing.T) {
			dir, store, before := restoreRepoIn(t, format)
			clean := worktreeFiles(t, dir)
			dirtyTheTree(t, dir)
			req := requestFor(t, store, before.ID, WholeTree())
			root := scratchRoot(t)

			result := mustRestore(t, store, req)

			if result.Outcome != OutcomeApplied || result.AfterTree != req.ResultTree || result.Error != "" {
				t.Fatalf("outcome %s, after %s, error %q; want applied at %s", result.Outcome, result.AfterTree, result.Error, req.ResultTree)
			}
			if !maps.Equal(clean, worktreeFiles(t, dir)) {
				t.Fatal("the working tree is not the snapshot's")
			}
			want := RestoreTotals{Planned: 5, AtTarget: 5}
			if result.Totals != want {
				t.Fatalf("totals %+v, want %+v", result.Totals, want)
			}
			wantPaths := []string{"dir/change.txt", "dir/remove.txt", "dir/sub/new.go", "new.txt", "tracked.txt"}
			if !slices.Equal(result.AtTarget, wantPaths) || len(result.AtCurrent)+len(result.AtNeither)+len(result.Unplanned) != 0 {
				t.Fatalf("lists %v %v %v %v", result.AtTarget, result.AtCurrent, result.AtNeither, result.Unplanned)
			}
			if result.Snapshot.ID != before.ID || result.Backup.ID != req.Backup || result.CurrentTree != req.CurrentTree || result.ResultTree != req.ResultTree || result.Paths != nil {
				t.Fatalf("result names %+v", result)
			}
			assertEmpty(t, root, "a restore")
			assertLockFree(t, store)
			if got := get(t, store, create(t, store, "after").ID).Tree; got != req.ResultTree {
				t.Fatalf("a create after the restore records %s, want %s", got, req.ResultTree)
			}
		})
	}
}

func TestRestoreAppliesAPathScopedRestore(t *testing.T) {
	dir, store, before := restoreRepoIn(t, "sha1")
	dirtyTheTree(t, dir)
	req := requestFor(t, store, before.ID, scopeOf(t, "dir"))

	result := mustRestore(t, store, req)

	if result.Outcome != OutcomeApplied || !reflect.DeepEqual(result.Paths, []string{"dir"}) {
		t.Fatalf("outcome %s, paths %v", result.Outcome, result.Paths)
	}
	if want := []string{"dir/change.txt", "dir/remove.txt", "dir/sub/new.go"}; !slices.Equal(result.AtTarget, want) {
		t.Fatalf("at target %v, want %v", result.AtTarget, want)
	}
	files := worktreeFiles(t, dir)
	if _, kept := files["new.txt"]; !kept || files["tracked.txt"] == worktreeFilesOfHEAD(t, dir)["tracked.txt"] {
		t.Fatal("a scoped restore must leave paths outside its scope as they were")
	}
	if got := get(t, store, create(t, store, "after").ID).Tree; got != req.ResultTree {
		t.Fatalf("a create after the restore records %s, want %s", got, req.ResultTree)
	}
}

func worktreeFilesOfHEAD(t *testing.T, dir string) map[string]string {
	t.Helper()
	other := t.TempDir()
	git(t, dir, "--work-tree="+other, "checkout", "HEAD", "--", ".")
	return worktreeFiles(t, other)
}

func TestRestoreOfADoneRestoreIsAlreadyApplied(t *testing.T) {
	dir, store, before := restoreRepoIn(t, "sha1")
	dirtyTheTree(t, dir)
	req := requestFor(t, store, before.ID, WholeTree())
	mustRestore(t, store, req)
	done := worktreeFiles(t, dir)

	points := recordSeams(t)
	result := mustRestore(t, store, req)

	if result.Outcome != OutcomeAlreadyApplied || result.AfterTree != req.ResultTree {
		t.Fatalf("outcome %s, after %s", result.Outcome, result.AfterTree)
	}
	if result.Totals != (RestoreTotals{}) || len(result.AtTarget) != 0 {
		t.Fatalf("an already applied restore plans nothing: %+v %v", result.Totals, result.AtTarget)
	}
	if want := []string{"1", "2", "3", "4", "5", "6"}; !slices.Equal(*points, want) {
		t.Fatalf("seams %v, want %v", *points, want)
	}
	if !maps.Equal(done, worktreeFiles(t, dir)) {
		t.Fatal("an already applied restore wrote the working tree")
	}

	writeFile(t, dir, "after.txt", "made after the restore\n")
	wantRefusal(t, store, req, ErrStale)
}

func TestRestoreRunsItsStepsInOrder(t *testing.T) {
	dir, store, before := restoreRepoIn(t, "sha1")
	dirtyTheTree(t, dir)
	req := requestFor(t, store, before.ID, scopeOf(t, "dir"))
	points := recordSeams(t)

	mustRestore(t, store, req)

	want := []string{"1", "2", "3", "4", "5", "6", "7", "8.plan", "8", "9", "10.indextime", "10.signals", "10", "11"}
	if !slices.Equal(*points, want) {
		t.Fatalf("seams %v, want %v", *points, want)
	}
}

func TestRestoreRefusesAnUnsetScopeBeforeAnyGitWork(t *testing.T) {
	dir, store, before := restoreRepoIn(t, "sha1")
	dirtyTheTree(t, dir)
	req := requestFor(t, store, before.ID, WholeTree())
	req.Scope = Scope{}
	log := recordGit(t)

	wantRefusal(t, store, req, ErrNoScope)

	if runs := recordedRuns(t, log); len(runs) != 0 {
		t.Fatalf("an unset scope ran Git: %v", runs)
	}
}

func TestRestoreRefusesAMalformedRequestBeforeAnyGitWork(t *testing.T) {
	dir, store, before := restoreRepoIn(t, "sha1")
	dirtyTheTree(t, dir)
	good := requestFor(t, store, before.ID, WholeTree())
	log := recordGit(t)
	for name, edit := range map[string]func(*RestoreRequest){
		"snapshot":     func(r *RestoreRequest) { r.Snapshot = "latest" },
		"backup":       func(r *RestoreRequest) { r.Backup = "" },
		"current tree": func(r *RestoreRequest) { r.CurrentTree = "HEAD" },
		"result tree":  func(r *RestoreRequest) { r.ResultTree = strings.ToUpper(r.ResultTree) },
	} {
		req := good
		edit(&req)
		if _, err := restoreWith(context.Background(), store, req, nil); err == nil {
			t.Errorf("%s: a malformed request was accepted", name)
		}
	}
	if runs := recordedRuns(t, log); len(runs) != 0 {
		t.Fatalf("a malformed request ran Git: %v", runs)
	}
}
