//go:build darwin || linux

package main

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"syscall"
	"testing"

	"github.com/deneuv34/agent-snap/internal/ptytest"
	"github.com/deneuv34/agent-snap/internal/snapshot"
)

const fixedCode = "a1b2c3"

func TestCLIDrop(t *testing.T) {
	for _, c := range []struct {
		name string
		test func(*testing.T)
	}{
		{"drop refuses without a terminal", dropRefusesWithoutATerminal},
		{"drop declines a wrong code", declinesLine("000000\n")},
		{"drop declines an empty line", declinesLine("\n")},
		{"drop declines the end of input", declinesLine("\x04")},
		{"drop declines a code followed by a space", declinesLine(fixedCode + " \n")},
		{"drop declines a code derived from the report", dropDeclinesACodeDerivedFromTheReport},
		{"drop codes differ between runs", dropCodesDifferBetweenRuns},
		{"drop declines an interrupt at the prompt", dropDeclinesAnInterruptAtThePrompt},
		{"drop declines a signal during the second read", dropDeclinesASignalDuringTheSecondRead},
		{"drop never declines after Git started", dropNeverDeclinesAfterGitStarted},
		{"drop deletes after the code", dropDeletesAfterTheCode},
		{"drop refuses when the namespace changed during the prompt", dropRefusesWhenTheNamespaceChangedDuringThePrompt},
		{"drop survives signals after Git took its first lock", dropSurvivesSignalsAfterGitTookItsFirstLock},
		{"drop finishes when the CLI is killed", dropFinishesWhenTheCLIIsKilled},
		{"drop self-check exits 3", dropSelfCheckExitsThree},
		{"drop through a pty driver confirms", dropThroughAPtyDriverConfirms},
		{"drop prompt quotes the worktree path", dropPromptQuotesTheWorktreePath},
		{"drop exits one for an unknown namespace", dropExitsOneForAnUnknownNamespace},
	} {
		t.Run(c.name, c.test)
	}
}

func dropRefusesWithoutATerminal(t *testing.T) {
	t.Run("no terminal", func(t *testing.T) {
		f, home := newDropFixture(t, 2), newDropHome(t)
		before := f.refs(t)
		exe, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		var piped bytes.Buffer
		cmd := exec.Command(exe, append([]string{"drop"}, f.args()...)...)
		cmd.Env, cmd.Stdout, cmd.Stderr = home.env(), &piped, &piped
		cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}

		err = cmd.Run()

		var exit *exec.ExitError
		if !errors.As(err, &exit) || exit.ExitCode() != 4 {
			t.Fatalf("exit %v, output %q", err, piped.String())
		}
		wantRefusal(t, piped.String())
		wantRefs(t, f, before)
		home.wantNoRecord(t)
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
			f, home := newDropFixture(t, 2), newDropHome(t)
			before := f.refs(t)
			var piped bytes.Buffer
			child := startDrop(t, home.env(), c.on, func(cmd *exec.Cmd) { c.pipeTo(cmd, &piped) }, f.args()...)

			wantExit(t, child.exit(), 4)

			if c.onTheTT {
				child.wantOutput("Nothing was deleted.")
				wantRefusal(t, child.term.Output())
			} else {
				wantRefusal(t, piped.String())
			}
			wantRefs(t, f, before)
			home.wantNoRecord(t)
		})
	}
}

func wantRefusal(t *testing.T, output string) {
	t.Helper()
	if !strings.Contains(output, "needs a terminal") || !strings.Contains(output, "Nothing was deleted.") || strings.Contains(output, "Code:") {
		t.Fatalf("not the refusal for a missing terminal: %q", output)
	}
}

func declinesLine(line string) func(*testing.T) {
	return func(t *testing.T) {
		f, home := newDropFixture(t, 2), newDropHome(t)
		before := f.refs(t)
		child := driveDrop(t, home.env(dropCodeEnv+"="+fixedCode), f.args()...)

		child.prompt()
		child.typeLine(line)

		wantExit(t, child.exit(), 4)
		child.wantOutput("Nothing was deleted.")
		wantRefs(t, f, before)
		home.wantNoRecord(t)
	}
}

func dropDeclinesACodeDerivedFromTheReport(t *testing.T) {
	f, home := newDropFixture(t, 2), newDropHome(t)
	before := f.refs(t)
	code := fixedCode
	if strings.HasSuffix(f.digest, code) {
		code = "d4e5f6"
	}
	child := driveDrop(t, home.env(dropCodeEnv+"="+code), f.args()...)

	child.prompt()
	child.typeLine(f.digest[len(f.digest)-6:] + "\n")

	wantExit(t, child.exit(), 4)
	wantRefs(t, f, before)
	home.wantNoRecord(t)
}

func dropCodesDifferBetweenRuns(t *testing.T) {
	f, home := newDropFixture(t, 2), newDropHome(t)
	var codes []string
	for range 2 {
		child := driveDrop(t, home.env(), f.args()...)
		codes = append(codes, child.prompt())
		child.typeLine("\n")
		wantExit(t, child.exit(), 4)
	}
	if codes[0] == codes[1] {
		t.Fatalf("two prompts for one namespace and digest printed the code %s", codes[0])
	}
}

func dropDeclinesAnInterruptAtThePrompt(t *testing.T) {
	f, home := newDropFixture(t, 2), newDropHome(t)
	before := f.refs(t)
	child := driveDrop(t, home.env(), f.args()...)

	child.prompt()
	if err := child.term.Interrupt(); err != nil {
		t.Fatal(err)
	}

	wantExit(t, child.exit(), 4)
	child.wantOutput("Nothing was deleted.")
	wantRefs(t, f, before)
	home.wantNoRecord(t)
}

func dropDeclinesASignalDuringTheSecondRead(t *testing.T) {
	for _, sig := range []string{"INT", "HUP"} {
		t.Run(sig, func(t *testing.T) {
			f, home := newDropFixture(t, 2), newDropHome(t)
			before := f.refs(t)
			child := driveDrop(t, home.env(dropModeEnv+"=signal-after-confirm:"+sig), f.args()...)

			wantExit(t, child.confirm(), 4)

			child.wantOutput("Nothing was deleted.")
			wantRefs(t, f, before)
			home.wantNoRecord(t)
		})
	}
}

var codeInPrompt = regexp.MustCompile(`^[0-9a-f]{6}$`)

func dropDeletesAfterTheCode(t *testing.T) {
	f, home := newDropFixture(t, 3), newDropHome(t)
	branch := gitRun(t, f.dir, "rev-parse", "refs/heads/main")
	child := driveDrop(t, home.env(), f.args()...)

	wantExit(t, child.confirm(), 0)

	result := child.result()
	files := home.recordFiles(t)
	if len(files) != 1 || result.Record != files[0] || !strings.HasSuffix(files[0], "-"+f.namespace+".txt") {
		t.Fatalf("record %q, files %v", result.Record, files)
	}
	record, err := os.ReadFile(files[0])
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(string(record), "start\n") || strings.Count(string(record), "\ndelete "+snapRefs+f.namespace+"/") != 4 {
		t.Fatalf("record %q", record)
	}
	zero := 0
	want := snapshot.DropResult{
		Outcome: snapshot.DropDropped, Namespace: f.namespace, Digest: f.digest, Record: files[0], GitExit: &zero,
		Totals: snapshot.DropTotals{Listed: 4, Absent: 4},
	}
	if result.Outcome != want.Outcome || result.Namespace != want.Namespace || result.Digest != want.Digest || result.Record != want.Record ||
		result.GitExit == nil || *result.GitExit != 0 || result.GitSignal != "" || result.Totals != want.Totals || result.Left != nil || result.Error != nil {
		t.Fatalf("result %+v, want %+v", result, want)
	}
	if got := f.namespaceRefs(t); got != "" {
		t.Fatalf("the namespace still holds refs:\n%s", got)
	}
	if gitRun(t, f.dir, "rev-parse", "refs/heads/main") != branch {
		t.Fatal("a branch moved")
	}
	child.wantOutput("git gc --prune=now")
	child.wantNoOutput("Nothing was deleted.")
}

func dropThroughAPtyDriverConfirms(t *testing.T) {
	f, home := newDropFixture(t, 2), newDropHome(t)
	child := driveDrop(t, home.env(), f.args()...)

	code := child.prompt()
	if !codeInPrompt.MatchString(code) {
		t.Fatalf("code %q", code)
	}
	child.typeLine(code + "\n")

	wantExit(t, child.exit(), 0)
	if got := f.namespaceRefs(t); got != "" {
		t.Fatalf("the namespace still holds refs:\n%s", got)
	}
}

func dropRefusesWhenTheNamespaceChangedDuringThePrompt(t *testing.T) {
	f, home := newDropFixture(t, 2), newDropHome(t)
	child := driveDrop(t, home.env(), f.args()...)

	code := child.prompt()
	f.snapshot(t, "made during the prompt")
	before := f.refs(t)
	child.typeLine(code + "\n")

	wantExit(t, child.exit(), 4)
	child.wantOutput("namespace changed since the report")
	child.wantOutput("Nothing was deleted.")
	wantRefs(t, f, before)
	home.wantNoRecord(t)
}

func dropExitsOneForAnUnknownNamespace(t *testing.T) {
	f, home := newDropFixture(t, 1), newDropHome(t)
	before := f.refs(t)
	child := driveDrop(t, home.env(), "0000000000000001", "--digest", f.digest, "--cwd", f.dir)

	wantExit(t, child.exit(), 1)

	child.wantOutput("snapshot namespace not found")
	child.wantNoOutput("Nothing was deleted.")
	wantRefs(t, f, before)
}
