//go:build darwin || linux

package main

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/deneuv34/agent-snap/internal/ptytest"
	"github.com/deneuv34/agent-snap/internal/snapshot"
)

const restoreChildWait = 30 * time.Second

var (
	restoreLockPattern = regexp.MustCompile(`^(core|write|check) ([1-9][0-9]*)\n$`)
	backupIDPattern    = regexp.MustCompile(`Safety backup: ([0-9]{8}T[0-9]{6}\.[0-9]{9}Z-[0-9a-f]{12})\r?\n`)
)

type restoreFixture struct {
	dir    string
	store  *snapshot.Store
	before snapshot.Snapshot
}

func newRestoreFixture(t *testing.T) *restoreFixture {
	t.Helper()
	dir := cliRepo(t)
	if err := os.MkdirAll(filepath.Join(dir, "src"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "src", "app.txt"), []byte("original-app\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitRun(t, dir, "add", "src/app.txt")
	gitRun(t, dir, "commit", "-m", "add src/app.txt")
	store, err := snapshot.New(dir)
	if err != nil {
		t.Fatal(err)
	}
	before, err := store.Create(context.Background(), "baseline", snapshot.Origin{Source: "test"})
	if err != nil {
		t.Fatal(err)
	}
	return &restoreFixture{dir: dir, store: store, before: before}
}

func (f *restoreFixture) writeFile(t *testing.T, rel, content string) {
	t.Helper()
	full := filepath.Join(f.dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func (f *restoreFixture) readFile(t *testing.T, rel string) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(f.dir, filepath.FromSlash(rel)))
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func (f *restoreFixture) dirty(t *testing.T) {
	t.Helper()
	f.writeFile(t, "file.txt", "edited-file\n")
	f.writeFile(t, "src/app.txt", "edited-app\n")
	f.writeFile(t, "src/extra.txt", "untracked-extra\n")
}

func (f *restoreFixture) snapshots(t *testing.T) []snapshot.Snapshot {
	t.Helper()
	items, err := f.store.List(context.Background(), 100)
	if err != nil {
		t.Fatal(err)
	}
	return items
}

func (f *restoreFixture) env(extra ...string) []string {
	return append(append(os.Environ(), runAsMainEnv+"=1"), extra...)
}

func (f *restoreFixture) lockPath() string {
	return filepath.Join(f.dir, ".git", "agent-snap-restore.lock")
}

func (f *restoreFixture) assertLockFree(t *testing.T) {
	t.Helper()
	if err := tryRestoreLock(f.lockPath()); err != nil {
		t.Fatalf("the restore lock is not free: %v", err)
	}
}

func (f *restoreFixture) readLockLine() (string, int) {
	data, err := os.ReadFile(f.lockPath())
	if err != nil {
		return "", 0
	}
	m := restoreLockPattern.FindStringSubmatch(string(data))
	if m == nil {
		return "", 0
	}
	n, _ := strconv.Atoi(m[2])
	return m[1], n
}

func (f *restoreFixture) captureTree(t *testing.T) string {
	t.Helper()
	plan, err := f.store.PlanRestore(context.Background(), f.before.ID, snapshot.PlanQuery{Scope: snapshot.WholeTree()})
	if err != nil {
		t.Fatal(err)
	}
	return plan.CurrentTree
}

type restoreChild struct {
	t    *testing.T
	term *ptytest.Terminal
	cmd  *exec.Cmd
	done chan struct{}
}

func startRestore(t *testing.T, env []string, on ptytest.Streams, configure func(*exec.Cmd), args ...string) *restoreChild {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(exe, append([]string{"restore"}, args...)...)
	cmd.Env = env
	if configure != nil {
		configure(cmd)
	}
	term, err := ptytest.Open()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { term.Close() })
	if err := term.Start(cmd, on); err != nil {
		t.Fatal(err)
	}
	c := &restoreChild{t: t, term: term, cmd: cmd, done: make(chan struct{})}
	go func() {
		cmd.Wait()
		close(c.done)
	}()
	t.Cleanup(func() {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		<-c.done
	})
	return c
}

func driveRestore(t *testing.T, env []string, args ...string) *restoreChild {
	t.Helper()
	return startRestore(t, env, ptytest.AllStreams, nil, args...)
}

func (c *restoreChild) prompt() (code, backupID string) {
	c.t.Helper()
	if err := c.term.WaitOutput("writes nothing.", restoreChildWait); err != nil {
		c.t.Fatal(err)
	}
	out := c.term.Output()
	codeMatch := codeLine.FindStringSubmatch(out)
	if codeMatch == nil {
		c.t.Fatalf("no code in prompt: %q", out)
	}
	backupMatch := backupIDPattern.FindStringSubmatch(out)
	if backupMatch == nil {
		c.t.Fatalf("no backup id in prompt: %q", out)
	}
	return codeMatch[1], backupMatch[1]
}

func (c *restoreChild) typeLine(line string) {
	c.t.Helper()
	if _, err := c.term.Write([]byte(line)); err != nil {
		c.t.Fatal(err)
	}
}

func (c *restoreChild) exit() int {
	c.t.Helper()
	select {
	case <-c.done:
		return c.cmd.ProcessState.ExitCode()
	case <-time.After(restoreChildWait):
		c.t.Fatalf("the CLI did not exit; output %q", c.term.Output())
		return 0
	}
}

func (c *restoreChild) confirm() int {
	c.t.Helper()
	code, _ := c.prompt()
	c.typeLine(code + "\n")
	return c.exit()
}

func (c *restoreChild) wantOutput(want string) {
	c.t.Helper()
	if err := c.term.WaitOutput(want, restoreChildWait); err != nil {
		c.t.Fatal(err)
	}
}

func (c *restoreChild) wantNoOutput(unwanted string) {
	c.t.Helper()
	if strings.Contains(c.term.Output(), unwanted) {
		c.t.Fatalf("output unexpectedly contains %q: %q", unwanted, c.term.Output())
	}
}

func (c *restoreChild) result() snapshot.RestoreResult {
	c.t.Helper()
	c.wantOutput(resultObjectEnd)
	out := strings.ReplaceAll(c.term.Output(), "\r\n", "\n")
	start := strings.LastIndex(out, "\n{\n")
	if start < 0 {
		c.t.Fatalf("no result object in %q", out)
	}
	end := strings.Index(out[start:], "\n}\n")
	if end < 0 {
		c.t.Fatalf("unterminated result object in %q", out)
	}
	object := out[start+1 : start+end+2]
	var res snapshot.RestoreResult
	if err := json.Unmarshal([]byte(object), &res); err != nil {
		c.t.Fatalf("result object %q: %v", object, err)
	}
	return res
}

func (c *restoreChild) signalGroup(sig syscall.Signal) {
	c.t.Helper()
	if err := syscall.Kill(-c.cmd.Process.Pid, sig); err != nil {
		c.t.Fatal(err)
	}
}

func waitForCondition(t *testing.T, what string, dead <-chan struct{}, ok func() bool) {
	t.Helper()
	for deadline := time.Now().Add(restoreChildWait); !ok(); time.Sleep(10 * time.Millisecond) {
		select {
		case <-dead:
			if ok() {
				return
			}
			t.Fatalf("CLI exited before %s", what)
		default:
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
	}
}

func fileExists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}
