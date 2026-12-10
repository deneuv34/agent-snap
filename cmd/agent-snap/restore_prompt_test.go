//go:build darwin || linux

package main

import (
	"context"
	"fmt"
	"strings"
	"testing"

	"github.com/deneuv34/agent-snap/internal/snapshot"
)

func TestCLIRestorePrompt(t *testing.T) {
	t.Run("prompt lists unstaged and untracked entries first with group caps", func(t *testing.T) {
		f := newRestoreFixture(t)
		for i := range 25 {
			f.writeFile(t, fmt.Sprintf("a%02d.txt", i), "v1\n")
		}
		gitRun(t, f.dir, "add", "-A")
		gitRun(t, f.dir, "commit", "-m", "v1 files")
		snap, err := f.store.Create(context.Background(), "ordered prompt", snapshot.Origin{Source: "test"})
		if err != nil {
			t.Fatal(err)
		}
		for i := range 25 {
			f.writeFile(t, fmt.Sprintf("a%02d.txt", i), "v2\n")
		}
		gitRun(t, f.dir, "add", "-A")
		gitRun(t, f.dir, "commit", "-m", "v2 files")
		for i := range 25 {
			f.writeFile(t, fmt.Sprintf("z%02d.txt", i), "untracked\n")
		}

		child := driveRestore(t, f.env(), snap.ID, "--cwd", f.dir, "--all")
		_, backupID := child.prompt()
		out := child.term.Output()
		child.typeLine("\n")
		wantExit(t, child.exit(), 4)

		flaggedIdx := strings.Index(out, "Unstaged or untracked entries (25):")
		otherIdx := strings.Index(out, "Other entries (25):")
		if flaggedIdx < 0 || otherIdx < 0 || flaggedIdx >= otherIdx {
			t.Fatalf("flagged group must precede other group:\n%s", out)
		}
		for _, want := range []string{
			"z00.txt",
			"z19.txt",
			"5 more unstaged or untracked entries omitted",
			"a00.txt",
			"a19.txt",
			"5 more entries omitted",
			"agent-snap restore-plan " + snap.ID,
			"agent-snap diff " + backupID + " " + snap.ID,
		} {
			if !strings.Contains(out, want) {
				t.Errorf("prompt lacks %q:\n%s", want, out)
			}
		}
		if strings.Contains(out, "z20.txt") || strings.Contains(out, "a20.txt") {
			t.Fatalf("groups must cap at 20 entries:\n%s", out)
		}
	})

	t.Run("prompt reads at most five pages and refuses when flagged entries sort after 1000", func(t *testing.T) {
		f := newRestoreFixture(t)
		for i := range 1020 {
			f.writeFile(t, fmt.Sprintf("a%04d.txt", i), "v1\n")
		}
		gitRun(t, f.dir, "add", "-A")
		gitRun(t, f.dir, "commit", "-m", "1020 v1")
		snap, err := f.store.Create(context.Background(), "large v1", snapshot.Origin{Source: "test"})
		if err != nil {
			t.Fatal(err)
		}
		for i := range 1020 {
			f.writeFile(t, fmt.Sprintf("a%04d.txt", i), "v2\n")
		}
		gitRun(t, f.dir, "add", "-A")
		gitRun(t, f.dir, "commit", "-m", "1020 v2")
		for i := range 25 {
			f.writeFile(t, fmt.Sprintf("z%02d.txt", i), "untracked\n")
		}
		beforeSnaps := len(f.snapshots(t))

		child := driveRestore(t, f.env(), snap.ID, "--cwd", f.dir, "--all")
		wantExit(t, child.exit(), 4)
		child.wantOutput("too large to review")
		child.wantOutput("1045 entries")
		child.wantOutput("--path")
		child.wantOutput("agent-snap restore-plan " + snap.ID)
		child.wantOutput("Nothing was written.")
		child.wantNoOutput("Code:")
		if got := len(f.snapshots(t)); got != beforeSnaps {
			t.Fatalf("too-large plan created a backup: %d vs %d", got, beforeSnaps)
		}
	})

	t.Run("prompt notes first 1000 entries when 5 pages found every flagged entry", func(t *testing.T) {
		f := newRestoreFixture(t)
		for i := range 40 {
			f.writeFile(t, fmt.Sprintf("z%02d.txt", i), "v1\n")
		}
		gitRun(t, f.dir, "add", "-A")
		gitRun(t, f.dir, "commit", "-m", "z v1")
		snap, err := f.store.Create(context.Background(), "flagged first", snapshot.Origin{Source: "test"})
		if err != nil {
			t.Fatal(err)
		}
		for i := range 40 {
			f.writeFile(t, fmt.Sprintf("z%02d.txt", i), "v2\n")
		}
		gitRun(t, f.dir, "add", "-A")
		gitRun(t, f.dir, "commit", "-m", "z v2")
		for i := range 1010 {
			f.writeFile(t, fmt.Sprintf("a%04d.txt", i), "untracked\n")
		}

		child := driveRestore(t, f.env(), snap.ID, "--cwd", f.dir, "--all")
		child.prompt()
		out := child.term.Output()
		child.typeLine("\n")
		wantExit(t, child.exit(), 4)

		for _, want := range []string{
			"Unstaged or untracked entries (1010):",
			"990 more unstaged or untracked entries omitted",
			"Other entries (40):",
			"40 more entries omitted",
			"first 1,000 entries",
		} {
			if !strings.Contains(out, want) {
				t.Errorf("prompt lacks %q:\n%s", want, out)
			}
		}
	})

	t.Run("prompt quotes control bytes in reason and paths", func(t *testing.T) {
		f := newRestoreFixture(t)
		f.writeFile(t, "file.txt", "before quoted reason\n")
		snap, err := f.store.Create(context.Background(), "reason \x1b[31m\"red\"\nforged", snapshot.Origin{Source: "test"})
		if err != nil {
			t.Fatal(err)
		}
		f.writeFile(t, "bad\x1b[31m\"path\".txt", "untracked\n")

		child := driveRestore(t, f.env(), snap.ID, "--cwd", f.dir, "--all")
		child.prompt()
		out := child.term.Output()
		child.typeLine("\n")
		wantExit(t, child.exit(), 4)

		assertNoRawControlBytes(t, out)
		for _, want := range []string{
			`"reason \033[31m\"red\"\nforged"`,
			`"bad\033[31m\"path\".txt"`,
		} {
			if !strings.Contains(out, want) {
				t.Errorf("prompt lacks quoted value %q:\n%s", want, out)
			}
		}
	})
}
