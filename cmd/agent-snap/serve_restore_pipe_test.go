//go:build darwin || linux

package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/deneuv34/agent-snap/internal/snapshot"
)

func holdWriteAndBlockScratchRemoval(t *testing.T, dir string) (started, release string) {
	t.Helper()
	tools := t.TempDir()
	started, release = filepath.Join(tools, "started"), filepath.Join(tools, "release")
	script := fmt.Sprintf(`scratch=$(dirname "$GIT_INDEX_FILE")
if [ ! -d "$scratch/readonly" ]; then
	mkdir "$scratch/readonly" && touch "$scratch/readonly/keep" && chmod 555 "$scratch/readonly"
	echo "$scratch" > %[1]q.tmp && mv %[1]q.tmp %[1]q
fi
while [ ! -e %[2]q ] && kill -0 %[3]d 2>/dev/null; do sleep 0.05; done
cat
`, started, release, os.Getpid())
	path := filepath.Join(tools, "smudge.sh")
	if err := os.WriteFile(path, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	gitRun(t, dir, "config", "filter.hold.smudge", "sh "+path)
	t.Cleanup(func() { _ = os.WriteFile(release, nil, 0o644) })
	return started, release
}

func TestServeRestoreFinishesWhenItsOutputIsClosed(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root removes a read-only directory")
	}
	dir := cliRepo(t)
	if err := os.WriteFile(filepath.Join(dir, ".gitattributes"), []byte("*.txt filter=hold\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitRun(t, dir, "add", ".gitattributes")
	gitRun(t, dir, "commit", "-m", "attributes")
	started, release := holdWriteAndBlockScratchRemoval(t, dir)

	ctx := context.Background()
	store, err := snapshot.New(dir)
	if err != nil {
		t.Fatal(err)
	}
	before, err := store.Create(ctx, "before", snapshot.Origin{})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "file.txt"), []byte("edited\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	plan, err := store.PlanRestore(ctx, before.ID, snapshot.PlanQuery{Scope: snapshot.WholeTree()})
	if err != nil {
		t.Fatal(err)
	}
	backup, err := store.Create(ctx, "restore backup", snapshot.Origin{Source: "restore-backup"})
	if err != nil {
		t.Fatal(err)
	}
	if detail, err := store.Get(ctx, backup.ID); err != nil || detail.Tree != plan.CurrentTree {
		t.Fatalf("the backup holds %+v (error %v), the plan's current tree is %s", detail, err, plan.CurrentTree)
	}
	request, err := json.Marshal(map[string]any{"id": 1, "method": "snapshot.restore", "params": map[string]any{
		"cwd": dir, "snapshot": before.ID, "current_tree": plan.CurrentTree, "result_tree": plan.ResultTree, "backup": backup.ID,
	}})
	if err != nil {
		t.Fatal(err)
	}

	scratchRoot := t.TempDir()
	stdoutRead, stdoutWrite, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	stderrRead, stderrWrite, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer stdoutRead.Close()
	defer stderrRead.Close()
	cmd := asMain("serve", "--restore")
	cmd.Env = append(cmd.Env, "TMPDIR="+scratchRoot)
	cmd.Stdout, cmd.Stderr = stdoutWrite, stderrWrite
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	stdoutWrite.Close()
	stderrWrite.Close()
	t.Cleanup(func() {
		stdin.Close()
		_ = cmd.Process.Kill()
	})
	if _, err := stdin.Write(append(request, '\n')); err != nil {
		t.Fatal(err)
	}

	var scratch string
	for deadline := time.Now().Add(childWait); ; time.Sleep(10 * time.Millisecond) {
		if out, err := os.ReadFile(started); err == nil {
			scratch = strings.TrimSpace(string(out))
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the smudge filter never started")
		}
	}
	t.Cleanup(func() {
		_ = os.Chmod(filepath.Join(scratch, "readonly"), 0o755)
		_ = os.RemoveAll(scratch)
	})
	stdoutRead.Close()
	stderrRead.Close()
	if err := os.WriteFile(release, nil, 0o644); err != nil {
		t.Fatal(err)
	}

	err = waitFor(t, cmd)

	var exit *exec.ExitError
	if !errors.As(err, &exit) {
		t.Fatalf("serve --restore ended with %v, want a status", err)
	}
	if status := exit.Sys().(syscall.WaitStatus); status.Signaled() || exit.ExitCode() != 1 {
		t.Fatalf("serve --restore ended with %v, want status 1 because its answer could not be written", exit)
	}
	if info, err := os.Stat(scratch); err != nil || !info.IsDir() {
		t.Fatalf("the scratch directory %s is gone (stat error %v), so its removal never failed", scratch, err)
	}
	if after, err := store.Create(ctx, "after", snapshot.Origin{}); err != nil {
		t.Fatal(err)
	} else if detail, err := store.Get(ctx, after.ID); err != nil || detail.Tree != plan.ResultTree {
		t.Fatalf("the working tree captures to %+v (error %v), want result_tree %s", detail, err, plan.ResultTree)
	}
	lock, err := os.OpenFile(filepath.Join(dir, ".git", "agent-snap-restore.lock"), os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		t.Fatalf("the restore lock is not free: %v", err)
	}
}
