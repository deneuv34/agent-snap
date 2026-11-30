//go:build darwin || linux

package snapshot

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"testing"
	"time"
)

// Excludes the Git directory of a main worktree. A linked worktree's .git file
// is included.
func rsTree(t *testing.T, dir string) map[string]string {
	t.Helper()
	files := map[string]string{}
	err := filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(dir, path)
		if err != nil {
			return err
		}
		if rel == ".git" && d.IsDir() {
			return filepath.SkipDir
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		switch {
		case d.IsDir():
			files[rel] = "directory"
		case d.Type()&fs.ModeSymlink != 0:
			target, err := os.Readlink(path)
			if err != nil {
				return err
			}
			files[rel] = "link to " + target
		default:
			content, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			files[rel] = fmt.Sprintf("%v %x @%d", info.Mode(), sha256.Sum256(content), info.ModTime().UnixNano())
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return files
}

func rsWithoutTimes(files map[string]string) map[string]string {
	out := make(map[string]string, len(files))
	for path, state := range files {
		out[path], _, _ = strings.Cut(state, " @")
	}
	return out
}

// Excludes the restore lock and object modification times.
func rsGitFiles(t *testing.T, dir string) map[string]string {
	t.Helper()
	root := commonGitDir(t, dir)
	files := map[string]string{}
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		switch {
		case d.Name() == restoreLockName:
			return nil
		case d.IsDir():
			files[rel] = "directory"
		case d.Type()&fs.ModeSymlink != 0:
			target, err := os.Readlink(path)
			if err != nil {
				return err
			}
			files[rel] = "link to " + target
		default:
			content, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			files[rel] = fmt.Sprintf("%d bytes %x", len(content), sha256.Sum256(content))
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return files
}

// A restore may change these only inside its plan.
type rsPrint struct {
	tree           map[string]string
	gitFiles       map[string]string
	head, refs     string
	config         string
	otherWorktrees map[string]map[string]string
}

func rsFingerprint(t *testing.T, dir string) rsPrint {
	t.Helper()
	p := rsPrint{
		tree:           rsTree(t, dir),
		gitFiles:       rsGitFiles(t, dir),
		head:           git(t, dir, "rev-parse", "HEAD") + " " + git(t, dir, "rev-parse", "--symbolic-full-name", "HEAD"),
		refs:           git(t, dir, "for-each-ref", "--format=%(refname) %(objectname) %(symref)"),
		config:         git(t, dir, "config", "--list", "--show-origin", "-z"),
		otherWorktrees: map[string]map[string]string{},
	}
	here, err := os.Stat(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range strings.Split(git(t, dir, "worktree", "list", "--porcelain"), "\n") {
		path, ok := strings.CutPrefix(line, "worktree ")
		if !ok {
			continue
		}
		other, err := os.Stat(path)
		if err != nil || os.SameFile(here, other) {
			continue
		}
		p.otherWorktrees[path] = rsTree(t, path)
		for name, state := range rsGitFilesOfLinked(t, path) {
			p.otherWorktrees[path][".git-dir/"+name] = state
		}
	}
	return p
}

func rsGitFilesOfLinked(t *testing.T, path string) map[string]string {
	t.Helper()
	own := git(t, path, "rev-parse", "--absolute-git-dir")
	files := map[string]string{}
	err := filepath.WalkDir(own, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || d.Name() == restoreLockName {
			return nil
		}
		rel, err := filepath.Rel(own, p)
		if err != nil {
			return err
		}
		content, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		files[rel] = fmt.Sprintf("%d bytes %x", len(content), sha256.Sum256(content))
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return files
}

func rsChanges(before, after map[string]string) map[string]string {
	changes := map[string]string{}
	for path, was := range before {
		if now, ok := after[path]; !ok {
			changes[path] = "removed"
		} else if now != was {
			changes[path] = "changed"
		}
	}
	for path := range after {
		if _, ok := before[path]; !ok {
			changes[path] = "added"
		}
	}
	return changes
}

func rsDiff(before, after rsPrint, planned map[string]bool) []string {
	var diffs []string
	for path, kind := range rsChanges(before.tree, after.tree) {
		if !planned[path] {
			diffs = append(diffs, kind+" worktree path "+path)
		}
	}
	for path, kind := range rsChanges(before.gitFiles, after.gitFiles) {
		diffs = append(diffs, kind+" Git directory path "+path)
	}
	for name, pair := range map[string][2]string{"HEAD": {before.head, after.head}, "refs": {before.refs, after.refs}, "configuration": {before.config, after.config}} {
		if pair[0] != pair[1] {
			diffs = append(diffs, "changed "+name)
		}
	}
	for path, was := range before.otherWorktrees {
		now, ok := after.otherWorktrees[path]
		if !ok {
			diffs = append(diffs, "removed worktree "+path)
		}
		for name, kind := range rsChanges(was, now) {
			diffs = append(diffs, kind+" path "+name+" of worktree "+path)
		}
	}
	for path := range after.otherWorktrees {
		if _, ok := before.otherWorktrees[path]; !ok {
			diffs = append(diffs, "added worktree "+path)
		}
	}
	sort.Strings(diffs)
	return diffs
}

// Includes the directories above each planned path, which Git creates or
// removes with it.
func rsPlannedPaths(t *testing.T, store *Store, snapID string, scope Scope) map[string]bool {
	t.Helper()
	plan, err := store.PlanRestore(context.Background(), snapID, PlanQuery{Scope: scope})
	if err != nil {
		t.Fatal(err)
	}
	if plan.NextOffset != 0 {
		t.Fatalf("the plan has more than one page: %d entries", plan.Totals.Entries)
	}
	planned := map[string]bool{}
	for _, e := range plan.Entries {
		for path := e.Path; path != "." && path != ""; path = filepath.Dir(path) {
			planned[path] = true
		}
	}
	return planned
}

func rsAssertNoDiffs(t *testing.T, what string, diffs []string) {
	t.Helper()
	if len(diffs) > 0 {
		t.Fatalf("%s changed what it must leave alone:\n%s", what, strings.Join(diffs, "\n"))
	}
}

func rsAssertLockFileEmpty(t *testing.T, dir string) {
	t.Helper()
	got, err := os.ReadFile(gitPath(t, dir, restoreLockName))
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		t.Fatal(err)
	}
	if len(got) != 0 {
		t.Fatalf("a free restore lock holds %q", got)
	}
}

func rsInstallHooks(t *testing.T, dir string) (marker string) {
	t.Helper()
	marker = filepath.Join(t.TempDir(), "hook-ran")
	hooks := gitPath(t, dir, "hooks")
	if err := os.MkdirAll(hooks, 0o755); err != nil {
		t.Fatal(err)
	}
	script := fmt.Sprintf("#!/bin/sh\necho \"$0\" >> %q\n", marker)
	for _, name := range []string{"post-index-change", "post-checkout", "post-merge", "post-commit", "pre-commit", "reference-transaction", "post-rewrite"} {
		if err := os.WriteFile(filepath.Join(hooks, name), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	git(t, dir, "config", "hook.rsrecord.command", fmt.Sprintf("echo config >> %q", marker))
	git(t, dir, "config", "hook.rsrecord.event", "post-index-change")
	return marker
}

func rsAssertNoHookRan(t *testing.T, marker string) {
	t.Helper()
	if got, err := os.ReadFile(marker); err == nil {
		t.Fatalf("a hook ran during the restore:\n%s", got)
	}
}

func rsFailingGit(t *testing.T) (flag string) {
	t.Helper()
	realGit, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	flag = filepath.Join(t.TempDir(), "fail")
	script := fmt.Sprintf("#!/bin/sh\nif [ -e %q ]; then echo 'injected Git failure' >&2; exit 97; fi\nexec %q \"$@\"\n", flag, realGit)
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "git"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	return flag
}

func rsTouch(t *testing.T, path string) {
	t.Helper()
	if err := os.WriteFile(path, nil, 0o644); err != nil {
		t.Fatal(err)
	}
}

type rsRepo struct {
	dir, linked  string
	store        *Store
	linkedStore  *Store
	before       Snapshot
	linkedBefore Snapshot
	clean        map[string]string
}

// A chmod or a rename changes a file's change time and not its modification
// time, and a restore refuses such a planned file when it starts in that same
// second (FR-16 step 8). The fixture must not depend on that second.
func rsWaitPast(t *testing.T, at time.Time) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); time.Now().Unix() <= at.Unix(); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the clock did not reach the next second")
		}
	}
}

func rsDirtyRepo(t *testing.T, format string) rsRepo {
	t.Helper()
	dir, store, _ := restoreRepoIn(t, format)
	git(t, dir, "config", "filter.rsid.clean", "cat")
	git(t, dir, "config", "filter.rsid.smudge", "cat")
	writeFile(t, dir, ".gitignore", "*.log\nbuild/\n")
	writeFile(t, dir, ".gitattributes", "*.filt filter=rsid\n")
	writeFile(t, dir, "f.filt", "filtered\n")
	writeFile(t, dir, "old-name.txt", "old name\n")
	writeFile(t, dir, "docs/skip.txt", "skip worktree\n")
	writeFile(t, dir, "assume.txt", "assume unchanged\n")
	if err := os.Symlink("tracked.txt", filepath.Join(dir, "ln")); err != nil {
		t.Skipf("symbolic links unavailable: %v", err)
	}
	git(t, dir, "add", "-A")
	git(t, dir, "commit", "-m", "states")
	writeFile(t, dir, "notes.txt", "notes\n")
	r := rsRepo{dir: dir, store: store, before: create(t, store, "clean"), clean: rsTree(t, dir)}

	r.linked = filepath.Join(t.TempDir(), "linked")
	git(t, dir, "worktree", "add", "-b", "rs-linked", r.linked)
	r.linkedStore = newStore(t, r.linked)
	r.linkedBefore = create(t, r.linkedStore, "linked clean")
	writeFile(t, r.linked, "tracked.txt", "edited in the linked worktree\n")
	git(t, r.linked, "add", "tracked.txt")
	writeFile(t, r.linked, "linked-only.txt", "linked\n")

	dirtyTheTree(t, dir)
	git(t, dir, "add", "dir/change.txt")
	if err := os.Chmod(filepath.Join(dir, "run.sh"), 0o644); err != nil {
		t.Fatal(err)
	}
	git(t, dir, "mv", "old-name.txt", "renamed.txt")
	metadataOnly := time.Now()
	writeFile(t, dir, "f.filt", "edited filtered\n")
	if err := os.Remove(filepath.Join(dir, "notes.txt")); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(dir, "ln")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("dir/keep.txt", filepath.Join(dir, "ln")); err != nil {
		t.Fatal(err)
	}
	writeFile(t, dir, "app.log", "ignored\n")
	writeFile(t, dir, "build/out.bin", "ignored\n")
	writeFile(t, dir, "dir/sub/ignored.log", "ignored\n")
	git(t, dir, "update-index", "--assume-unchanged", "assume.txt")
	git(t, dir, "update-index", "--skip-worktree", "docs/skip.txt")
	rsWaitPast(t, metadataOnly)
	return r
}

var rsDirtyPlan = map[string]Action{
	"tracked.txt": ActionModify, "dir/change.txt": ActionModify, "dir/remove.txt": ActionCreate,
	"run.sh": ActionModify, "renamed.txt": ActionDelete, "old-name.txt": ActionCreate,
	"new.txt": ActionDelete, "dir/sub/new.go": ActionDelete, "notes.txt": ActionCreate,
	"f.filt": ActionModify, "ln": ActionModify,
}

func rsAssertDirtyPlan(t *testing.T, store *Store, snapID string) {
	t.Helper()
	plan, err := store.PlanRestore(context.Background(), snapID, PlanQuery{Scope: WholeTree()})
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]Action{}
	for _, e := range plan.Entries {
		got[e.Path] = e.Action
	}
	if fmt.Sprint(got) != fmt.Sprint(rsDirtyPlan) || !plan.Applicable {
		t.Fatalf("the dirty tree plans %v, applicable %v; want %v", got, plan.Applicable, rsDirtyPlan)
	}
	for path, want := range map[string]struct{ staged, unstaged, untracked bool }{
		"dir/change.txt": {staged: true}, "tracked.txt": {unstaged: true}, "new.txt": {untracked: true}, "renamed.txt": {staged: true},
	} {
		e := entryAt(t, plan, path)
		if e.Staged != want.staged || e.Unstaged != want.unstaged || e.Untracked != want.untracked {
			t.Fatalf("%s flags: staged %v, unstaged %v, untracked %v; want %+v", path, e.Staged, e.Unstaged, e.Untracked, want)
		}
	}
}

type rsStateCase struct {
	name string
	// scope and prepare run after the plan.
	scope   func(t *testing.T) Scope
	prepare func(t *testing.T, r rsRepo, req RestoreRequest)
	wantErr error
	outcome RestoreOutcome
	planned bool
}

func rsWholeScope(*testing.T) Scope { return WholeTree() }

func rsStateCases() []rsStateCase {
	return []rsStateCase{
		{name: "a whole-tree restore", scope: rsWholeScope, outcome: OutcomeApplied, planned: true},
		{name: "a path-scoped restore", scope: func(t *testing.T) Scope { return scopeOf(t, "dir") }, outcome: OutcomeApplied, planned: true},
		{name: "an already-applied restore", scope: rsWholeScope, outcome: OutcomeAlreadyApplied,
			prepare: func(t *testing.T, r rsRepo, req RestoreRequest) { mustRestore(t, r.store, req) }},
		{name: "a stale refusal", scope: rsWholeScope, wantErr: ErrStale,
			prepare: func(t *testing.T, r rsRepo, _ RestoreRequest) {
				writeFile(t, r.dir, "tracked.txt", "an edit after the plan\n")
			}},
		{name: "a blocked refusal over an ignored file", scope: rsWholeScope, wantErr: ErrNotApplicable,
			prepare: func(t *testing.T, r rsRepo, _ RestoreRequest) {
				writeFile(t, r.dir, ".git/info/exclude", "notes.txt\n")
				writeFile(t, r.dir, "notes.txt", "ignored and precious\n")
			}},
		{name: "a blocked refusal over a skip-worktree path", scope: rsWholeScope, wantErr: ErrNotApplicable,
			prepare: func(t *testing.T, r rsRepo, _ RestoreRequest) {
				git(t, r.dir, "update-index", "--skip-worktree", "tracked.txt")
			}},
		{name: "a blocked refusal over an assume-unchanged path", scope: rsWholeScope, wantErr: ErrNotApplicable,
			prepare: func(t *testing.T, r rsRepo, _ RestoreRequest) {
				git(t, r.dir, "update-index", "--assume-unchanged", "dir/change.txt")
			}},
	}
}

func TestRestoreLeavesEverythingOutsideThePlanByteIdentical(t *testing.T) {
	for _, format := range objectFormats {
		t.Run(format, func(t *testing.T) {
			for _, c := range rsStateCases() {
				t.Run(c.name, func(t *testing.T) {
					r := rsDirtyRepo(t, format)
					rsAssertDirtyPlan(t, r.store, r.before.ID)
					scope := c.scope(t)
					req := requestFor(t, r.store, r.before.ID, scope)
					planned := rsPlannedPaths(t, r.store, r.before.ID, scope)
					if c.prepare != nil {
						c.prepare(t, r, req)
					}
					if !c.planned {
						planned = nil
					}
					marker := rsInstallHooks(t, r.dir)
					root := scratchRoot(t)
					before := rsFingerprint(t, r.dir)

					result, err := restoreWith(context.Background(), r.store, req, nil)

					rsAssertNoHookRan(t, marker)
					if c.wantErr != nil {
						if !errors.Is(err, c.wantErr) {
							t.Fatalf("restore = %+v, %v; want %v", result, err, c.wantErr)
						}
					} else if err != nil || result.Outcome != c.outcome {
						t.Fatalf("restore = %+v, %v; want outcome %s", result, err, c.outcome)
					}
					rsAssertNoDiffs(t, c.name, rsDiff(before, rsFingerprint(t, r.dir), planned))
					assertEmpty(t, root, c.name)
					assertLockFree(t, r.store)
					rsAssertLockFileEmpty(t, r.dir)
					if c.outcome == OutcomeApplied {
						rsAssertApplied(t, r, req, scope, result)
					}
				})
			}
		})
	}
}

func rsAssertApplied(t *testing.T, r rsRepo, req RestoreRequest, scope Scope, result RestoreResult) {
	t.Helper()
	if result.AfterTree != req.ResultTree || result.Error != "" || result.Totals.AtTarget != result.Totals.Planned || len(result.AtNeither)+len(result.Unplanned) != 0 {
		t.Fatalf("applied result %+v", result)
	}
	if got := get(t, r.store, create(t, r.store, "after").ID).Tree; got != req.ResultTree {
		t.Fatalf("a create after the restore records %s, want %s", got, req.ResultTree)
	}
	now := rsWithoutTimes(rsTree(t, r.dir))
	for path, want := range rsWithoutTimes(r.clean) {
		inScope := scope.whole() || path == "dir" || strings.HasPrefix(path, "dir/")
		if _, planned := rsDirtyPlan[path]; planned && inScope && now[path] != want {
			t.Errorf("%s is %q, the snapshot holds %q", path, now[path], want)
		}
	}
	for _, ignored := range []string{"app.log", "build/out.bin", "dir/sub/ignored.log"} {
		if _, kept := now[ignored]; !kept {
			t.Errorf("the restore removed the ignored file %s", ignored)
		}
	}
}

func TestRestoreFingerprintSeesEachKindOfChange(t *testing.T) {
	changes := []struct {
		name   string
		change func(t *testing.T, r rsRepo)
	}{
		{"an edit of a file outside the plan", func(t *testing.T, r rsRepo) { writeFile(t, r.dir, "app.log", "changed\n") }},
		{"a mode change", func(t *testing.T, r rsRepo) {
			if err := os.Chmod(filepath.Join(r.dir, "app.log"), 0o600); err != nil {
				t.Fatal(err)
			}
		}},
		{"a modification time", func(t *testing.T, r rsRepo) {
			if err := os.Chtimes(filepath.Join(r.dir, "app.log"), time.Unix(1_000_000_000, 0), time.Unix(1_000_000_000, 0)); err != nil {
				t.Fatal(err)
			}
		}},
		{"a new file", func(t *testing.T, r rsRepo) { writeFile(t, r.dir, "stray.txt", "stray\n") }},
		{"an index entry", func(t *testing.T, r rsRepo) { git(t, r.dir, "add", "tracked.txt") }},
		{"a ref", func(t *testing.T, r rsRepo) { git(t, r.dir, "update-ref", "refs/heads/rs-extra", "HEAD") }},
		{"HEAD", func(t *testing.T, r rsRepo) { git(t, r.dir, "checkout", "-q", "--detach") }},
		{"the configuration", func(t *testing.T, r rsRepo) { git(t, r.dir, "config", "rs.key", "value") }},
		{"a file of another worktree", func(t *testing.T, r rsRepo) { writeFile(t, r.linked, "linked-only.txt", "changed\n") }},
		{"the index of another worktree", func(t *testing.T, r rsRepo) { git(t, r.linked, "add", "linked-only.txt") }},
	}
	for _, c := range changes {
		t.Run(c.name, func(t *testing.T) {
			r := rsDirtyRepo(t, "sha1")
			before := rsFingerprint(t, r.dir)
			c.change(t, r)
			if diffs := rsDiff(before, rsFingerprint(t, r.dir), nil); len(diffs) == 0 {
				t.Fatalf("the fingerprint did not see %s", c.name)
			}
		})
	}
}

func rsNestedRepo(t *testing.T, dir, name, format string) string {
	t.Helper()
	inner := filepath.Join(dir, name)
	if err := os.MkdirAll(inner, 0o755); err != nil {
		t.Fatal(err)
	}
	git(t, inner, "init", "-q", "-b", "main", "--object-format="+format)
	writeFile(t, inner, "inner.txt", "inner\n")
	git(t, inner, "add", "inner.txt")
	git(t, inner, "commit", "-q", "-m", "inner")
	return git(t, inner, "rev-parse", "HEAD")
}

func TestRestoreBlocksANestedRepositoryAndLeavesItAlone(t *testing.T) {
	for _, format := range objectFormats {
		t.Run(format, func(t *testing.T) {
			dir := testRepoIn(t, format)
			store := newStore(t, dir)
			empty := create(t, store, "before the nested repository")
			nested := rsNestedRepo(t, dir, "nested", format)
			writeFile(t, dir, "nested/inner.txt", "uncommitted inside the nested repository\n")
			writeFile(t, dir, "nested/untracked.txt", "untracked inside the nested repository\n")
			writeFile(t, dir, "tracked.txt", "edited\n")
			gitlink := snapshotOfTree(t, dir, store, treeOf(t, dir,
				fileEntry(t, dir, modeFile, "tracked.txt", "initial\n"),
				modeGitlink+" commit "+nested+"\tsub",
			))

			cases := []struct {
				name    string
				snap    string
				scope   Scope
				wantErr error
				planned []string
			}{
				{"the whole tree toward a snapshot without it", empty.ID, WholeTree(), ErrNotApplicable, nil},
				{"a scope that names it", empty.ID, scopeOf(t, "nested"), ErrNotApplicable, nil},
				{"a snapshot that holds a gitlink", gitlink, WholeTree(), ErrNotApplicable, nil},
				{"a scope that leaves it out", empty.ID, scopeOf(t, "tracked.txt"), nil, []string{"tracked.txt"}},
			}
			for _, c := range cases {
				t.Run(c.name, func(t *testing.T) {
					req := requestFor(t, store, c.snap, c.scope)
					root := scratchRoot(t)
					before := rsFingerprint(t, dir)

					result, err := restoreWith(context.Background(), store, req, nil)

					planned := map[string]bool{}
					for _, path := range c.planned {
						planned[path] = true
					}
					rsAssertNoDiffs(t, c.name, rsDiff(before, rsFingerprint(t, dir), planned))
					if c.wantErr != nil && !errors.Is(err, c.wantErr) {
						t.Fatalf("restore = %+v, %v; want %v", result, err, c.wantErr)
					}
					if c.wantErr == nil && (err != nil || result.Outcome != OutcomeApplied) {
						t.Fatalf("restore = %+v, %v; want applied", result, err)
					}
					assertEmpty(t, root, c.name)
					assertLockFree(t, store)
				})
				writeFile(t, dir, "tracked.txt", "edited\n")
			}
			if got := git(t, dir, "ls-files", "--stage", "nested"); got != "" {
				t.Fatalf("the nested repository reached the real index: %s", got)
			}
		})
	}
}

func TestRestoreBlocksAGitlinkEntryByItsBlocker(t *testing.T) {
	dir := testRepo(t)
	store := newStore(t, dir)
	empty := create(t, store, "before the nested repository")
	rsNestedRepo(t, dir, "nested", "sha1")
	plan, err := store.PlanRestore(context.Background(), empty.ID, PlanQuery{Scope: WholeTree()})
	if err != nil {
		t.Fatal(err)
	}
	if e := entryAt(t, plan, "nested"); e.Blocker != BlockSubmodule || plan.Applicable {
		t.Fatalf("nested entry %+v, applicable %v; want blocker %s", e, plan.Applicable, BlockSubmodule)
	}
}

func rsAddLinked(t *testing.T, r rsRepo, name string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	git(t, r.dir, "worktree", "add", "-b", name, path)
	writeFile(t, path, "tracked.txt", "edited in "+name+"\n")
	git(t, path, "add", "tracked.txt")
	writeFile(t, path, name+"-untracked.txt", name+"\n")
	return path
}

func TestRestoreInOneWorktreeLeavesEveryOtherWorktreeByteIdentical(t *testing.T) {
	for _, format := range objectFormats {
		t.Run(format, func(t *testing.T) {
			for _, where := range []string{"the main worktree", "a linked worktree"} {
				t.Run(where, func(t *testing.T) {
					r := rsDirtyRepo(t, format)
					rsAddLinked(t, r, "rs-second")
					store, dir, snap := r.store, r.dir, r.before.ID
					if where == "a linked worktree" {
						store, dir, snap = r.linkedStore, r.linked, r.linkedBefore.ID
					}
					req := requestFor(t, store, snap, WholeTree())
					planned := rsPlannedPaths(t, store, snap, WholeTree())
					marker := rsInstallHooks(t, r.dir)
					before := rsFingerprint(t, dir)
					if len(before.otherWorktrees) != 2 {
						t.Fatalf("%d other worktrees, want 2", len(before.otherWorktrees))
					}

					result := mustRestore(t, store, req)

					if result.Outcome != OutcomeApplied || result.Totals.Planned == 0 {
						t.Fatalf("outcome %s, planned %d", result.Outcome, result.Totals.Planned)
					}
					rsAssertNoHookRan(t, marker)
					rsAssertNoDiffs(t, "a restore in "+where, rsDiff(before, rsFingerprint(t, dir), planned))
					rsAssertLockFileEmpty(t, dir)
				})
			}
		})
	}
}

func TestRestoreLocksOfTwoWorktreesDoNotBlockEachOther(t *testing.T) {
	setup := func(t *testing.T) (r rsRepo, mainReq, linkedReq RestoreRequest) {
		r = rsDirtyRepo(t, "sha1")
		return r, requestFor(t, r.store, r.before.ID, WholeTree()), requestFor(t, r.linkedStore, r.linkedBefore.ID, WholeTree())
	}
	lockLine := func(t *testing.T, dir string) string {
		t.Helper()
		got, err := os.ReadFile(gitPath(t, dir, restoreLockName))
		if err != nil {
			t.Fatal(err)
		}
		return string(got)
	}
	t.Run("the lock files are two files", func(t *testing.T) {
		r, _, _ := setup(t)
		if r.store.restoreLockPath() == r.linkedStore.restoreLockPath() {
			t.Fatalf("both worktrees lock %s", r.store.restoreLockPath())
		}
	})
	t.Run("each lock file is the path that Git names", func(t *testing.T) {
		r, _, _ := setup(t)
		for _, w := range []struct {
			dir   string
			store *Store
		}{{r.dir, r.store}, {r.linked, r.linkedStore}} {
			if got, want := w.store.restoreLockPath(), gitPath(t, w.dir, restoreLockName); got != want {
				t.Errorf("the core locks %s, git rev-parse --git-path names %s", got, want)
			}
		}
	})
	t.Run("a held lock of the main worktree", func(t *testing.T) {
		r, mainReq, linkedReq := setup(t)
		holder := holdLockInAnotherProcess(t, r.dir)
		want := fmt.Sprintf("core %d\n", holder.Process.Pid)

		if result := mustRestore(t, r.linkedStore, linkedReq); result.Outcome != OutcomeApplied {
			t.Fatalf("the linked restore ended in %s: %s", result.Outcome, result.Error)
		}
		wantRefusal(t, r.store, mainReq, ErrRestoreBusy)
		if got := lockLine(t, r.dir); got != want {
			t.Fatalf("the holder's line is %q, want %q", got, want)
		}
	})
	t.Run("a held lock of the linked worktree", func(t *testing.T) {
		r, mainReq, linkedReq := setup(t)
		holder := holdLockInAnotherProcess(t, r.linked)
		want := fmt.Sprintf("core %d\n", holder.Process.Pid)

		if result := mustRestore(t, r.store, mainReq); result.Outcome != OutcomeApplied {
			t.Fatalf("the main restore ended in %s: %s", result.Outcome, result.Error)
		}
		if _, err := restoreWith(context.Background(), r.linkedStore, linkedReq, nil); !errors.Is(err, ErrRestoreBusy) {
			t.Fatalf("the linked restore: %v, want %v", err, ErrRestoreBusy)
		}
		if got := lockLine(t, r.linked); got != want {
			t.Fatalf("the holder's line is %q, want %q", got, want)
		}
	})
	t.Run("a whole restore of the linked worktree inside the main one", func(t *testing.T) {
		r, mainReq, linkedReq := setup(t)
		root := scratchRoot(t)
		ran := false
		var inner RestoreResult
		var innerErr error
		atSeam(t, "5", func() {
			if ran {
				return
			}
			ran = true
			if lock, err := r.store.lockRestore(); err == nil {
				_ = lock.release()
				t.Error("the main restore does not hold its lock at step 5")
			} else if !errors.Is(err, ErrRestoreBusy) {
				t.Errorf("take the main lock: %v", err)
			}
			inner, innerErr = restoreWith(context.Background(), r.linkedStore, linkedReq, nil)
		})

		outer := mustRestore(t, r.store, mainReq)

		if innerErr != nil || inner.Outcome != OutcomeApplied {
			t.Fatalf("the linked restore inside it: %+v, %v", inner, innerErr)
		}
		if outer.Outcome != OutcomeApplied {
			t.Fatalf("the main restore ended in %s: %s", outer.Outcome, outer.Error)
		}
		assertEmpty(t, root, "two restores")
		assertLockFree(t, r.store)
		assertLockFree(t, r.linkedStore)
	})
}

func TestRestoreRefusesTheSnapshotOfARemovedWorktreeOfTheSameName(t *testing.T) {
	eachConfig(t, false, func(t *testing.T, dir string) {
		store, reused, gone := reusedName(t, dir)
		goneTree := get(t, olderBinary(store), gone.ID).Tree
		writeFile(t, reused, "own.txt", "own\n")
		own := create(t, store, "own work")
		writeFile(t, reused, "own.txt", "edited after the snapshot\n")
		writeFile(t, reused, "new.txt", "new\n")

		cases := []struct {
			name string
			req  func(t *testing.T) RestoreRequest
		}{
			{"as the snapshot", func(t *testing.T) RestoreRequest {
				backup := create(t, store, "backup")
				return RestoreRequest{Snapshot: gone.ID, Backup: backup.ID, Scope: WholeTree(), CurrentTree: get(t, store, backup.ID).Tree, ResultTree: goneTree}
			}},
			{"as the backup", func(t *testing.T) RestoreRequest {
				req := requestFor(t, store, own.ID, WholeTree())
				req.Backup = gone.ID
				return req
			}},
		}
		for _, c := range cases {
			t.Run(c.name, func(t *testing.T) {
				req := c.req(t)
				points := recordSeams(t)
				root := scratchRoot(t)
				before := rsFingerprint(t, reused)

				result, err := restoreWith(context.Background(), store, req, nil)

				if !errors.Is(err, ErrNotFound) {
					t.Fatalf("restore = %+v, %v; want %v", result, err, ErrNotFound)
				}
				if want := []string{"1"}; !slices.Equal(*points, want) {
					t.Fatalf("seams %v, want %v: step 2 must refuse", *points, want)
				}
				rsAssertNoDiffs(t, "the refusal", rsDiff(before, rsFingerprint(t, reused), nil))
				assertEmpty(t, root, "the refusal")
				assertLockFree(t, store)
			})
		}
	})
}

func TestRestoreCaseOnlyRenameIsADeletionAndACreation(t *testing.T) {
	cases := []struct{ name, snapshot, onDisk string }{
		{"a file", "Readme", "README"},
		{"a file in a directory", "d/a", "d/A"},
	}
	for _, c := range cases {
		for _, ignoreCase := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s core.ignorecase=%v", c.name, ignoreCase), func(t *testing.T) {
				dir := testRepo(t)
				if !foldsCase(t, dir) {
					t.Skip("the volume that holds the test repository does not fold case")
				}
				git(t, dir, "config", "core.ignorecase", fmt.Sprint(ignoreCase))
				store := newStore(t, dir)
				writeFile(t, dir, c.snapshot, "snapshot\n")
				snap := create(t, store, "snapshot")
				renameCase(t, dir, c.snapshot, c.onDisk)
				rsWaitPast(t, time.Now())
				plan, err := store.PlanRestore(context.Background(), snap.ID, PlanQuery{Scope: WholeTree()})
				if err != nil {
					t.Fatal(err)
				}
				if got := entryAt(t, plan, c.onDisk); got.Action != ActionDelete {
					t.Fatalf("%s: %+v, want a delete", c.onDisk, got)
				}
				if got := entryAt(t, plan, c.snapshot); got.Action != ActionCreate {
					t.Fatalf("%s: %+v, want a create", c.snapshot, got)
				}
				if len(plan.Entries) != 2 {
					t.Fatalf("a case-only rename plans %v, want one delete and one create", entryPaths(plan.Entries))
				}
				req := requestFor(t, store, snap.ID, WholeTree())
				planned := rsPlannedPaths(t, store, snap.ID, WholeTree())
				root := scratchRoot(t)
				before := rsFingerprint(t, dir)

				result, err := restoreWith(context.Background(), store, req, nil)

				if !ignoreCase {
					if !errors.Is(err, ErrNotApplicable) {
						t.Fatalf("restore = %+v, %v; want %v", result, err, ErrNotApplicable)
					}
					rsAssertNoDiffs(t, "a blocked restore", rsDiff(before, rsFingerprint(t, dir), nil))
					assertEmpty(t, root, "a blocked restore")
					return
				}
				if err != nil || result.Outcome != OutcomeApplied {
					t.Fatalf("restore = %+v, %v; want applied", result, err)
				}
				rsAssertNoDiffs(t, "a case-only rename", rsDiff(before, rsFingerprint(t, dir), planned))
				names, err := os.ReadDir(filepath.Dir(filepath.Join(dir, c.snapshot)))
				if err != nil {
					t.Fatal(err)
				}
				var spelled []string
				for _, n := range names {
					spelled = append(spelled, n.Name())
				}
				if !slices.Contains(spelled, filepath.Base(c.snapshot)) || slices.Contains(spelled, filepath.Base(c.onDisk)) {
					t.Fatalf("the directory holds %v, want the snapshot's spelling %s", spelled, filepath.Base(c.snapshot))
				}
			})
		}
	}
}

func TestRestoreRefusesADirectoryThatBecameALinkToAnOutsideDirectory(t *testing.T) {
	setup := func(t *testing.T, createOnly bool) (dir string, store *Store, req RestoreRequest, outside string) {
		dir, store, before := restoreRepoIn(t, "sha1")
		if createOnly {
			writeFile(t, dir, "dir/extra.txt", "extra\n")
			before = create(t, store, "with the extra file")
			if err := os.Remove(filepath.Join(dir, "dir/extra.txt")); err != nil {
				t.Fatal(err)
			}
		} else {
			dirtyTheTree(t, dir)
		}
		req = requestFor(t, store, before.ID, WholeTree())
		outside = t.TempDir()
		for _, name := range []string{"keep.txt", "change.txt", "remove.txt", "extra.txt"} {
			writeFile(t, outside, name, "outside "+name+"\n")
		}
		return dir, store, req, outside
	}
	swap := func(t *testing.T, dir, outside string) {
		t.Helper()
		if err := os.RemoveAll(filepath.Join(dir, "dir")); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outside, filepath.Join(dir, "dir")); err != nil {
			t.Skipf("symbolic links unavailable: %v", err)
		}
	}
	for _, createOnly := range []bool{false, true} {
		kind := "a plan that modifies tracked files below it"
		if createOnly {
			kind = "a plan that only creates below it"
		}
		t.Run("swapped after the plan, "+kind, func(t *testing.T) {
			dir, store, req, outside := setup(t, createOnly)
			swap(t, dir, outside)
			wasOutside, wasDir, root := rsTree(t, outside), rsTree(t, dir), scratchRoot(t)

			_, err := restoreWith(context.Background(), store, req, nil)

			if !errors.Is(err, ErrStale) {
				t.Fatalf("restore: %v, want %v", err, ErrStale)
			}
			rsAssertNoDiffs(t, "the refusal", rsDiff(rsPrint{tree: wasDir}, rsPrint{tree: rsTree(t, dir)}, nil))
			rsAssertNoDiffs(t, "the refusal", rsDiff(rsPrint{tree: wasOutside}, rsPrint{tree: rsTree(t, outside)}, nil))
			assertEmpty(t, root, "the refusal")
			assertLockFree(t, store)
		})
		t.Run("swapped after the capture, "+kind, func(t *testing.T) {
			dir, store, req, outside := setup(t, createOnly)
			var wasDir map[string]string
			atSeam(t, "9", func() {
				swap(t, dir, outside)
				wasDir = rsTree(t, dir)
			})
			wasOutside, root := rsTree(t, outside), scratchRoot(t)

			result, err := restoreWith(context.Background(), store, req, nil)

			if err != nil {
				t.Fatalf("restore: %v", err)
			}
			if result.Outcome != OutcomeStopped || result.Error == "" {
				t.Fatalf("outcome %s, error %q; want stopped with Git's refusal", result.Outcome, result.Error)
			}
			rsAssertNoDiffs(t, "the stopped restore", rsDiff(rsPrint{tree: wasOutside}, rsPrint{tree: rsTree(t, outside)}, nil))
			if target, err := os.Readlink(filepath.Join(dir, "dir")); err != nil || target != outside {
				t.Fatalf("the link now reads %q, %v; want %q", target, err, outside)
			}
			if got := rsTree(t, dir); !maps.Equal(got, wasDir) {
				t.Fatalf("the stopped restore changed the working tree: %v", rsChanges(wasDir, got))
			}
			assertEmpty(t, root, "the stopped restore")
			assertLockFree(t, store)
		})
	}
}

var rsFaultPoints = []string{"2", "3", "4", "5", "6", "7", "8.plan", "8", "9"}

func TestRestoreAFailingGitAfterEachStepLeavesTheRepositoryAsItWas(t *testing.T) {
	scopes := []struct {
		name  string
		scope func(t *testing.T) Scope
	}{
		{"the whole tree", rsWholeScope},
		{"a path scope", func(t *testing.T) Scope { return scopeOf(t, "dir") }},
	}
	for _, s := range scopes {
		for _, point := range rsFaultPoints {
			t.Run(s.name+", Git fails after step "+point, func(t *testing.T) {
				r := rsDirtyRepo(t, "sha1")
				req := requestFor(t, r.store, r.before.ID, s.scope(t))
				flag := rsFailingGit(t)
				marker := rsInstallHooks(t, r.dir)
				root := scratchRoot(t)
				before := rsFingerprint(t, r.dir)
				points := recordSeams(t)
				atSeam(t, point, func() { rsTouch(t, flag) })

				result, err := restoreWith(context.Background(), r.store, req, nil)

				if rmErr := os.Remove(flag); rmErr != nil {
					t.Fatal(rmErr)
				}
				if err == nil || errors.Is(err, context.Canceled) || result.Outcome != "" {
					t.Fatalf("restore = %+v, %v; want an error that is not a cancel", result, err)
				}
				if got := *points; !slices.Contains(got, point) || slices.Contains(got, "10.signals") {
					t.Fatalf("seams %v: the fault must come after step %s and before the write", got, point)
				}
				t.Logf("seams %v, error %v", *points, err)
				rsAssertNoHookRan(t, marker)
				rsAssertNoDiffs(t, "a failed restore", rsDiff(before, rsFingerprint(t, r.dir), nil))
				assertEmpty(t, root, "a failed restore")
				assertLockFree(t, r.store)
				rsAssertLockFileEmpty(t, r.dir)
			})
		}
	}
}
