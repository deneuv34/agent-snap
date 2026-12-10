package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/deneuv34/agent-snap/internal/snapshot"
)

const (
	testSnapID   = "20260101T000000.000000000Z-0123456789ab"
	testBackupID = "20260101T000001.000000000Z-fedcba987654"
	testTreeA    = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	testTreeB    = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	testTreeC    = "cccccccccccccccccccccccccccccccccccccccc"
)

func TestRestoreFlags(t *testing.T) {
	cwd, explicitCwd, id, scope, err := restoreFlags([]string{testSnapID, "--all", "--cwd", "/repo"})
	if err != nil || cwd != "/repo" || !explicitCwd || id != testSnapID || scope.Paths() != nil {
		t.Fatalf("got %q %v %q %v %v", cwd, explicitCwd, id, scope.Paths(), err)
	}
	cwd, explicitCwd, id, scope, err = restoreFlags([]string{"--path", "src/a.go", "--path", "docs", testSnapID, "--cwd", "/repo"})
	if err != nil || cwd != "/repo" || !explicitCwd || id != testSnapID || strings.Join(scope.Paths(), ",") != "src/a.go,docs" {
		t.Fatalf("got %q %v %q %v %v", cwd, explicitCwd, id, scope.Paths(), err)
	}
	if _, explicit, _, scope, err := restoreFlags([]string{testSnapID, "--path", "-dash"}); err != nil || explicit || strings.Join(scope.Paths(), ",") != "-dash" {
		t.Fatalf("leading-dash --path value failed: explicit=%v paths=%v err=%v", explicit, scope.Paths(), err)
	}
	var tooMany []string
	for i := range 101 {
		tooMany = append(tooMany, "--path", fmt.Sprintf("p%d", i))
	}
	for _, c := range []struct {
		name string
		args []string
		want string
	}{
		{"no arguments", nil, "exactly one snapshot id, got 0"},
		{"missing id", []string{"--all"}, "exactly one snapshot id, got 0"},
		{"two ids", []string{testSnapID, testBackupID, "--all"}, "exactly one snapshot id, got 2"},
		{"invalid id HEAD", []string{"HEAD", "--all"}, "invalid snapshot id"},
		{"invalid id commit oid", []string{testTreeA, "--all"}, "invalid snapshot id"},
		{"missing scope", []string{testSnapID}, "requires --all or at least one --path"},
		{"both --all and --path", []string{testSnapID, "--all", "--path", "a"}, "cannot be used together"},
		{"unknown flag --yes", []string{testSnapID, "--all", "--yes"}, "unknown flag"},
		{"unknown flag -y", []string{testSnapID, "--all", "-y"}, "unknown flag"},
		{"unknown flag --current-tree", []string{testSnapID, "--all", "--current-tree", testTreeA}, "unknown flag"},
		{"unknown flag --offset", []string{testSnapID, "--all", "--offset", "0"}, "unknown flag"},
		{"unknown flag --limit", []string{testSnapID, "--all", "--limit", "5"}, "unknown flag"},
		{"unknown flag --all=true", []string{testSnapID, "--all=true"}, "unknown flag"},
		{"unknown flag -all", []string{testSnapID, "-all"}, "unknown flag"},
		{"unknown flag --code", []string{testSnapID, "--all", "--code", "abcdef"}, "unknown flag"},
		{"missing --cwd value", []string{testSnapID, "--all", "--cwd"}, "requires a value"},
		{"missing --path value", []string{testSnapID, "--path"}, "requires a value"},
		{"empty path", []string{testSnapID, "--path", ""}, "invalid --path"},
		{"absolute path", []string{testSnapID, "--path", "/abs"}, "invalid --path"},
		{"parent traversal path", []string{testSnapID, "--path", "../up"}, "invalid --path"},
		{"inner traversal path", []string{testSnapID, "--path", "a/../b"}, "invalid --path"},
		{"duplicate path", []string{testSnapID, "--path", "a", "--path", "a"}, "invalid --path"},
		{"overlapping path", []string{testSnapID, "--path", "a", "--path", "a/b"}, "invalid --path"},
		{"too many paths", append([]string{testSnapID}, tooMany...), "invalid --path"},
	} {
		t.Run(c.name, func(t *testing.T) {
			if _, _, _, _, err := restoreFlags(c.args); err == nil || !strings.Contains(err.Error(), c.want) {
				t.Fatalf("restoreFlags(%q) = %v, want error containing %q", c.args, err, c.want)
			}
		})
	}
}

func TestRestoreRejectsBadArgumentsWithExitOne(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		name string
		args []string
		want string
	}{
		{"missing scope", []string{"restore", testSnapID}, "requires --all or at least one --path"},
		{"both scopes", []string{"restore", testSnapID, "--all", "--path", "a"}, "cannot be used together"},
		{"unknown flag --yes", []string{"restore", testSnapID, "--all", "--yes"}, "unknown flag"},
	} {
		t.Run(c.name, func(t *testing.T) {
			cmd := exec.Command(exe, c.args...)
			cmd.Env = append(os.Environ(), runAsMainEnv+"=1")
			var stdout, stderr bytes.Buffer
			cmd.Stdout, cmd.Stderr = &stdout, &stderr

			err := cmd.Run()

			var exit *exec.ExitError
			if !errors.As(err, &exit) || exit.ExitCode() != 1 || stdout.Len() != 0 || !strings.Contains(stderr.String(), c.want) {
				t.Fatalf("got %v, stdout %q, stderr %q; want exit 1 with %q", err, stdout.String(), stderr.String(), c.want)
			}
		})
	}
}

func TestRestoreOutcomeExit(t *testing.T) {
	for _, c := range []struct {
		outcome snapshot.RestoreOutcome
		want    int
	}{
		{snapshot.OutcomeApplied, 0},
		{snapshot.OutcomeAlreadyApplied, 0},
		{snapshot.OutcomeStopped, 3},
		{snapshot.OutcomeUnknown, 3},
		{"unexpected", 3},
	} {
		if got := restoreOutcomeExit(c.outcome); got != c.want {
			t.Errorf("restoreOutcomeExit(%q) = %d, want %d", c.outcome, got, c.want)
		}
	}
}

func TestRestoreFailureMapsStoreErrors(t *testing.T) {
	for _, c := range []struct {
		name string
		err  error
		exit int
	}{
		{"stale", snapshot.ErrStale, 4},
		{"planned file changed", snapshot.ErrPlannedFileChanged, 4},
		{"config changed", snapshot.ErrConfigChanged, 4},
		{"not applicable", snapshot.ErrNotApplicable, 4},
		{"backup mismatch", snapshot.ErrBackupMismatch, 4},
		{"result mismatch", snapshot.ErrResultMismatch, 4},
		{"busy", fmt.Errorf("%w: write 1234", snapshot.ErrRestoreBusy), 4},
		{"context canceled", context.Canceled, 4},
		{"deadline exceeded", context.DeadlineExceeded, 4},
		{"cancelled message", errors.New("restore cancelled before the write"), 4},
		{"not found", fmt.Errorf("%w: %s", snapshot.ErrNotFound, testSnapID), 1},
		{"git too old", snapshot.ErrGitTooOld, 1},
		{"one filesystem", snapshot.ErrOneFileSystem, 1},
		{"unsupported", snapshot.ErrRestoreUnsupported, 1},
		{"generic error", errors.New("open restore lock: boom"), 1},
	} {
		t.Run(c.name, func(t *testing.T) {
			var stderr bytes.Buffer
			got := restoreFailure(&stderr, context.Background(), c.err, testBackupID)
			if got != c.exit {
				t.Fatalf("exit %d, want %d; stderr %q", got, c.exit, stderr.String())
			}
			if c.exit == 4 {
				if !strings.Contains(stderr.String(), nothingWritten) || !strings.Contains(stderr.String(), testBackupID) {
					t.Fatalf("exit 4 stderr should say nothing written and name backup: %q", stderr.String())
				}
			}
		})
	}
}

func assertNoRawControlBytes(t *testing.T, text string) {
	t.Helper()
	for _, b := range []byte(text) {
		if b < 0x20 && b != '\r' && b != '\n' || b == 0x7f {
			t.Fatalf("raw control byte %#x in output: %q", b, text)
		}
	}
}

func assertNeverSaysNothingWritten(t *testing.T, text string) {
	t.Helper()
	lower := strings.ToLower(text)
	for _, forbidden := range []string{"nothing was written", "wrote nothing", "nothing changed"} {
		if strings.Contains(lower, forbidden) {
			t.Fatalf("summary must never say %q:\n%s", forbidden, text)
		}
	}
}

func TestRestoreSummaryText(t *testing.T) {
	base := snapshot.RestoreResult{
		Snapshot:    snapshot.PlanSnapshot{ID: testSnapID, Commit: testTreeA, Tree: testTreeA},
		Backup:      snapshot.PlanSnapshot{ID: testBackupID, Commit: testTreeB, Tree: testTreeB},
		CurrentTree: testTreeB,
		ResultTree:  testTreeA,
		AfterTree:   testTreeC,
		AtTarget:    []string{},
		AtCurrent:   []string{},
		AtNeither:   []string{},
		Unplanned:   []string{},
	}

	t.Run("applied and already_applied never say nothing was written", func(t *testing.T) {
		for _, outcome := range []snapshot.RestoreOutcome{snapshot.OutcomeApplied, snapshot.OutcomeAlreadyApplied} {
			r := base
			r.Outcome = outcome
			r.AfterTree = testTreeA
			text := restoreSummary(r, "")
			assertNeverSaysNothingWritten(t, text)
			assertNoRawControlBytes(t, text)
			if !strings.Contains(text, testSnapID) || !strings.Contains(text, testBackupID) {
				t.Fatalf("missing ids in %s summary:\n%s", outcome, text)
			}
		}
	})

	t.Run("stopped and unknown name backup, both next steps with scope, quote error, and never say nothing was written", func(t *testing.T) {
		for _, outcome := range []snapshot.RestoreOutcome{snapshot.OutcomeStopped, snapshot.OutcomeUnknown} {
			t.Run(string(outcome)+" scoped", func(t *testing.T) {
				r := base
				r.Outcome = outcome
				r.Paths = []string{"src/a.go", "docs"}
				r.Error = "git exited with status 128\n\x1b[31mforged\nline"
				r.Totals = snapshot.RestoreTotals{Planned: 2, AtTarget: 1, AtCurrent: 1}
				r.AtTarget = []string{"src/a.go"}
				r.AtCurrent = []string{"docs/bad\x1b[31m.txt"}
				text := restoreSummary(r, "")

				assertNeverSaysNothingWritten(t, text)
				assertNoRawControlBytes(t, text)
				for _, want := range []string{
					testBackupID,
					"agent-snap restore-plan " + testSnapID + " --path src/a.go --path docs",
					"agent-snap restore " + testBackupID + " --path src/a.go --path docs",
					`"git exited with status 128\n\033[31mforged\nline"`,
					`"docs/bad\033[31m.txt"`,
				} {
					if !strings.Contains(text, want) {
						t.Errorf("summary lacks %q:\n%s", want, text)
					}
				}
				if outcome == snapshot.OutcomeUnknown && !strings.Contains(text, "line-ending") {
					t.Errorf("unknown summary must mention line-ending rule:\n%s", text)
				}
			})

			t.Run(string(outcome)+" whole tree", func(t *testing.T) {
				r := base
				r.Outcome = outcome
				r.Error = "git exited with status 128"
				text := restoreSummary(r, "")

				assertNeverSaysNothingWritten(t, text)
				assertNoRawControlBytes(t, text)
				for _, want := range []string{
					testBackupID,
					"agent-snap restore-plan " + testSnapID,
					"agent-snap restore " + testBackupID + " --all",
				} {
					if !strings.Contains(text, want) {
						t.Errorf("summary lacks %q:\n%s", want, text)
					}
				}
			})

			t.Run(string(outcome)+" unsafe scope path is quoted and not pasted raw into shell command", func(t *testing.T) {
				r := base
				r.Outcome = outcome
				r.Paths = []string{"dir with space/x;rm -rf /"}
				text := restoreSummary(r, "")

				assertNeverSaysNothingWritten(t, text)
				assertNoRawControlBytes(t, text)
				if strings.Contains(text, "--path dir with space") {
					t.Fatalf("unsafe path must not be emitted directly after --path:\n%s", text)
				}
				if !strings.Contains(text, "dir with space/x;rm -rf /") {
					t.Fatalf("unsafe path should still be named in summary:\n%s", text)
				}
			})

			t.Run(string(outcome)+" explicit cwd preserved in recovery commands", func(t *testing.T) {
				r := base
				r.Outcome = outcome
				r.Paths = []string{"src/a.go"}
				safe := restoreSummary(r, "/other/worktree")
				for _, want := range []string{
					"agent-snap restore-plan " + testSnapID + " --cwd /other/worktree --path src/a.go",
					"agent-snap restore " + testSnapID + " --cwd /other/worktree --path src/a.go",
					"agent-snap restore " + testBackupID + " --cwd /other/worktree --path src/a.go",
				} {
					if !strings.Contains(safe, want) {
						t.Errorf("summary lacks %q:\n%s", want, safe)
					}
				}
				unsafe := restoreSummary(r, "/dir with space;id")
				assertNoRawControlBytes(t, unsafe)
				if strings.Contains(unsafe, "--cwd /dir with space") {
					t.Fatalf("unsafe cwd must not be emitted raw:\n%s", unsafe)
				}
				if !strings.Contains(unsafe, "(pass --cwd for directory: /dir with space;id)") {
					t.Fatalf("unsafe cwd should be named in note:\n%s", unsafe)
				}
			})
		}
	})
}

func TestRestorePromptText(t *testing.T) {
	data := restorePromptData{
		plan: snapshot.RestorePlan{
			Snapshot:    snapshot.PlanSnapshot{ID: testSnapID, Commit: testTreeA, Tree: testTreeA},
			Paths:       []string{"src"},
			CurrentTree: testTreeB,
			ResultTree:  testTreeA,
			Applicable:  true,
			Totals: snapshot.PlanTotals{
				Entries: 50, Create: 10, Modify: 25, TypeChange: 5, Delete: 10,
				Staged: 12, Unstaged: 15, Untracked: 10, Blocked: 0,
			},
		},
		detail: snapshot.Detail{
			ID:        testSnapID,
			Reason:    "before\x1b[31m\nedit",
			CreatedAt: time.Date(2026, 12, 10, 12, 30, 0, 0, time.UTC),
		},
		flagged:        []snapshot.PlanEntry{{Path: "src/dirty\x1b[31m.go", Action: snapshot.ActionModify, Unstaged: true}},
		other:          []snapshot.PlanEntry{{Path: "src/clean.go", Action: snapshot.ActionCreate}},
		flaggedTotal:   25,
		otherTotal:     25,
		stoppedAtLimit: true,
	}
	text := restorePromptText(data, testBackupID, "a1b2c3", "")
	assertNoRawControlBytes(t, text)
	for _, want := range []string{
		testSnapID,
		"2026-12-10T12:30:00Z",
		`"before\033[31m\nedit"`,
		"10 create, 25 modify, 5 type_change, 10 delete; 12 staged, 15 unstaged, 10 untracked, 0 blocked",
		`"src/dirty\033[31m.go"`,
		"24 more unstaged or untracked entries omitted",
		"src/clean.go",
		"24 more entries omitted",
		"first 1,000 entries",
		testBackupID,
		"agent-snap restore-plan " + testSnapID + " --path src",
		"agent-snap diff " + testBackupID + " " + testSnapID,
		"Code: a1b2c3",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("prompt lacks %q:\n%s", want, text)
		}
	}
	if strings.Index(text, "Unstaged or untracked") > strings.Index(text, "Other entries") {
		t.Fatalf("unstaged/untracked group must come before other entries:\n%s", text)
	}

	withCwd := restorePromptText(data, testBackupID, "a1b2c3", "/other/worktree")
	for _, want := range []string{
		"agent-snap restore-plan " + testSnapID + " --cwd /other/worktree --path src",
		"agent-snap diff " + testBackupID + " " + testSnapID + " --cwd /other/worktree",
	} {
		if !strings.Contains(withCwd, want) {
			t.Errorf("prompt with explicit cwd lacks %q:\n%s", want, withCwd)
		}
	}
}

func TestRestoreDiscardText(t *testing.T) {
	if got := restoreDiscardText(snapshot.StageWrite, 4321); !strings.Contains(got, "does not stop the write") || !strings.Contains(got, "kill -TERM -4321") {
		t.Fatalf("unexpected StageWrite discard text: %q", got)
	}
	if got := restoreDiscardText(snapshot.StageWrite, 0); strings.Contains(got, "kill -TERM") {
		t.Fatalf("pgid 0 must not emit kill -TERM: %q", got)
	}
	if got := restoreDiscardText(snapshot.StageCheck, 5432); !strings.Contains(got, "write has ended") || !strings.Contains(got, "unknown") || !strings.Contains(got, "kill -TERM -5432") {
		t.Fatalf("unexpected StageCheck discard text: %q", got)
	}
	if got := restoreDiscardText(snapshot.StageCheck, 0); strings.Contains(got, "kill -TERM") || !strings.Contains(got, "unknown") {
		t.Fatalf("unexpected StageCheck pgid 0 text: %q", got)
	}
}

func TestUsageMentionsRestoreAndExitStatusRule(t *testing.T) {
	var out bytes.Buffer
	if err := run(context.Background(), nil, &out); err != nil {
		t.Fatal(err)
	}
	got := out.String()
	for _, want := range []string{
		"agent-snap restore <id> [--cwd <dir>] (--all | --path <path>...)",
		"Any other status",
		"outcome is unknown",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("usage lacks %q:\n%s", want, got)
		}
	}
}
