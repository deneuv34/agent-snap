//go:build darwin || linux

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

const (
	delays         = 30
	runsPerDelay   = 10
	maxDelayMicros = 300
	bigNamespace   = 5000
)

func dropNeverDeclinesAfterGitStarted(t *testing.T) {
	var dropped, declined atomic.Int32
	t.Cleanup(func() { t.Logf("%d runs dropped the namespace and %d declined", dropped.Load(), declined.Load()) })
	for step := range delays {
		micros := step * maxDelayMicros / (delays - 1)
		t.Run(fmt.Sprintf("%dus", micros), func(t *testing.T) {
			t.Parallel()
			for run := range runsPerDelay {
				t.Run(fmt.Sprint(run+1), func(t *testing.T) {
					f, home := newDropFixture(t, 1), newDropHome(t)
					before := f.refs(t)
					child := driveDrop(t, home.env(fmt.Sprintf("%s=signal-before-git:%d", dropModeEnv, micros)), f.args()...)

					switch exit := child.confirm(); exit {
					case 0:
						dropped.Add(1)
						if got := f.namespaceRefs(t); got != "" {
							t.Fatalf("exit 0 left refs:\n%s", got)
						}
					case 4:
						declined.Add(1)
						wantRefs(t, f, before)
					default:
						t.Fatalf("exit %d, want 0 or 4; output %q", exit, child.term.Output())
					}
				})
			}
		})
	}
}

func dropSurvivesSignalsAfterGitTookItsFirstLock(t *testing.T) {
	for run := range 5 {
		t.Run(fmt.Sprint(run+1), func(t *testing.T) {
			t.Parallel()
			f, home := newDropFixture(t, 1), newDropHome(t)
			f.plantItems(t, bigNamespace)
			child := driveDrop(t, home.env(), f.args()...)

			child.typeLine(child.prompt() + "\n")
			waitForLock(t, f)
			child.signalGroup(syscall.SIGINT)
			child.signalGroup(syscall.SIGHUP)

			wantExit(t, child.exit(), 0)
			if got := f.namespaceRefs(t); got != "" {
				t.Fatalf("the namespace still holds refs:\n%.2000s", got)
			}
			if result := child.result(); result.Totals.Listed != bigNamespace+2 || result.Totals.Absent != bigNamespace+2 {
				t.Fatalf("totals %+v", result.Totals)
			}
		})
	}
}

// Git inherited the restore lock's descriptor and files for its streams, so it
// holds the lock until it exits and finishes the transaction.
func dropFinishesWhenTheCLIIsKilled(t *testing.T) {
	f, home := newDropFixture(t, 1), newDropHome(t)
	f.plantItems(t, bigNamespace)
	child := driveDrop(t, home.env(), f.args()...)

	child.typeLine(child.prompt() + "\n")
	waitForLock(t, f)
	if err := child.cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	wantExit(t, child.exit(), -1)

	lock := filepath.Join(f.dir, ".git", "agent-snap-restore.lock")
	if err := tryRestoreLock(lock); err == nil {
		t.Fatal("the restore lock was free while Git ran")
	}
	deadline := time.Now().Add(dropChildWait)
	for tryRestoreLock(lock) != nil {
		if time.Now().After(deadline) {
			t.Fatal("the restore lock stayed held")
		}
		time.Sleep(time.Millisecond)
	}
	if got := f.namespaceRefs(t); got != "" {
		t.Fatalf("the namespace still holds refs:\n%.2000s", got)
	}
	if files := home.recordFiles(t); len(files) != 1 {
		t.Fatalf("records %v", files)
	}
}

func tryRestoreLock(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
}
