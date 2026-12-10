//go:build darwin || linux

package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"github.com/deneuv34/agent-snap/internal/snapshot"
)

func installWaitingRestoreFilter(t *testing.T, dir string, holdWrite, holdClean bool) (controlDir string) {
	t.Helper()
	controlDir = t.TempDir()
	script := fmt.Sprintf(`#!/bin/sh
D=%[1]q
wait_for() { while [ ! -e "$1" ] && kill -0 %[2]d 2>/dev/null; do sleep 0.05; done; }
case "$1" in
smudge)
  if [ -e "$D/hold-write" ]; then
    touch "$D/write-started"
    wait_for "$D/write-release"
  fi
  if [ -e "$D/arm-clean" ]; then
    touch "$D/clean-block"
  fi
  cat ;;
clean)
  if [ -e "$D/clean-block" ]; then
    touch "$D/clean-started"
    wait_for "$D/clean-release"
  fi
  cat ;;
esac
`, controlDir, os.Getpid())
	filterPath := filepath.Join(controlDir, "filter.sh")
	if err := os.WriteFile(filterPath, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	gitRun(t, dir, "config", "filter.hold.smudge", fmt.Sprintf("sh %q smudge", filterPath))
	gitRun(t, dir, "config", "filter.hold.clean", fmt.Sprintf("sh %q clean", filterPath))
	gitRun(t, dir, "config", "filter.hold.required", "true")
	if holdWrite {
		if err := os.WriteFile(filepath.Join(controlDir, "hold-write"), nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if holdClean {
		if err := os.WriteFile(filepath.Join(controlDir, "arm-clean"), nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() {
		_ = os.WriteFile(filepath.Join(controlDir, "write-release"), nil, 0o644)
		_ = os.WriteFile(filepath.Join(controlDir, "clean-release"), nil, 0o644)
	})
	return controlDir
}

func TestCLIRestoreSignals(t *testing.T) {
	t.Run("interrupt at the prompt exits 4", func(t *testing.T) {
		f := newRestoreFixture(t)
		f.dirty(t)
		child := driveRestore(t, f.env(), f.before.ID, "--cwd", f.dir, "--all")

		_, backupID := child.prompt()
		if err := child.term.Interrupt(); err != nil {
			t.Fatal(err)
		}

		wantExit(t, child.exit(), 4)
		child.wantOutput("Nothing was written.")
		child.wantOutput(backupID)
		if got := f.readFile(t, "file.txt"); got != "edited-file\n" {
			t.Fatalf("working tree changed after interrupt at prompt: %q", got)
		}
	})

	t.Run("interrupt before the write exits 4", func(t *testing.T) {
		f := newRestoreFixture(t)
		f.dirty(t)
		child := driveRestore(t, f.env(restoreModeEnv+"=cancel-before-restore"), f.before.ID, "--cwd", f.dir, "--all")

		wantExit(t, child.confirm(), 4)
		child.wantOutput("restore cancelled before the write")
		child.wantOutput("Nothing was written.")
		if got := f.readFile(t, "file.txt"); got != "edited-file\n" {
			t.Fatalf("working tree changed after pre-write cancel: %q", got)
		}
	})

	t.Run("interrupt during the write prints stop command and ends in applied", func(t *testing.T) {
		f := newRestoreFixture(t)
		control := installWaitingRestoreFilter(t, f.dir, true, false)
		f.writeFile(t, ".gitattributes", "*.slow filter=hold\n")
		f.writeFile(t, "a.slow", "before-slow\n")
		gitRun(t, f.dir, "add", ".gitattributes", "a.slow")
		gitRun(t, f.dir, "commit", "-m", "filtered file")
		snap, err := f.store.Create(context.Background(), "filtered baseline", snapshot.Origin{Source: "test"})
		if err != nil {
			t.Fatal(err)
		}
		f.writeFile(t, "a.slow", "edited-slow\n")

		child := driveRestore(t, f.env(), snap.ID, "--cwd", f.dir, "--all")
		code, _ := child.prompt()
		child.typeLine(code + "\n")

		var writePGID int
		waitForCondition(t, "write filter start and lock line", child.done, func() bool {
			if !fileExists(filepath.Join(control, "write-started")) {
				return false
			}
			role, pgid := f.readLockLine()
			if role == "write" && pgid > 0 {
				writePGID = pgid
				return true
			}
			return false
		})

		if err := child.term.Interrupt(); err != nil {
			t.Fatal(err)
		}
		child.wantOutput("does not stop the write")
		child.wantOutput(fmt.Sprintf("kill -TERM -%d", writePGID))

		if err := os.WriteFile(filepath.Join(control, "write-release"), nil, 0o644); err != nil {
			t.Fatal(err)
		}
		wantExit(t, child.exit(), 0)

		res := child.result()
		if res.Outcome != snapshot.OutcomeApplied || res.AfterTree != res.ResultTree {
			t.Fatalf("unexpected result after write interrupt: %+v", res)
		}
		if got := f.readFile(t, "a.slow"); got != "before-slow\n" {
			t.Fatalf("a.slow = %q, want before-slow", got)
		}
		f.assertLockFree(t)
	})

	t.Run("interrupt during the step-11 capture prints check message and ends in applied", func(t *testing.T) {
		f := newRestoreFixture(t)
		control := installWaitingRestoreFilter(t, f.dir, false, true)
		f.writeFile(t, ".gitattributes", "*.slow filter=hold\n")
		f.writeFile(t, "a.slow", "before-slow\n")
		gitRun(t, f.dir, "add", ".gitattributes", "a.slow")
		gitRun(t, f.dir, "commit", "-m", "filtered file")
		snap, err := f.store.Create(context.Background(), "filtered baseline", snapshot.Origin{Source: "test"})
		if err != nil {
			t.Fatal(err)
		}
		f.writeFile(t, "a.slow", "edited-slow\n")

		child := driveRestore(t, f.env(), snap.ID, "--cwd", f.dir, "--all")
		code, _ := child.prompt()
		child.typeLine(code + "\n")

		var checkPGID int
		waitForCondition(t, "step-11 capture filter start and lock line", child.done, func() bool {
			if !fileExists(filepath.Join(control, "clean-started")) {
				return false
			}
			role, pgid := f.readLockLine()
			if role == "check" && pgid > 0 {
				checkPGID = pgid
				return true
			}
			return false
		})

		if err := child.term.Interrupt(); err != nil {
			t.Fatal(err)
		}
		child.wantOutput("write has ended")
		child.wantOutput("unknown")
		child.wantOutput(fmt.Sprintf("kill -TERM -%d", checkPGID))

		if err := os.WriteFile(filepath.Join(control, "clean-release"), nil, 0o644); err != nil {
			t.Fatal(err)
		}
		wantExit(t, child.exit(), 0)

		res := child.result()
		if res.Outcome != snapshot.OutcomeApplied || res.AfterTree != res.ResultTree {
			t.Fatalf("unexpected result after check interrupt: %+v", res)
		}
		if got := f.readFile(t, "a.slow"); got != "before-slow\n" {
			t.Fatalf("a.slow = %q, want before-slow", got)
		}
		f.assertLockFree(t)
	})

	t.Run("restore exits by its outcome when the terminal hangs up", func(t *testing.T) {
		t.Run("applied exits 0", func(t *testing.T) {
			f := newRestoreFixture(t)
			control := installWaitingRestoreFilter(t, f.dir, true, false)
			f.writeFile(t, ".gitattributes", "*.slow filter=hold\n")
			f.writeFile(t, "a.slow", "before-slow\n")
			gitRun(t, f.dir, "add", ".gitattributes", "a.slow")
			gitRun(t, f.dir, "commit", "-m", "filtered file")
			snap, err := f.store.Create(context.Background(), "hangup applied", snapshot.Origin{Source: "test"})
			if err != nil {
				t.Fatal(err)
			}
			detail, err := f.store.Get(context.Background(), snap.ID)
			if err != nil {
				t.Fatal(err)
			}
			f.writeFile(t, "a.slow", "edited-slow\n")

			child := driveRestore(t, f.env(), snap.ID, "--cwd", f.dir, "--all")
			code, _ := child.prompt()
			child.typeLine(code + "\n")

			waitForCondition(t, "write filter start", child.done, func() bool {
				return fileExists(filepath.Join(control, "write-started"))
			})
			if err := child.term.HangUp(); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(control, "write-release"), nil, 0o644); err != nil {
				t.Fatal(err)
			}

			wantExit(t, child.exit(), 0)
			if got := f.captureTree(t); got != detail.Tree {
				t.Fatalf("after hangup tree = %s, want result_tree %s", got, detail.Tree)
			}
			if got := f.readFile(t, "a.slow"); got != "before-slow\n" {
				t.Fatalf("a.slow = %q, want before-slow", got)
			}
			f.assertLockFree(t)
		})

		t.Run("stopped on read-only directory exits 3", func(t *testing.T) {
			if os.Geteuid() == 0 {
				t.Skip("root writes to a read-only directory")
			}
			f := newRestoreFixture(t)
			control := installWaitingRestoreFilter(t, f.dir, true, false)
			f.writeFile(t, ".gitattributes", "*.slow filter=hold\n")
			f.writeFile(t, "a.slow", "before-slow\n")
			f.writeFile(t, "zz/blocked.txt", "before-blocked\n")
			gitRun(t, f.dir, "add", ".gitattributes", "a.slow", "zz/blocked.txt")
			gitRun(t, f.dir, "commit", "-m", "filtered and locked")
			snap, err := f.store.Create(context.Background(), "hangup stopped", snapshot.Origin{Source: "test"})
			if err != nil {
				t.Fatal(err)
			}
			f.writeFile(t, "a.slow", "edited-slow\n")
			f.writeFile(t, "zz/blocked.txt", "edited-blocked\n")
			roDir := filepath.Join(f.dir, "zz")
			if err := os.Chmod(roDir, 0o555); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Chmod(roDir, 0o755) })

			child := driveRestore(t, f.env(), snap.ID, "--cwd", f.dir, "--all")
			code, _ := child.prompt()
			child.typeLine(code + "\n")

			waitForCondition(t, "write filter start", child.done, func() bool {
				return fileExists(filepath.Join(control, "write-started"))
			})
			if err := child.term.HangUp(); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(control, "write-release"), nil, 0o644); err != nil {
				t.Fatal(err)
			}

			wantExit(t, child.exit(), 3)
			f.assertLockFree(t)
		})
	})
}
