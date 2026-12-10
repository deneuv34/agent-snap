//go:build darwin || linux

package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"github.com/deneuv34/agent-snap/internal/ptytest"
	"github.com/deneuv34/agent-snap/internal/snapshot"
)

func TestCLIRestore(t *testing.T) {
	for _, c := range []struct {
		name string
		test func(*testing.T)
	}{
		{"restore refuses without a terminal", restoreRefusesWithoutATerminal},
		{"restore refuses an unusable lock file before the plan", restoreRefusesAnUnusableLockFileBeforeThePlan},
		{"restore declines a wrong code", restoreDeclinesLine("000000\n")},
		{"restore declines an empty line", restoreDeclinesLine("\n")},
		{"restore declines the end of input", restoreDeclinesLine("\x04")},
		{"restore declines a code followed by a space", restoreDeclinesLine(fixedCode + " \n")},
		{"restore declines the backup IDs last six hex digits", restoreDeclinesBackupIDSuffix},
		{"restore codes differ between runs", restoreCodesDifferBetweenRuns},
		{"restore applies whole tree and scoped paths", restoreAppliesWholeTreeAndScopedPaths},
		{"already_applied exits 0", restoreAlreadyAppliedExitsZero},
		{"restore refuses a blocked plan with no backup", restoreRefusesBlockedPlanWithNoBackup},
		{"restore refuses a stale later page with no backup", restoreRefusesStaleLaterPageWithNoBackup},
		{"restore refuses when backup tree differs from plan", restoreRefusesWhenBackupTreeDiffers},
		{"restore refuses when working tree changes during the prompt", restoreRefusesWhenTreeChangesDuringPrompt},
		{"restore refuses when another restore holds the lock", restoreRefusesWhenLockHeld},
		{"restore exits one for an unknown snapshot and non-repo", restoreExitsOneForErrorsBeforeWrite},
		{"stopped and unknown name both next steps", restoreStoppedAndUnknownNameBothNextSteps},
	} {
		t.Run(c.name, c.test)
	}
}

func wantRestoreTerminalRefusal(t *testing.T, output string) {
	t.Helper()
	if !strings.Contains(output, "needs a terminal") || !strings.Contains(output, "Nothing was written.") || strings.Contains(output, "Code:") {
		t.Fatalf("not the refusal for a missing terminal: %q", output)
	}
}

func restoreRefusesWithoutATerminal(t *testing.T) {
	t.Run("no terminal", func(t *testing.T) {
		f := newRestoreFixture(t)
		f.dirty(t)
		beforeSnaps := len(f.snapshots(t))
		exe, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		var stdout, stderr bytes.Buffer
		cmd := exec.Command(exe, "restore", f.before.ID, "--cwd", f.dir, "--all")
		cmd.Env, cmd.Stdout, cmd.Stderr = f.env(), &stdout, &stderr
		cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}

		err = cmd.Run()

		var exit *exec.ExitError
		if !errors.As(err, &exit) || exit.ExitCode() != 4 || stdout.Len() != 0 {
			t.Fatalf("exit %v, stdout %q, stderr %q", err, stdout.String(), stderr.String())
		}
		wantRestoreTerminalRefusal(t, stderr.String())
		if got := len(f.snapshots(t)); got != beforeSnaps {
			t.Fatalf("created backup without terminal: snapshots %d, want %d", got, beforeSnaps)
		}
		if got := f.readFile(t, "file.txt"); got != "edited-file\n" {
			t.Fatalf("working tree changed: %q", got)
		}
	})

	pipes := []struct {
		stream  string
		on      ptytest.Streams
		pipeTo  func(*exec.Cmd, *bytes.Buffer)
		onTheTT bool
	}{
		{"standard input", ptytest.Stdout | ptytest.Stderr, func(cmd *exec.Cmd, _ *bytes.Buffer) { cmd.Stdin = strings.NewReader("") }, true},
		{"standard output", ptytest.Stdin | ptytest.Stderr, func(cmd *exec.Cmd, b *bytes.Buffer) { cmd.Stdout = b }, true},
		{"standard error", ptytest.Stdin | ptytest.Stdout, func(cmd *exec.Cmd, b *bytes.Buffer) { cmd.Stderr = b }, false},
	}
	for _, c := range pipes {
		t.Run(c.stream+" a pipe", func(t *testing.T) {
			f := newRestoreFixture(t)
			f.dirty(t)
			beforeSnaps := len(f.snapshots(t))
			var piped bytes.Buffer
			child := startRestore(t, f.env(), c.on, func(cmd *exec.Cmd) { c.pipeTo(cmd, &piped) }, f.before.ID, "--cwd", f.dir, "--all")

			wantExit(t, child.exit(), 4)

			if c.onTheTT {
				child.wantOutput("Nothing was written.")
				wantRestoreTerminalRefusal(t, child.term.Output())
			} else {
				wantRestoreTerminalRefusal(t, piped.String())
			}
			if got := len(f.snapshots(t)); got != beforeSnaps {
				t.Fatalf("created backup with %s a pipe: snapshots %d, want %d", c.stream, got, beforeSnaps)
			}
		})
	}
}

func restoreRefusesAnUnusableLockFileBeforeThePlan(t *testing.T) {
	f := newRestoreFixture(t)
	f.dirty(t)
	beforeSnaps := len(f.snapshots(t))
	if err := syscall.Mkfifo(f.lockPath(), 0o600); err != nil {
		t.Fatal(err)
	}

	missingID := f.before.ID[:len(f.before.ID)-12] + "000000000000"
	child := driveRestore(t, f.env(), missingID, "--cwd", f.dir, "--all")
	wantExit(t, child.exit(), 1)
	child.wantOutput("restore lock")
	child.wantNoOutput("snapshot not found")
	child.wantNoOutput("Code:")
	if got := len(f.snapshots(t)); got != beforeSnaps {
		t.Fatalf("created backup despite unusable lock: %d vs %d", got, beforeSnaps)
	}

	child2 := driveRestore(t, f.env(), f.before.ID, "--cwd", f.dir, "--all")
	wantExit(t, child2.exit(), 1)
	child2.wantOutput("restore lock")
	child2.wantNoOutput("Code:")
	if got := len(f.snapshots(t)); got != beforeSnaps {
		t.Fatalf("created backup despite unusable lock: %d vs %d", got, beforeSnaps)
	}
}

func restoreDeclinesLine(line string) func(*testing.T) {
	return func(t *testing.T) {
		f := newRestoreFixture(t)
		f.dirty(t)
		child := driveRestore(t, f.env(restoreCodeEnv+"="+fixedCode), f.before.ID, "--cwd", f.dir, "--all")

		_, backupID := child.prompt()
		child.typeLine(line)

		wantExit(t, child.exit(), 4)
		child.wantOutput("Nothing was written.")
		child.wantOutput(backupID)
		if got := f.readFile(t, "file.txt"); got != "edited-file\n" {
			t.Fatalf("working tree changed on decline: %q", got)
		}
		if _, err := f.store.Get(context.Background(), backupID); err != nil {
			t.Fatalf("backup %s missing from timeline after decline: %v", backupID, err)
		}
	}
}

func restoreDeclinesBackupIDSuffix(t *testing.T) {
	f := newRestoreFixture(t)
	f.dirty(t)
	cur, err := f.store.Create(context.Background(), "pre-dirty", snapshot.Origin{Source: "test"})
	if err != nil {
		t.Fatal(err)
	}
	suffix := cur.ID[len(cur.ID)-6:]
	code := fixedCode
	if suffix == code {
		code = "d4e5f6"
	}

	child := driveRestore(t, f.env(restoreCodeEnv+"="+code), f.before.ID, "--cwd", f.dir, "--all")
	gotCode, backupID := child.prompt()
	if gotCode != code || backupID != cur.ID {
		t.Fatalf("prompt got code=%q backup=%q, want code=%q backup=%q", gotCode, backupID, code, cur.ID)
	}
	child.typeLine(suffix + "\n")

	wantExit(t, child.exit(), 4)
	child.wantOutput("Nothing was written.")
	if got := f.readFile(t, "file.txt"); got != "edited-file\n" {
		t.Fatalf("working tree changed when typing backup suffix instead of random code: %q", got)
	}
}

func restoreCodesDifferBetweenRuns(t *testing.T) {
	f := newRestoreFixture(t)
	f.dirty(t)
	var codes []string
	for range 2 {
		child := driveRestore(t, f.env(), f.before.ID, "--cwd", f.dir, "--all")
		code, _ := child.prompt()
		if !codeInPrompt.MatchString(code) {
			t.Fatalf("invalid code format %q", code)
		}
		codes = append(codes, code)
		child.typeLine("\n")
		wantExit(t, child.exit(), 4)
	}
	if codes[0] == codes[1] {
		t.Fatalf("two prompts printed the same random code %q", codes[0])
	}
}

func restoreAppliesWholeTreeAndScopedPaths(t *testing.T) {
	t.Run("scoped --path", func(t *testing.T) {
		f := newRestoreFixture(t)
		headBefore := gitRun(t, f.dir, "rev-parse", "HEAD")
		indexBefore := gitRun(t, f.dir, "write-tree")
		f.dirty(t)

		child := driveRestore(t, f.env(), f.before.ID, "--cwd", f.dir, "--path", "src")
		wantExit(t, child.confirm(), 0)

		res := child.result()
		if res.Outcome != snapshot.OutcomeApplied || res.Snapshot.ID != f.before.ID || strings.Join(res.Paths, ",") != "src" {
			t.Fatalf("unexpected scoped result: %+v", res)
		}
		if got := f.readFile(t, "src/app.txt"); got != "original-app\n" {
			t.Fatalf("src/app.txt = %q, want original-app", got)
		}
		if fileExists(filepath.Join(f.dir, "src", "extra.txt")) {
			t.Fatal("src/extra.txt was not deleted by scoped restore")
		}
		if got := f.readFile(t, "file.txt"); got != "edited-file\n" {
			t.Fatalf("unscoped file.txt changed: %q", got)
		}
		if gitRun(t, f.dir, "rev-parse", "HEAD") != headBefore {
			t.Fatal("HEAD moved")
		}
		if gitRun(t, f.dir, "write-tree") != indexBefore {
			t.Fatal("real index changed")
		}
		backupDetail, err := f.store.Get(context.Background(), res.Backup.ID)
		if err != nil || backupDetail.Source != "restore-backup" || backupDetail.Host != "" {
			t.Fatalf("backup origin mismatch: %+v, %v", backupDetail, err)
		}
		assertNeverSaysNothingWritten(t, child.term.Output()[strings.Index(child.term.Output(), "Restored snapshot"):])
		f.assertLockFree(t)
	})

	t.Run("whole tree --all", func(t *testing.T) {
		f := newRestoreFixture(t)
		f.dirty(t)

		child := driveRestore(t, f.env(), f.before.ID, "--cwd", f.dir, "--all")
		wantExit(t, child.confirm(), 0)

		res := child.result()
		if res.Outcome != snapshot.OutcomeApplied || res.Paths != nil || res.AfterTree != res.ResultTree {
			t.Fatalf("unexpected whole-tree result: %+v", res)
		}
		if got := f.readFile(t, "file.txt"); got != "initial\n" {
			t.Fatalf("file.txt = %q, want initial", got)
		}
		if got := f.readFile(t, "src/app.txt"); got != "original-app\n" {
			t.Fatalf("src/app.txt = %q, want original-app", got)
		}
		f.assertLockFree(t)
	})
}

func restoreAlreadyAppliedExitsZero(t *testing.T) {
	f := newRestoreFixture(t)
	f.dirty(t)

	first := driveRestore(t, f.env(), f.before.ID, "--cwd", f.dir, "--all")
	wantExit(t, first.confirm(), 0)
	if res := first.result(); res.Outcome != snapshot.OutcomeApplied {
		t.Fatalf("first restore outcome = %q, want applied", res.Outcome)
	}

	second := driveRestore(t, f.env(), f.before.ID, "--cwd", f.dir, "--all")
	wantExit(t, second.confirm(), 0)
	res := second.result()
	if res.Outcome != snapshot.OutcomeAlreadyApplied || res.Totals.Planned != 0 || res.AfterTree != res.ResultTree {
		t.Fatalf("repeat restore result = %+v, want already_applied with 0 planned", res)
	}
	out := second.term.Output()
	summaryIdx := strings.Index(out, "Restore already applied")
	if summaryIdx < 0 {
		t.Fatalf("missing already_applied summary in output: %q", out)
	}
	assertNeverSaysNothingWritten(t, out[summaryIdx:])
	f.assertLockFree(t)
}

func restoreRefusesBlockedPlanWithNoBackup(t *testing.T) {
	t.Run("unmatched path", func(t *testing.T) {
		f := newRestoreFixture(t)
		f.dirty(t)
		beforeSnaps := len(f.snapshots(t))

		child := driveRestore(t, f.env(), f.before.ID, "--cwd", f.dir, "--path", "no-such-file.txt")
		wantExit(t, child.exit(), 4)
		child.wantOutput("not applicable")
		child.wantOutput("no-such-file.txt")
		child.wantOutput(restorePlanCommand(f.before.ID, []string{"no-such-file.txt"}, f.dir))
		child.wantNoOutput("Code:")
		if got := len(f.snapshots(t)); got != beforeSnaps {
			t.Fatalf("blocked plan created a backup: %d vs %d", got, beforeSnaps)
		}
	})

	t.Run("repository blocker", func(t *testing.T) {
		f := newRestoreFixture(t)
		f.dirty(t)
		beforeSnaps := len(f.snapshots(t))
		head := gitRun(t, f.dir, "rev-parse", "HEAD")
		if err := os.WriteFile(filepath.Join(f.dir, ".git", "MERGE_HEAD"), []byte(head+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}

		child := driveRestore(t, f.env(), f.before.ID, "--cwd", f.dir, "--all")
		wantExit(t, child.exit(), 4)
		child.wantOutput("operation_in_progress")
		child.wantOutput(restorePlanCommand(f.before.ID, nil, f.dir))
		child.wantNoOutput("Code:")
		if got := len(f.snapshots(t)); got != beforeSnaps {
			t.Fatalf("blocked plan created a backup: %d vs %d", got, beforeSnaps)
		}
	})
}

func restoreRefusesStaleLaterPageWithNoBackup(t *testing.T) {
	f := newRestoreFixture(t)
	for i := range 210 {
		f.writeFile(t, fmt.Sprintf("a%03d.txt", i), "v1\n")
	}
	gitRun(t, f.dir, "add", "-A")
	gitRun(t, f.dir, "commit", "-m", "many")
	snap, err := f.store.Create(context.Background(), "many", snapshot.Origin{Source: "test"})
	if err != nil {
		t.Fatal(err)
	}
	for i := range 210 {
		f.writeFile(t, fmt.Sprintf("a%03d.txt", i), "v2\n")
	}
	gitRun(t, f.dir, "add", "-A")
	gitRun(t, f.dir, "commit", "-m", "many v2")
	f.writeFile(t, "z-untracked.txt", "untracked\n")
	beforeSnaps := len(f.snapshots(t))

	mutatePath := filepath.Join(f.dir, "file.txt")
	child := driveRestore(t, f.env(restoreModeEnv+"=stale-later-page:"+mutatePath), snap.ID, "--cwd", f.dir, "--all")

	wantExit(t, child.exit(), 4)
	child.wantOutput("working tree changed since the plan")
	child.wantOutput("Nothing was written.")
	child.wantNoOutput("Code:")
	if got := len(f.snapshots(t)); got != beforeSnaps {
		t.Fatalf("stale later page created a backup: %d vs %d", got, beforeSnaps)
	}
}

func restoreRefusesWhenBackupTreeDiffers(t *testing.T) {
	f := newRestoreFixture(t)
	f.dirty(t)
	mutatePath := filepath.Join(f.dir, "file.txt")

	child := driveRestore(t, f.env(restoreModeEnv+"=change-before-backup:"+mutatePath), f.before.ID, "--cwd", f.dir, "--all")

	wantExit(t, child.exit(), 4)
	child.wantOutput("working tree changed since the plan")
	child.wantOutput("Nothing was written.")
	child.wantNoOutput("Code:")
}

func restoreRefusesWhenTreeChangesDuringPrompt(t *testing.T) {
	f := newRestoreFixture(t)
	f.dirty(t)
	child := driveRestore(t, f.env(), f.before.ID, "--cwd", f.dir, "--all")

	code, backupID := child.prompt()
	f.writeFile(t, "file.txt", "edited during prompt\n")
	child.typeLine(code + "\n")

	wantExit(t, child.exit(), 4)
	child.wantOutput("working tree changed since the plan")
	child.wantOutput("Nothing was written.")
	child.wantOutput(backupID)
	if got := f.readFile(t, "file.txt"); got != "edited during prompt\n" {
		t.Fatalf("edit made during prompt was lost: %q", got)
	}
}

func restoreRefusesWhenLockHeld(t *testing.T) {
	f := newRestoreFixture(t)
	f.dirty(t)
	lock, err := os.OpenFile(f.lockPath(), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		t.Fatal(err)
	}
	if err := lock.Truncate(0); err != nil {
		t.Fatal(err)
	}
	if _, err := lock.WriteAt([]byte("write 99999\n"), 0); err != nil {
		t.Fatal(err)
	}

	child := driveRestore(t, f.env(), f.before.ID, "--cwd", f.dir, "--all")
	wantExit(t, child.confirm(), 4)

	child.wantOutput("another restore is running in this worktree: write 99999")
	child.wantOutput("Nothing was written.")
	if got := f.readFile(t, "file.txt"); got != "edited-file\n" {
		t.Fatalf("working tree changed while lock held: %q", got)
	}
}

func restoreExitsOneForErrorsBeforeWrite(t *testing.T) {
	t.Run("unknown snapshot", func(t *testing.T) {
		f := newRestoreFixture(t)
		beforeSnaps := len(f.snapshots(t))
		missingID := f.before.ID[:len(f.before.ID)-12] + "000000000000"

		child := driveRestore(t, f.env(), missingID, "--cwd", f.dir, "--all")
		wantExit(t, child.exit(), 1)
		child.wantOutput("snapshot not found: " + missingID)
		child.wantNoOutput("Code:")
		if got := len(f.snapshots(t)); got != beforeSnaps {
			t.Fatalf("unknown snapshot created a backup: %d vs %d", got, beforeSnaps)
		}
	})

	t.Run("non-repository directory", func(t *testing.T) {
		dir := t.TempDir()
		child := driveRestore(t, append(os.Environ(), runAsMainEnv+"=1"), testSnapID, "--cwd", dir, "--all")
		wantExit(t, child.exit(), 1)
		child.wantOutput("find git repository")
		child.wantNoOutput("Code:")
	})
}

func restoreStoppedAndUnknownNameBothNextSteps(t *testing.T) {
	t.Run("stopped on read-only directory", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("root writes to a read-only directory")
		}
		f := newRestoreFixture(t)
		f.writeFile(t, "src/zz/locked.txt", "before-lock\n")
		gitRun(t, f.dir, "add", "src/zz/locked.txt")
		gitRun(t, f.dir, "commit", "-m", "add locked file")
		snap, err := f.store.Create(context.Background(), "with locked", snapshot.Origin{Source: "test"})
		if err != nil {
			t.Fatal(err)
		}
		f.writeFile(t, "src/app.txt", "modified-app\n")
		f.writeFile(t, "src/zz/locked.txt", "modified-locked\n")
		roDir := filepath.Join(f.dir, "src", "zz")
		if err := os.Chmod(roDir, 0o555); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(roDir, 0o755) })

		child := driveRestore(t, f.env(), snap.ID, "--cwd", f.dir, "--path", "src")
		wantExit(t, child.confirm(), 3)

		res := child.result()
		if res.Outcome != snapshot.OutcomeStopped || res.Error == "" {
			t.Fatalf("expected stopped with error, got %+v", res)
		}
		out := child.term.Output()
		summaryIdx := strings.Index(out, "Restore stopped part way")
		if summaryIdx < 0 {
			t.Fatalf("missing stopped summary:\n%s", out)
		}
		summary := out[summaryIdx:]
		assertNeverSaysNothingWritten(t, summary)
		assertNoRawControlBytes(t, summary)
		for _, want := range []string{
			res.Backup.ID,
			restorePlanCommand(snap.ID, []string{"src"}, f.dir),
			restoreApplyCommand(res.Backup.ID, []string{"src"}, f.dir),
			"Git error: " + quoteValue(res.Error),
		} {
			if !strings.Contains(summary, want) {
				t.Errorf("stopped summary lacks %q:\n%s", want, summary)
			}
		}
		f.assertLockFree(t)
	})

	t.Run("unknown from line-ending HEAD move", func(t *testing.T) {
		f := newRestoreFixture(t)
		gitRun(t, f.dir, "config", "core.autocrlf", "true")
		f.writeFile(t, "src/crlf.txt", "line1\r\nline2\r\n")
		gitRun(t, f.dir, "add", "src/crlf.txt")
		gitRun(t, f.dir, "commit", "-m", "crlf")
		gitRun(t, f.dir, "config", "core.autocrlf", "false")
		f.writeFile(t, "src/crlf.txt", "line1\r\nline2\r\n")
		gitRun(t, f.dir, "add", "src/crlf.txt")
		gitRun(t, f.dir, "commit", "-m", "store crlf blob")
		snap, err := f.store.Create(context.Background(), "crlf snap", snapshot.Origin{Source: "test"})
		if err != nil {
			t.Fatal(err)
		}
		f.writeFile(t, "src/crlf.txt", "line1\nline2\n")
		gitRun(t, f.dir, "add", "src/crlf.txt")
		gitRun(t, f.dir, "commit", "-m", "lf head")
		gitRun(t, f.dir, "config", "core.autocrlf", "true")

		child := driveRestore(t, f.env(), snap.ID, "--cwd", f.dir, "--path", "src")
		wantExit(t, child.confirm(), 3)

		res := child.result()
		if res.Outcome != snapshot.OutcomeUnknown {
			t.Fatalf("expected unknown outcome, got %+v", res)
		}
		out := child.term.Output()
		summaryIdx := strings.Index(out, "unknown outcome")
		if summaryIdx < 0 {
			t.Fatalf("missing unknown summary:\n%s", out)
		}
		summary := out[summaryIdx:]
		assertNeverSaysNothingWritten(t, summary)
		assertNoRawControlBytes(t, summary)
		for _, want := range []string{
			res.Backup.ID,
			"line-ending",
			restorePlanCommand(snap.ID, []string{"src"}, f.dir),
			restoreApplyCommand(res.Backup.ID, []string{"src"}, f.dir),
		} {
			if !strings.Contains(summary, want) {
				t.Errorf("unknown summary lacks %q:\n%s", want, summary)
			}
		}
		f.assertLockFree(t)
	})

	t.Run("unknown prints quoted error and both next steps", func(t *testing.T) {
		f := newRestoreFixture(t)
		f.dirty(t)
		child := driveRestore(t, f.env(restoreModeEnv+"=synthetic-unknown"), f.before.ID, "--cwd", f.dir, "--path", "src")
		wantExit(t, child.confirm(), 3)

		res := child.result()
		if res.Outcome != snapshot.OutcomeUnknown {
			t.Fatalf("expected unknown, got %+v", res)
		}
		out := child.term.Output()
		summaryIdx := strings.Index(out, "unknown outcome")
		if summaryIdx < 0 {
			t.Fatalf("missing unknown summary:\n%s", out)
		}
		summary := out[summaryIdx:]
		assertNeverSaysNothingWritten(t, summary)
		assertNoRawControlBytes(t, summary)
		for _, want := range []string{
			res.Backup.ID,
			restorePlanCommand(f.before.ID, []string{"src"}, f.dir),
			restoreApplyCommand(res.Backup.ID, []string{"src"}, f.dir),
			`Git error: "git exited with status 128\n\033[31mforged stderr"`,
		} {
			if !strings.Contains(summary, want) {
				t.Errorf("unknown summary lacks %q:\n%s", want, summary)
			}
		}
	})
}
