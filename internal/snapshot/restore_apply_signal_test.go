//go:build darwin || linux

package snapshot

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/deneuv34/agent-snap/internal/ptytest"
)

const (
	sgCoreArg  = "agent-snap-test-sg-restore-core"
	sgDeadline = 30 * time.Second
)

var sgNoteLock sync.Mutex

func init() {
	childModes[sgCoreArg] = sgRunCore
}

func sgRunCore(args []string) error {
	dir, report := args[0], args[1]
	req := RestoreRequest{Snapshot: args[2], Backup: args[3], CurrentTree: args[4], ResultTree: args[5], Scope: WholeTree()}
	opts := map[string]string{}
	for _, arg := range args[6:] {
		key, value, _ := strings.Cut(arg, "=")
		opts[key] = value
	}
	note := func(line string) {
		sgNoteLock.Lock()
		defer sgNoteLock.Unlock()
		f, err := os.OpenFile(report, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
		if err != nil {
			return
		}
		defer f.Close()
		fmt.Fprintln(f, line)
	}

	ctx := context.Background()
	if _, ok := opts["notify"]; ok {
		var stop context.CancelFunc
		ctx, stop = signal.NotifyContext(ctx, syscall.SIGTERM)
		defer stop()
	}
	if _, ok := opts["pause"]; ok {
		afterRestoreStep = func(point string) {
			if point != "9" {
				return
			}
			note("paused")
			for deadline := time.Now().Add(sgDeadline); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
				if ctx.Err() != nil {
					return
				}
			}
		}
	}
	if marker, ok := opts["block-clean"]; ok {
		afterRestoreStep = func(point string) {
			if point == "10" {
				_ = os.WriteFile(marker, nil, 0o644)
			}
		}
	}

	store, err := New(dir)
	if err != nil {
		return err
	}
	var answerErr error
	err = store.Restore(ctx, req, func(stage RestoreStage, pgid int) {
		note(fmt.Sprintf("discarded %s %d", stage, pgid))
	}, func(result RestoreResult) {
		data, err := json.Marshal(result)
		if err != nil {
			answerErr = err
			return
		}
		if hold, ok := opts["hold-answer"]; ok {
			note("answering")
			for deadline := time.Now().Add(sgDeadline); !sgExists(hold) && time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
			}
		}
		note("result " + string(data))
	})
	if err != nil {
		note(fmt.Sprintf("error %s canceled=%v", err, errors.Is(err, context.Canceled)))
		return nil
	}
	return answerErr
}

func sgPoll(t *testing.T, what string, dead <-chan struct{}, ok func() bool) {
	t.Helper()
	for deadline := time.Now().Add(sgDeadline); !ok(); time.Sleep(10 * time.Millisecond) {
		select {
		case <-dead:
			if ok() {
				return
			}
			t.Fatalf("the core exited before %s", what)
		default:
		}
		if time.Now().After(deadline) {
			t.Fatalf("no %s within %s", what, sgDeadline)
		}
	}
}

func sgExists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

func sgReadInt(path string) int {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0
	}
	n, _ := strconv.Atoi(strings.TrimSpace(string(data)))
	return n
}

var sgLockLinePattern = regexp.MustCompile("^(core|write|check) ([1-9][0-9]*)\n$")

func sgLockLine(store *Store) (string, int) {
	data, err := os.ReadFile(store.restoreLockPath())
	if err != nil {
		return "", 0
	}
	m := sgLockLinePattern.FindStringSubmatch(string(data))
	if m == nil {
		return "", 0
	}
	n, _ := strconv.Atoi(m[2])
	return m[1], n
}

// x.slow goes through a required filter that installs its own handlers for the
// stop signals and records each one. The smudge waits for the release file, the
// clean waits for clean-release once clean-block exists, and a smudge with a
// background file leaves a sleeping process that holds every inherited descriptor.
type sgFixture struct {
	dir   string
	store *Store
	req   RestoreRequest
	b     blocker
	root  string
}

func sgNewFixture(t *testing.T, background bool) sgFixture {
	t.Helper()
	root := scratchRoot(t)
	dir, store, _ := restoreRepoIn(t, "sha1")
	b := newBlocker(t)
	script := fmt.Sprintf(`#!/bin/sh
D=%[1]q
for s in TERM INT HUP QUIT; do trap "echo $s >> \"$D/signals\"" $s; done
mine() { ps -o pgid= -p $$ | tr -d ' '; }
wait_for() { while [ ! -e "$1" ] && kill -0 %[2]d 2>/dev/null; do sleep 0.05; done; }
case "$1" in
smudge)
  echo $$ > "$D/smudge-pid"
  mine > "$D/smudge-pgid"
  if [ -e "$D/background" ]; then
    sleep 600 >/dev/null 2>&1 </dev/null &
    echo $! > "$D/background-pid"
  else
    touch "$D/started"
    wait_for "$D/release"
  fi
  cat ;;
clean)
  if [ -e "$D/clean-block" ]; then
    mine > "$D/clean-pgid"
    touch "$D/clean-started"
    wait_for "$D/clean-release"
  fi
  cat ;;
esac
`, b.dir, os.Getpid())
	filter := filepath.Join(b.dir, "filter.sh")
	if err := os.WriteFile(filter, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	git(t, dir, "config", "filter.sg.smudge", fmt.Sprintf("sh %q smudge", filter))
	git(t, dir, "config", "filter.sg.clean", fmt.Sprintf("sh %q clean", filter))
	git(t, dir, "config", "filter.sg.required", "true")
	writeFile(t, dir, ".gitattributes", "*.slow filter=sg\n")
	writeFile(t, dir, "x.slow", "content\n")
	before := create(t, store, "before with a filtered file")
	writeFile(t, dir, "x.slow", "edited\n")
	if background {
		writeFile(t, b.dir, "background", "")
	}
	return sgFixture{dir: dir, store: store, req: requestFor(t, store, before.ID, WholeTree()), b: b, root: root}
}

func (f sgFixture) path(name string) string { return filepath.Join(f.b.dir, name) }

func (f sgFixture) release(t *testing.T, name string) {
	t.Helper()
	if err := os.WriteFile(f.path(name), nil, 0o644); err != nil {
		t.Fatal(err)
	}
}

func (f sgFixture) signalsReceived() string {
	data, _ := os.ReadFile(f.path("signals"))
	return string(data)
}

// Git removes the old file before it runs the smudge filter, so the path is
// empty or absent while the write waits.
func (f sgFixture) assertNotYetWritten(t *testing.T) {
	t.Helper()
	if got, _ := os.ReadFile(filepath.Join(f.dir, "x.slow")); string(got) == "content\n" {
		t.Fatal("x.slow already holds the snapshot's content while the filter waits")
	}
}

func (f sgFixture) assertFile(t *testing.T, want string) {
	t.Helper()
	if got, _ := os.ReadFile(filepath.Join(f.dir, "x.slow")); string(got) != want {
		t.Fatalf("x.slow holds %q, want %q", got, want)
	}
}

type sgCore struct {
	t      *testing.T
	f      sgFixture
	cmd    *exec.Cmd
	pid    int
	report string
	stderr string
	done   chan struct{}
}

func sgStartCore(t *testing.T, f sgFixture, term *ptytest.Terminal, opts ...string) *sgCore {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	c := &sgCore{t: t, f: f, report: f.path("report"), stderr: f.path("core-stderr"), done: make(chan struct{})}
	args := []string{sgCoreArg, f.dir, c.report, f.req.Snapshot, f.req.Backup, f.req.CurrentTree, f.req.ResultTree}
	c.cmd = exec.Command(self, append(args, opts...)...)
	if term != nil {
		if err := term.Start(c.cmd, ptytest.AllStreams); err != nil {
			t.Fatal(err)
		}
	} else {
		errFile, err := os.Create(c.stderr)
		if err != nil {
			t.Fatal(err)
		}
		defer errFile.Close()
		c.cmd.Stderr = errFile
		c.cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		if err := c.cmd.Start(); err != nil {
			t.Fatal(err)
		}
	}
	c.pid = c.cmd.Process.Pid
	go func() {
		_ = c.cmd.Wait()
		close(c.done)
	}()
	t.Cleanup(func() {
		select {
		case <-c.done:
		default:
			_ = syscall.Kill(-c.pid, syscall.SIGKILL)
			<-c.done
		}
	})
	return c
}

func (c *sgCore) lines() []string {
	data, _ := os.ReadFile(c.report)
	return strings.Split(strings.TrimSpace(string(data)), "\n")
}

func (c *sgCore) waitLine(prefix string) string {
	c.t.Helper()
	var found string
	sgPoll(c.t, "report line "+prefix, c.done, func() bool {
		for _, line := range c.lines() {
			if strings.HasPrefix(line, prefix) {
				found = line
				return true
			}
		}
		return false
	})
	return found
}

type sgDiscard struct {
	stage RestoreStage
	pgid  int
}

func (c *sgCore) discards() []sgDiscard {
	var got []sgDiscard
	for _, line := range c.lines() {
		var stage string
		var pgid int
		if n, _ := fmt.Sscanf(line, "discarded %s %d", &stage, &pgid); n == 2 {
			got = append(got, sgDiscard{RestoreStage(stage), pgid})
		}
	}
	return got
}

func (c *sgCore) waitDiscards(n int) []sgDiscard {
	c.t.Helper()
	sgPoll(c.t, fmt.Sprintf("%d discarded signals", n), c.done, func() bool { return len(c.discards()) >= n })
	return c.discards()
}

func (c *sgCore) waitResult() RestoreResult {
	c.t.Helper()
	line := c.waitLine("result ")
	var result RestoreResult
	if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "result ")), &result); err != nil {
		c.t.Fatalf("the core's answer %q: %v", line, err)
	}
	return result
}

func (c *sgCore) alive() bool {
	select {
	case <-c.done:
		return false
	default:
		return true
	}
}

func (c *sgCore) waitExit() {
	c.t.Helper()
	select {
	case <-c.done:
	case <-time.After(sgDeadline):
		c.t.Fatalf("the core did not exit; report %q", c.lines())
	}
}

func (c *sgCore) assertCleanExit() {
	c.t.Helper()
	c.waitExit()
	if !c.cmd.ProcessState.Success() {
		stderr, _ := os.ReadFile(c.stderr)
		c.t.Fatalf("the core ended with %s; stderr %q; report %q", c.cmd.ProcessState, stderr, c.lines())
	}
}

func (c *sgCore) writeGroup() int {
	c.t.Helper()
	sgPoll(c.t, "the filter's start", c.done, func() bool { return sgExists(c.f.b.started) })
	var group int
	sgPoll(c.t, "a write line in the lock file", c.done, func() bool {
		role, id := sgLockLine(c.f.store)
		group = id
		return role == "write"
	})
	c.t.Cleanup(func() {
		if syscall.Kill(group, 0) == nil {
			_ = syscall.Kill(-group, syscall.SIGKILL)
		}
	})
	if got := sgReadInt(c.f.path("smudge-pgid")); got != group {
		c.t.Fatalf("the lock line names group %d, the filter runs in group %d", group, got)
	}
	if group == c.pid {
		c.t.Fatalf("the write runs in the core's own group %d", group)
	}
	return group
}

func (c *sgCore) assertApplied(result RestoreResult) {
	c.t.Helper()
	if result.Outcome != OutcomeApplied || result.AfterTree != c.f.req.ResultTree || result.Error != "" || len(result.AtTarget) != 1 || result.AtTarget[0] != "x.slow" {
		c.t.Fatalf("outcome %s, after %s, error %q, at target %v; want applied at %s", result.Outcome, result.AfterTree, result.Error, result.AtTarget, c.f.req.ResultTree)
	}
}

func sgFinish(t *testing.T, f sgFixture, c *sgCore, wantDiscards int) {
	t.Helper()
	c.assertCleanExit()
	if got := len(c.discards()); got != wantDiscards {
		t.Fatalf("%d signals discarded, want %d: %v", got, wantDiscards, c.discards())
	}
	if got := f.signalsReceived(); got != "" {
		t.Fatalf("the filter received signals that went to the core: %q", got)
	}
	f.assertFile(t, "content\n")
	assertEmpty(t, f.root, "a restore")
	assertLockFree(t, f.store)
}

var sgStopSignals = []struct {
	name string
	sig  syscall.Signal
}{
	{"SIGINT", syscall.SIGINT},
	{"SIGTERM", syscall.SIGTERM},
	{"SIGHUP", syscall.SIGHUP},
	{"SIGQUIT", syscall.SIGQUIT},
}

func TestRestoreStopSignalsToTheCoresGroupEndInApplied(t *testing.T) {
	for _, s := range sgStopSignals {
		t.Run(s.name, func(t *testing.T) {
			f := sgNewFixture(t, false)
			c := sgStartCore(t, f, nil)
			group := c.writeGroup()

			if err := syscall.Kill(-c.pid, s.sig); err != nil {
				t.Fatal(err)
			}
			got := c.waitDiscards(1)
			if got[0] != (sgDiscard{StageWrite, group}) {
				t.Fatalf("discarded %v, want the write's group %d", got[0], group)
			}
			if !c.alive() {
				t.Fatal("the core ended on a discarded signal")
			}
			f.assertNotYetWritten(t)

			f.release(t, "release")
			c.assertApplied(c.waitResult())
			sgFinish(t, f, c, 1)
		})
	}

	t.Run("all four in turn", func(t *testing.T) {
		f := sgNewFixture(t, false)
		c := sgStartCore(t, f, nil)
		group := c.writeGroup()

		for i, s := range sgStopSignals {
			if err := syscall.Kill(-c.pid, s.sig); err != nil {
				t.Fatal(err)
			}
			if got := c.waitDiscards(i + 1); got[i] != (sgDiscard{StageWrite, group}) {
				t.Fatalf("%s discarded %v, want the write's group %d", s.name, got[i], group)
			}
		}
		f.release(t, "release")
		c.assertApplied(c.waitResult())
		sgFinish(t, f, c, 4)
	})
}

func TestRestoreTerminalInterruptEndsInApplied(t *testing.T) {
	f := sgNewFixture(t, false)
	term, err := ptytest.Open()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = term.Close() })
	c := sgStartCore(t, f, term)
	group := c.writeGroup()

	for i := 1; i <= 2; i++ {
		if err := term.Interrupt(); err != nil {
			t.Fatal(err)
		}
		if got := c.waitDiscards(i); got[i-1] != (sgDiscard{StageWrite, group}) {
			t.Fatalf("^C %d discarded %v, want the write's group %d", i, got[i-1], group)
		}
	}
	if !c.alive() {
		t.Fatal("the core ended on a ^C")
	}
	f.release(t, "release")
	c.assertApplied(c.waitResult())
	sgFinish(t, f, c, 2)
}

func TestRestoreDiscardsSignalsWithTheStageAndGroupOfTheMoment(t *testing.T) {
	f := sgNewFixture(t, false)
	c := sgStartCore(t, f, nil, "block-clean="+f.path("clean-block"))
	write := c.writeGroup()

	if err := syscall.Kill(-c.pid, syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	if got := c.waitDiscards(1); got[0] != (sgDiscard{StageWrite, write}) {
		t.Fatalf("discarded %v, want the write's group %d", got[0], write)
	}

	f.release(t, "release")
	sgPoll(t, "the clean filter of the step-11 capture", c.done, func() bool { return sgExists(f.path("clean-started")) })
	check := sgReadInt(f.path("clean-pgid"))
	sgPoll(t, "a check line that names the capture command's group", c.done, func() bool {
		role, id := sgLockLine(f.store)
		return role == "check" && id == check
	})
	if check == write || check == c.pid {
		t.Fatalf("the check group %d is the write's %d or the core's %d", check, write, c.pid)
	}

	if err := syscall.Kill(-c.pid, syscall.SIGINT); err != nil {
		t.Fatal(err)
	}
	if got := c.waitDiscards(2); got[1] != (sgDiscard{StageCheck, check}) {
		t.Fatalf("discarded %v, want the check command's group %d", got[1], check)
	}
	if !c.alive() {
		t.Fatal("the core ended on a discarded signal")
	}

	f.release(t, "clean-release")
	c.assertApplied(c.waitResult())
	sgFinish(t, f, c, 2)
}

func TestRestoreDiscardsAStopSignalUntilTheCallerHasAnswered(t *testing.T) {
	for _, s := range sgStopSignals {
		t.Run(s.name, func(t *testing.T) {
			f := sgNewFixture(t, false)
			c := sgStartCore(t, f, nil, "hold-answer="+f.path("answer-release"))
			c.writeGroup()
			f.release(t, "release")
			c.waitLine("answering")

			if err := syscall.Kill(-c.pid, s.sig); err != nil {
				t.Fatal(err)
			}
			got := c.waitDiscards(1)
			if got[0].stage != StageCheck || got[0].pgid <= 0 || got[0].pgid == c.pid {
				t.Fatalf("discarded %v, want the stage of the step-11 capture and a group of its own", got[0])
			}
			if !c.alive() {
				t.Fatalf("the core ended on a %s that came after Restore handed back the result", s.name)
			}

			f.release(t, "answer-release")
			c.assertApplied(c.waitResult())
			sgFinish(t, f, c, 1)
		})
	}
}

func TestRestoreASignalBeforeTheCatchIsNotDiscarded(t *testing.T) {
	for _, s := range sgStopSignals {
		t.Run(s.name+" ends the process", func(t *testing.T) {
			f := sgNewFixture(t, false)
			c := sgStartCore(t, f, nil, "pause=1")
			c.waitLine("paused")

			if err := syscall.Kill(c.pid, s.sig); err != nil {
				t.Fatal(err)
			}
			c.waitExit()

			state := c.cmd.ProcessState
			if state.Success() {
				t.Fatal("the core survived a signal before the catch")
			}
			if status := state.Sys().(syscall.WaitStatus); s.sig != syscall.SIGQUIT && (!status.Signaled() || status.Signal() != s.sig) {
				t.Fatalf("the core ended with %s, want death by %s", state, s.name)
			}
			if got := c.discards(); len(got) != 0 {
				t.Fatalf("a signal before the catch was discarded: %v", got)
			}
			for _, line := range c.lines() {
				if strings.HasPrefix(line, "result ") {
					t.Fatalf("a core that ended before the write answered: %s", line)
				}
			}
			f.assertFile(t, "edited\n")
			assertLockFree(t, f.store)
		})
	}

	t.Run("SIGTERM cancels a request context that is notified of it", func(t *testing.T) {
		f := sgNewFixture(t, false)
		c := sgStartCore(t, f, nil, "pause=1", "notify=1")
		c.waitLine("paused")

		if err := syscall.Kill(c.pid, syscall.SIGTERM); err != nil {
			t.Fatal(err)
		}
		line := c.waitLine("error ")
		if want := "error restore cancelled before the write canceled=true"; line != want {
			t.Fatalf("the core answered %q, want %q", line, want)
		}
		c.assertCleanExit()
		if got := c.discards(); len(got) != 0 {
			t.Fatalf("a signal before the catch was discarded: %v", got)
		}
		f.assertFile(t, "edited\n")
		assertEmpty(t, f.root, "a cancelled restore")
		assertLockFree(t, f.store)
	})
}

func TestRestoreSigkillOfTheCoresGroupLeavesGitRunningWithTheLockHeld(t *testing.T) {
	f := sgNewFixture(t, false)
	c := sgStartCore(t, f, nil)
	group := c.writeGroup()

	if err := syscall.Kill(-c.pid, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	c.waitExit()
	if status := c.cmd.ProcessState.Sys().(syscall.WaitStatus); !status.Signaled() || status.Signal() != syscall.SIGKILL {
		t.Fatalf("the core ended with %s, want death by SIGKILL", c.cmd.ProcessState)
	}

	busy := func() error {
		lock, err := f.store.lockRestore()
		if err == nil {
			_ = lock.release()
			return nil
		}
		if !errors.Is(err, ErrRestoreBusy) {
			t.Fatalf("lockRestore: %v, want ErrRestoreBusy", err)
		}
		if want := fmt.Sprintf(": write %d", group); !strings.HasSuffix(err.Error(), want) {
			t.Fatalf("lockRestore: %v, want a message that ends in %q", err, want)
		}
		return err
	}
	if busy() == nil {
		t.Fatal("the lock was free while Git still ran")
	}
	if err := syscall.Kill(group, 0); err != nil {
		t.Fatalf("Git is gone after the core died: %v", err)
	}
	f.assertNotYetWritten(t)
	if busy() == nil {
		t.Fatal("the lock was free while Git still ran")
	}

	f.release(t, "release")
	sgPoll(t, "the lock to end with Git", nil, func() bool { return busy() == nil })
	f.assertFile(t, "content\n")
	if err := syscall.Kill(group, 0); !errors.Is(err, syscall.ESRCH) {
		t.Fatalf("the lock ended while Git ran: %v", err)
	}
	if got := f.signalsReceived(); got != "" {
		t.Fatalf("the filter received signals: %q", got)
	}
	entries, err := os.ReadDir(f.root)
	if err != nil || len(entries) != 1 {
		t.Fatalf("scratch root holds %v, %v; want the dead core's scratch directory", entries, err)
	}
}

func TestRestoreSigtermToGitsGroupEndsInStopped(t *testing.T) {
	f := sgNewFixture(t, false)
	c := sgStartCore(t, f, nil)
	group := c.writeGroup()

	if err := syscall.Kill(-group, syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	result := c.waitResult()

	if result.Outcome != OutcomeStopped || result.AfterTree == "" || result.AfterTree == f.req.ResultTree {
		t.Fatalf("outcome %s, after %s; want stopped away from %s", result.Outcome, result.AfterTree, f.req.ResultTree)
	}
	if want := "git died from signal " + syscall.SIGTERM.String(); !strings.HasPrefix(result.Error, want) {
		t.Fatalf("error %q, want one that starts with %q", result.Error, want)
	}
	if len(result.AtNeither) != 1 || result.AtNeither[0] != "x.slow" || len(result.AtTarget)+len(result.AtCurrent)+len(result.Unplanned) != 0 {
		t.Fatalf("lists %v %v %v %v", result.AtTarget, result.AtCurrent, result.AtNeither, result.Unplanned)
	}
	if got := f.signalsReceived(); got != "TERM\n" {
		t.Fatalf("the filter's handler saw %q, want the one SIGTERM of Git's group", got)
	}
	if got := c.discards(); len(got) != 0 {
		t.Fatalf("a signal to Git's group reached the core: %v", got)
	}
	f.assertNotYetWritten(t)
	f.release(t, "release")
	c.assertCleanExit()
	assertEmpty(t, f.root, "a stopped restore")
	assertLockFree(t, f.store)
}

func TestRestoreABackgroundProcessFromAFilterDoesNotKeepTheLock(t *testing.T) {
	f := sgNewFixture(t, true)
	var sleepers []int
	t.Cleanup(func() {
		for _, pid := range sleepers {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
	})

	first := mustRestore(t, f.store, f.req)

	if first.Outcome != OutcomeApplied || first.AfterTree != f.req.ResultTree || first.Error != "" {
		t.Fatalf("outcome %s, after %s, error %q", first.Outcome, first.AfterTree, first.Error)
	}
	f.assertFile(t, "content\n")
	sleeper := sgReadInt(f.path("background-pid"))
	if sleeper == 0 {
		t.Fatal("the filter left no background process")
	}
	sleepers = append(sleepers, sleeper)
	if err := syscall.Kill(sleeper, 0); err != nil {
		t.Fatalf("the background process is gone: %v", err)
	}
	assertLockFree(t, f.store)

	writeFile(t, f.dir, "x.slow", "edited again\n")
	req := requestFor(t, f.store, f.req.Snapshot, WholeTree())
	second := mustRestore(t, f.store, req)

	if second.Outcome != OutcomeApplied || second.AfterTree != req.ResultTree || second.Error != "" {
		t.Fatalf("second restore: outcome %s, after %s, error %q", second.Outcome, second.AfterTree, second.Error)
	}
	f.assertFile(t, "content\n")
	if later := sgReadInt(f.path("background-pid")); later != 0 && later != sleeper {
		sleepers = append(sleepers, later)
	}
	if err := syscall.Kill(sleeper, 0); err != nil {
		t.Fatalf("the first background process is gone: %v", err)
	}
	assertLockFree(t, f.store)
	assertEmpty(t, f.root, "two restores")
}
