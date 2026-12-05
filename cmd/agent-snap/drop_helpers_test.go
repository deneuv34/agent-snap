//go:build darwin || linux

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/deneuv34/agent-snap/internal/ptytest"
	"github.com/deneuv34/agent-snap/internal/snapshot"
)

const (
	snapRefs        = "refs/agent-snapshots/"
	dropChildWait   = 8 * time.Second
	resultObjectEnd = "\n}\r\n"
)

var codeLine = regexp.MustCompile(`Code: ([0-9a-f]{6})\r?\n`)

type dropFixture struct {
	dir, namespace, digest string
	store                  *snapshot.Store
}

func newDropFixture(t *testing.T, n int) *dropFixture {
	t.Helper()
	dir := cliRepo(t)
	store, err := snapshot.New(dir)
	if err != nil {
		t.Fatal(err)
	}
	f := &dropFixture{dir: dir, store: store}
	for i := range n {
		f.snapshot(t, fmt.Sprintf("edit %d", i))
	}
	f.report(t)
	return f
}

func (f *dropFixture) snapshot(t *testing.T, reason string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(f.dir, "file.txt"), []byte(reason+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Create(context.Background(), reason, snapshot.Origin{Source: "test"}); err != nil {
		t.Fatal(err)
	}
}

func (f *dropFixture) report(t *testing.T) {
	t.Helper()
	report, err := f.store.RetentionReport(context.Background(), 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range report.Namespaces {
		if entry.Current {
			f.namespace, f.digest = entry.Namespace, entry.Digest
			return
		}
	}
	t.Fatalf("no current namespace in %+v", report)
}

func (f *dropFixture) args(more ...string) []string {
	return append([]string{f.namespace, "--digest", f.digest, "--cwd", f.dir}, more...)
}

func (f *dropFixture) refs(t *testing.T) string {
	t.Helper()
	return gitRun(t, f.dir, "for-each-ref", "--format=%(refname) %(objectname) %(symref)")
}

func (f *dropFixture) namespaceRefs(t *testing.T) string {
	t.Helper()
	return gitRun(t, f.dir, "for-each-ref", snapRefs+f.namespace+"/")
}

func (f *dropFixture) plantItems(t *testing.T, n int) {
	t.Helper()
	commit := gitRun(t, f.dir, "rev-parse", "HEAD")
	var b strings.Builder
	for i := range n {
		fmt.Fprintf(&b, "create %s%s/items/20260101T120000.%09dZ-%s %s\n", snapRefs, f.namespace, i, commit[:12], commit)
	}
	cmd := exec.Command("git", "update-ref", "--stdin")
	cmd.Dir = f.dir
	cmd.Stdin = strings.NewReader(b.String())
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("plant %d items: %v\n%s", n, err, out)
	}
	f.report(t)
}

type dropHome struct{ dir, records string }

func newDropHome(t *testing.T) dropHome {
	t.Helper()
	home := t.TempDir()
	cache := filepath.Join(home, "xdg")
	if runtime.GOOS == "darwin" {
		cache = filepath.Join(home, "Library", "Caches")
	}
	return dropHome{dir: home, records: filepath.Join(cache, "agent-snap", "drops")}
}

func (h dropHome) env(extra ...string) []string {
	env := append(os.Environ(), runAsMainEnv+"=1", "HOME="+h.dir, "XDG_CACHE_HOME="+filepath.Join(h.dir, "xdg"))
	return append(env, extra...)
}

func (h dropHome) recordFiles(t *testing.T) []string {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(h.records, "*.txt"))
	if err != nil {
		t.Fatal(err)
	}
	return files
}

func (h dropHome) wantNoRecord(t *testing.T) {
	t.Helper()
	if files := h.recordFiles(t); len(files) != 0 {
		t.Fatalf("a record exists: %v", files)
	}
}

type dropChild struct {
	t    *testing.T
	term *ptytest.Terminal
	cmd  *exec.Cmd
	done chan struct{}
}

func startDrop(t *testing.T, env []string, on ptytest.Streams, configure func(*exec.Cmd), args ...string) *dropChild {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(exe, append([]string{"drop"}, args...)...)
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
	c := &dropChild{t: t, term: term, cmd: cmd, done: make(chan struct{})}
	go func() {
		cmd.Wait()
		close(c.done)
	}()
	t.Cleanup(func() {
		cmd.Process.Kill()
		<-c.done
	})
	return c
}

func driveDrop(t *testing.T, env []string, args ...string) *dropChild {
	t.Helper()
	return startDrop(t, env, ptytest.AllStreams, nil, args...)
}

func (c *dropChild) prompt() string {
	c.t.Helper()
	if err := c.term.WaitOutput("deletes nothing.", dropChildWait); err != nil {
		c.t.Fatal(err)
	}
	match := codeLine.FindStringSubmatch(c.term.Output())
	if match == nil {
		c.t.Fatalf("no code in the prompt: %q", c.term.Output())
	}
	return match[1]
}

func (c *dropChild) typeLine(line string) {
	c.t.Helper()
	if _, err := c.term.Write([]byte(line)); err != nil {
		c.t.Fatal(err)
	}
}

func (c *dropChild) exit() int {
	c.t.Helper()
	select {
	case <-c.done:
		return c.cmd.ProcessState.ExitCode()
	case <-time.After(dropChildWait):
		c.t.Fatalf("the CLI did not exit; output %q", c.term.Output())
		return 0
	}
}

func (c *dropChild) wantOutput(want string) {
	c.t.Helper()
	if err := c.term.WaitOutput(want, dropChildWait); err != nil {
		c.t.Fatal(err)
	}
}

func (c *dropChild) wantNoOutput(unwanted string) {
	c.t.Helper()
	if strings.Contains(c.term.Output(), unwanted) {
		c.t.Fatalf("the output holds %q: %q", unwanted, c.term.Output())
	}
}

func (c *dropChild) result() snapshot.DropResult {
	c.t.Helper()
	c.wantOutput(resultObjectEnd)
	out := strings.ReplaceAll(c.term.Output(), "\r\n", "\n")
	start := strings.Index(out, "\n{\n")
	if start < 0 {
		c.t.Fatalf("no result object in %q", out)
	}
	object := out[start+1 : start+1+strings.Index(out[start:], "\n}\n")+2]
	var result snapshot.DropResult
	if err := json.Unmarshal([]byte(object), &result); err != nil {
		c.t.Fatalf("result object %q: %v", object, err)
	}
	return result
}

func (c *dropChild) signalGroup(sig syscall.Signal) {
	c.t.Helper()
	if err := syscall.Kill(-c.cmd.Process.Pid, sig); err != nil {
		c.t.Fatal(err)
	}
}

func (c *dropChild) confirm() int {
	c.t.Helper()
	c.typeLine(c.prompt() + "\n")
	return c.exit()
}

func wantExit(t *testing.T, got, want int) {
	t.Helper()
	if got != want {
		t.Fatalf("exit %d, want %d", got, want)
	}
}

func wantRefs(t *testing.T, f *dropFixture, before string) {
	t.Helper()
	if after := f.refs(t); after != before {
		t.Fatalf("refs changed:\nbefore:\n%s\nafter:\n%s", before, after)
	}
}

func waitForLock(t *testing.T, f *dropFixture) {
	t.Helper()
	items := filepath.Join(f.dir, ".git", "refs", "agent-snapshots", f.namespace, "items")
	deadline := time.Now().Add(dropChildWait)
	for time.Now().Before(deadline) {
		entries, err := os.ReadDir(items)
		if err != nil {
			t.Fatalf("Git deleted the items before the test saw a lock: %v", err)
		}
		for _, entry := range entries {
			if strings.HasSuffix(entry.Name(), ".lock") {
				return
			}
		}
		time.Sleep(100 * time.Microsecond)
	}
	t.Fatal("Git took no lock in the namespace")
}
