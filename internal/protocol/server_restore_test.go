//go:build darwin || linux

package protocol

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"
)

func restoreLockPath(t *testing.T, dir string) string {
	t.Helper()
	return filepath.Join(gitOutput(t, dir, "", "rev-parse", "--absolute-git-dir"), "agent-snap-restore.lock")
}

func holdRestoreLock(t *testing.T, dir, line string) {
	t.Helper()
	f, err := os.OpenFile(restoreLockPath(t, dir), os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { f.Close() })
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		t.Fatalf("hold the restore lock: %v", err)
	}
	if _, err := f.WriteString(line); err != nil {
		t.Fatal(err)
	}
}

func assertRestoreLockFree(t *testing.T, dir string) {
	t.Helper()
	f, err := os.OpenFile(restoreLockPath(t, dir), os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		t.Fatalf("the restore lock is not free: %v", err)
	}
}

func gitDirNames(t *testing.T, dir string) []string {
	t.Helper()
	gitDir := gitOutput(t, dir, "", "rev-parse", "--absolute-git-dir")
	var names []string
	err := filepath.WalkDir(gitDir, func(path string, _ os.DirEntry, err error) error {
		if err == nil {
			names = append(names, path)
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return names
}

func fakeOldGit(t *testing.T) {
	t.Helper()
	real, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	bin := t.TempDir()
	script := fmt.Sprintf("#!/bin/sh\nif [ \"$1\" = version ]; then echo 'git version 2.29.3'; exit 0; fi\nexec %q \"$@\"\n", real)
	if err := os.WriteFile(filepath.Join(bin, "git"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
}

func restoreField(t *testing.T, response map[string]any) string {
	t.Helper()
	result, ok := response["result"].(map[string]any)
	if !ok {
		t.Fatalf("expected a ping result, got: %v", response)
	}
	restore, _ := result["restore"].(string)
	return restore
}

func TestServeRestorePingReportsTheLockFile(t *testing.T) {
	dir := protocolRepo(t)
	createdID(t, dir)
	target := filepath.Join(t.TempDir(), "target")
	if err := os.WriteFile(target, []byte("precious\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	old := time.Date(2001, 9, 9, 1, 46, 40, 0, time.UTC)
	if err := os.Chtimes(target, old, old); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, restoreLockPath(t, dir)); err != nil {
		t.Fatal(err)
	}
	names := gitDirNames(t, dir)

	responses := serveRestoreLines(t, requestLine(1, "ping", map[string]any{"cwd": dir}))

	if restore := restoreField(t, responses[0]); !strings.HasPrefix(restore, "open restore lock: ") {
		t.Fatalf("restore = %q, want the lock file refusal", restore)
	}
	if content, err := os.ReadFile(target); err != nil || string(content) != "precious\n" {
		t.Fatalf("the link's target holds %q (read error %v)", content, err)
	}
	if info, err := os.Stat(target); err != nil || !info.ModTime().Equal(old) {
		t.Fatalf("the link's target has modification time %v (stat error %v), want %v", info.ModTime(), err, old)
	}
	if after := gitDirNames(t, dir); !slices.Equal(names, after) {
		t.Fatalf("the ping changed the Git directory:\n before %v\n after %v", names, after)
	}
}

func TestServeRestorePingAnswersAfterTheEndOfInput(t *testing.T) {
	dir := protocolRepo(t)

	responses := serveRestoreLines(t, requestLine(1, "ping", map[string]any{"cwd": dir}))

	if len(responses) != 1 || restoreField(t, responses[0]) != "supported" {
		t.Fatalf("responses = %v, want one that says supported", responses)
	}
}

func TestServeRestorePingReportsTheMachineAndTheWorktree(t *testing.T) {
	dir := protocolRepo(t)

	t.Run("without cwd it reports only the machine", func(t *testing.T) {
		responses := serveRestoreLines(t, requestLine(1, "ping", nil), requestLine(2, "ping", map[string]any{}))
		for _, response := range responses {
			result, ok := response["result"].(map[string]any)
			if !ok || !maps.Equal(result, map[string]any{"status": "ok", "version": Version, "restore": "supported"}) {
				t.Fatalf("ping result = %v", response)
			}
		}
		if len(responses) != 2 {
			t.Fatalf("responses = %v", responses)
		}
	})
	t.Run("with a cwd that is no repository", func(t *testing.T) {
		responses := serveRestoreLines(t, requestLine(1, "ping", map[string]any{"cwd": t.TempDir()}))
		if restore := restoreField(t, responses[0]); !strings.HasPrefix(restore, "find git repository") {
			t.Fatalf("restore = %q, want the repository lookup to fail", restore)
		}
	})
	t.Run("an old Git refuses with and without cwd", func(t *testing.T) {
		fakeOldGit(t)
		responses := serveRestoreLines(t, requestLine(1, "ping", nil), requestLine(2, "ping", map[string]any{"cwd": dir}))
		for _, response := range responses {
			if restore := restoreField(t, response); restore != "restore needs git 2.30 or later" {
				t.Fatalf("restore = %q", restore)
			}
		}
	})
	t.Run("a param that breaks the rules", func(t *testing.T) {
		for _, tc := range []struct {
			params  map[string]any
			message string
		}{
			{map[string]any{"cwd": 42}, "param must be a non-empty string: cwd"},
			{map[string]any{"cwd": ""}, "param must be a non-empty string: cwd"},
			{map[string]any{"cwd": " "}, "param must be a non-empty string: cwd"},
			{map[string]any{"cwd": nil}, "param must be a non-empty string: cwd"},
			{map[string]any{"limit": 1}, "unknown param: limit"},
			{map[string]any{"cwd": dir, "limit": 1}, "unknown param: limit"},
		} {
			responses := serveRestoreLines(t, requestLine(1, "ping", tc.params))
			wantError(t, responses[0], CodeInvalidParams, tc.message)
		}
	})
	t.Run("the shared serve still rejects every param", func(t *testing.T) {
		wantError(t, serveRequestFor(t, 1, "ping", map[string]any{"cwd": dir}), CodeInvalidParams, "unknown param: cwd")
		if result := serveRequestFor(t, 2, "ping", nil)["result"].(map[string]any); !maps.Equal(result, map[string]any{"status": "ok", "version": Version}) {
			t.Fatalf("the shared ping result = %v", result)
		}
	})
}

func TestServeRestorePingAfterACancelReportsItAndTheLoopGoesOn(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	c := startRestoreServer(t, ctx)
	cancel()

	c.send(requestLine(1, "ping", nil))
	if restore := restoreField(t, c.receive()); restore != "restore cancelled before the write" {
		t.Fatalf("restore = %q", restore)
	}
	c.send("{not-json}")
	if got := errCode(t, c.receive()); got != CodeParseError {
		t.Fatalf("code = %v, want %d", got, CodeParseError)
	}
	c.in.Close()
	if err := c.wait(); err != nil {
		t.Fatal(err)
	}
}

func TestServeRestoreAnswersALineReadAfterACancel(t *testing.T) {
	c := newRestoreCase(t, protocolRepo(t))
	dirty := worktreeState(t, c.dir)
	ctx, cancel := context.WithCancel(context.Background())
	server := startRestoreServer(t, ctx)
	cancel()

	server.send(c.request())

	wantError(t, server.receive(), CodeInternalError, "restore cancelled before the write")
	if err := server.wait(); err != nil {
		t.Fatal(err)
	}
	if !maps.Equal(dirty, worktreeState(t, c.dir)) {
		t.Fatal("a cancelled restore changed the working tree")
	}
	assertRestoreLockFree(t, c.dir)
}

func TestServeRestoreEndOfInputCancelsBeforeTheWrite(t *testing.T) {
	for _, tc := range []struct {
		name     string
		trailing []string
	}{
		{"nothing follows the request", nil},
		{"a blank line follows the request", []string{""}},
		{"a ping follows the request", []string{requestLine(2, "ping", nil)}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := protocolRepo(t)
			c := newRestoreCase(t, dir)
			b := newBlocker(t)
			if err := os.WriteFile(filepath.Join(dir, ".gitattributes"), []byte("*.slow filter=slow\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			writeFiles(t, dir, "x.slow")
			gitOutput(t, dir, "", "config", "filter.slow.clean", b.wait+"; cat")
			dirty := worktreeState(t, dir)
			scratch := t.TempDir()
			for _, key := range []string{"TMPDIR", "TMP", "TEMP"} {
				t.Setenv(key, scratch)
			}
			server := startRestoreServer(t, context.Background())
			server.send(c.request())
			for _, line := range tc.trailing {
				server.send(line)
			}
			for deadline := time.Now().Add(restoreWait); ; time.Sleep(10 * time.Millisecond) {
				if _, err := os.Stat(b.started); err == nil {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("the clean filter never started")
				}
			}

			server.in.Close()

			wantError(t, server.receive(), CodeInternalError, "restore cancelled before the write")
			if err := server.wait(); err != nil {
				t.Fatal(err)
			}
			if extra, open := <-server.lines; open {
				t.Fatalf("the entry answered a line that followed the restore: %s", extra)
			}
			if !maps.Equal(dirty, worktreeState(t, dir)) {
				t.Fatal("a restore that the end of input cancelled changed the working tree")
			}
			if entries, err := os.ReadDir(scratch); err != nil || len(entries) > 0 {
				t.Fatalf("the cancelled restore left %v in the scratch root (read error %v)", entries, err)
			}
			assertRestoreLockFree(t, dir)
		})
	}
}

func TestServeRestoreEndOfInputAfterTheRequestAndABlankLineCancelsTheRestore(t *testing.T) {
	c := newRestoreCase(t, protocolRepo(t))
	dirty := worktreeState(t, c.dir)
	var out bytes.Buffer

	if err := ServeRestore(context.Background(), strings.NewReader(c.request()+"\n\n"), &out); err != nil {
		t.Fatal(err)
	}

	responses := decodeResponses(t, out.String())
	if len(responses) != 1 {
		t.Fatalf("answers = %v, want one", responses)
	}
	wantError(t, responses[0], CodeInternalError, "restore cancelled before the write")
	if !maps.Equal(dirty, worktreeState(t, c.dir)) {
		t.Fatal("a restore that the end of input cancelled changed the working tree")
	}
	assertRestoreLockFree(t, c.dir)
}

func TestServeRestoreAlreadyAppliedIsAResult(t *testing.T) {
	for _, format := range restoreFormats {
		t.Run(format, func(t *testing.T) {
			c := newRestoreCase(t, protocolRepoIn(t, format))

			first := restoreAnswer(t, c.params)
			applied, ok := first["result"].(map[string]any)
			if !ok {
				t.Fatalf("expected a result, got: %v", first)
			}
			if applied["outcome"] != "applied" || applied["after_tree"] != c.params["result_tree"] || applied["error"] != nil {
				t.Fatalf("first answer: %v", applied)
			}
			if got := worktreeState(t, c.dir); !maps.Equal(got, map[string]string{"file.txt": "initial\n"}) {
				t.Fatalf("the working tree after the restore: %v", got)
			}
			assertRestoreLockFree(t, c.dir)

			second := restoreAnswer(t, c.params)
			again, ok := second["result"].(map[string]any)
			if !ok {
				t.Fatalf("a repeat of a finished restore is not a result: %v", second)
			}
			if again["outcome"] != "already_applied" || again["after_tree"] != c.params["result_tree"] || again["error"] != nil {
				t.Fatalf("repeat answer: %v", again)
			}
			if again["snapshot"].(map[string]any)["id"] != c.params["snapshot"] || again["backup"].(map[string]any)["id"] != c.params["backup"] {
				t.Fatalf("the repeat names another snapshot or backup: %v", again)
			}
			assertRestoreLockFree(t, c.dir)
		})
	}
}

func TestServeRestoreAppliesOnlyTheScopeItIsGiven(t *testing.T) {
	c := newRestoreCase(t, protocolRepo(t), "file.txt")

	result, ok := restoreAnswer(t, c.params)["result"].(map[string]any)

	if !ok || result["outcome"] != "applied" || fmt.Sprint(result["paths"]) != "[file.txt]" {
		t.Fatalf("result: %v", result)
	}
	if got := worktreeState(t, c.dir); !maps.Equal(got, map[string]string{"file.txt": "initial\n", "new.txt": "new.txt\n"}) {
		t.Fatalf("the working tree after the scoped restore: %v", got)
	}
}

func TestServeRestoreAnswersPingThenExitsAfterOneRestoreWithItsInputOpen(t *testing.T) {
	c := newRestoreCase(t, protocolRepo(t))
	server := startRestoreServer(t, context.Background())

	server.send(requestLine(1, "ping", nil))
	if restore := restoreField(t, server.receive()); restore != "supported" {
		t.Fatalf("restore = %q", restore)
	}
	for _, method := range []string{"snapshot.create", "snapshot.list", "snapshot.get", "snapshot.diff", "snapshot.restore_plan", "snapshot.retention_report", "snapshot.drop", "no.such.method"} {
		server.send(requestLine(2, method, map[string]any{"cwd": c.dir}))
		wantError(t, server.receive(), CodeMethodNotFound, "method not found")
	}
	server.send("{not-json}")
	if got := errCode(t, server.receive()); got != CodeParseError {
		t.Fatalf("code = %v, want %d", got, CodeParseError)
	}
	server.send(`{"id":3,"method":"ping","extra":1}`)
	wantError(t, server.receive(), CodeInvalidParams, "unknown request key: extra")
	server.send(c.request())

	if result, ok := server.receive()["result"].(map[string]any); !ok || result["outcome"] != "applied" {
		t.Fatalf("the restore did not apply: %v", result)
	}
	if err := server.wait(); err != nil {
		t.Fatalf("ServeRestore after one restore, with its input still open: %v", err)
	}
}

func TestServeRestoreEndsAfterAnyAnswerToARestore(t *testing.T) {
	var out strings.Builder
	input := requestLine(1, "snapshot.restore", map[string]any{"cwd": "/not/a/repo"}) + "\n" + requestLine(2, "ping", nil) + "\n"

	if err := ServeRestore(context.Background(), strings.NewReader(input), &out); err != nil {
		t.Fatal(err)
	}

	responses := decodeResponses(t, out.String())
	if len(responses) != 1 {
		t.Fatalf("responses = %v, want only the answer to the restore", responses)
	}
	wantError(t, responses[0], CodeInvalidParams, "missing required param: snapshot")
}

func TestServeRestoreRefusesWithTheCodeOfEachNextStep(t *testing.T) {
	cases := []struct {
		name    string
		paths   []string
		prepare func(t *testing.T, c restoreCase, params map[string]any)
		code    int
		message string
	}{
		{"a snapshot that does not exist", nil, func(_ *testing.T, _ restoreCase, params map[string]any) { params["snapshot"] = wellFormedID },
			CodeSnapshotNotFound, "snapshot not found: " + wellFormedID},
		{"a backup that does not exist", nil, func(_ *testing.T, _ restoreCase, params map[string]any) { params["backup"] = otherWellFormedID },
			CodeSnapshotNotFound, "snapshot not found: " + otherWellFormedID},
		{"a working tree that moved after the plan", nil, func(t *testing.T, c restoreCase, _ map[string]any) { writeFiles(t, c.dir, "late.txt") },
			CodeStalePlan, "working tree changed since the plan"},
		{"a backup of another tree", nil, func(_ *testing.T, c restoreCase, params map[string]any) { params["backup"] = c.before },
			CodeRestoreMismatch, "backup does not match current_tree"},
		{"a whole-tree result that is not the snapshot's tree", nil, func(_ *testing.T, c restoreCase, params map[string]any) {
			params["result_tree"] = params["current_tree"]
		},
			CodeRestoreMismatch, "restore plan does not match result_tree"},
		{"a scoped result tree with the paths left out", []string{"file.txt"}, func(_ *testing.T, _ restoreCase, params map[string]any) { delete(params, "paths") },
			CodeRestoreMismatch, "restore plan does not match result_tree"},
		{"a lock that another restore holds", nil, func(t *testing.T, c restoreCase, _ map[string]any) { holdRestoreLock(t, c.dir, "core 4242\n") },
			CodeRestoreBusy, "another restore is running in this worktree: core 4242"},
		{"a lock file that holds no line of its own", nil, func(t *testing.T, c restoreCase, _ map[string]any) { holdRestoreLock(t, c.dir, "\x1b[2Jwrite 1\n") },
			CodeRestoreBusy, "another restore is running in this worktree: unknown"},
		{"a Git older than 2.30", nil, func(t *testing.T, _ restoreCase, _ map[string]any) { fakeOldGit(t) },
			CodeInternalError, "restore needs git 2.30 or later"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c := newRestoreCase(t, protocolRepo(t), tc.paths...)
			params := maps.Clone(c.params)
			tc.prepare(t, c, params)
			dirty := worktreeState(t, c.dir)

			wantError(t, restoreAnswer(t, params), tc.code, tc.message)

			if !maps.Equal(dirty, worktreeState(t, c.dir)) {
				t.Fatal("a refused restore changed the working tree")
			}
		})
	}
}

func TestServeRestoreLeavesTheHolderLineOfABusyLockAlone(t *testing.T) {
	c := newRestoreCase(t, protocolRepo(t))
	holdRestoreLock(t, c.dir, "write 4242\n")

	wantError(t, restoreAnswer(t, c.params), CodeRestoreBusy, "another restore is running in this worktree: write 4242")

	if line, err := os.ReadFile(restoreLockPath(t, c.dir)); err != nil || string(line) != "write 4242\n" {
		t.Fatalf("the lock file holds %q (read error %v)", line, err)
	}
}

func TestServeRestoreRefusesAPlanThatIsNotApplicable(t *testing.T) {
	dir := protocolRepo(t)
	writeFiles(t, dir, "made.txt")
	c := newRestoreCase(t, dir)
	if err := os.WriteFile(filepath.Join(dir, ".git", "info", "exclude"), []byte("made.txt\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "made.txt"), []byte("ignored and precious\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	dirty := worktreeState(t, dir)

	wantError(t, restoreAnswer(t, c.params), CodeNotApplicable, "restore plan is not applicable")

	if !maps.Equal(dirty, worktreeState(t, dir)) {
		t.Fatal("a refused restore changed the working tree")
	}
}

type brokenWriter struct{}

func (brokenWriter) Write([]byte) (int, error) { return 0, errors.New("broken pipe") }

func TestServeRestoreReturnsTheWriteErrorAfterTheRestoreAnswers(t *testing.T) {
	c := newRestoreCase(t, protocolRepo(t))
	in, requests := io.Pipe()
	t.Cleanup(func() { requests.Close() })
	go fmt.Fprintln(requests, c.request())

	err := ServeRestore(context.Background(), in, brokenWriter{})

	if err == nil || !strings.Contains(err.Error(), "write response") || !strings.Contains(err.Error(), "broken pipe") {
		t.Fatalf("error = %v, want the write error", err)
	}
	if got := worktreeState(t, c.dir); !maps.Equal(got, map[string]string{"file.txt": "initial\n"}) {
		t.Fatalf("the working tree after a restore whose answer failed to write: %v", got)
	}
	assertRestoreLockFree(t, c.dir)

	var out failingWriter
	pings := requestLine(1, "ping", nil) + "\n" + requestLine(2, "ping", nil) + "\n"
	if err := ServeRestore(context.Background(), strings.NewReader(pings), &out); err == nil || !strings.Contains(err.Error(), "broken pipe") {
		t.Fatalf("ping write error = %v", err)
	}
}

func TestServeRestoreRefusesALineOverFourMiB(t *testing.T) {
	input := strings.Repeat("x", 4<<20+1) + "\n" + requestLine(1, "ping", nil) + "\n"

	err := ServeRestore(context.Background(), strings.NewReader(input), io.Discard)

	if err == nil || !strings.Contains(err.Error(), "read requests") {
		t.Fatalf("error = %v, want a read failure", err)
	}
}
