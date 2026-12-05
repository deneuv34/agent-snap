package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"reflect"
	"strings"
	"testing"

	"github.com/deneuv34/agent-snap/internal/snapshot"
)

func TestQuoteValue(t *testing.T) {
	for _, c := range []struct{ name, in, want string }{
		{"empty", "", ""},
		{"plain text with spaces", "path with spaces/file.txt", "path with spaces/file.txt"},
		{"non-ASCII text stays raw", "日本語 é", "日本語 é"},
		{"a no-break space is no control", "a b", "a b"},
		{"the first printable byte", " ~", " ~"},
		{"an escape byte", "a\x1b[31mb", `"a\033[31mb"`},
		{"a double quote", `say "hi"`, `"say \"hi\""`},
		{"a backslash", `a\b`, `"a\\b"`},
		{"every named control", "\a\b\t\n\v\f\r", `"\a\b\t\n\v\f\r"`},
		{"a NUL byte", "a\x00b", `"a\000b"`},
		{"the last C0 control", "\x1f", `"\037"`},
		{"DEL", "\x7f", `"\177"`},
		{"the first C1 control", "\u0080", `"\302\200"`},
		{"NEL", "\u0085", `"\302\205"`},
		{"CSI", "\u009b", `"\302\233"`},
		{"the last C1 control", "\u009f", `"\302\237"`},
		{"U+2028", "a b", `"a\342\200\250b"`},
		{"U+2029", "a b", `"a\342\200\251b"`},
		{"non-ASCII text inside quotes stays raw", "日本\n語", `"日本\n語"`},
		{"a byte that is no UTF-8", "a\xffb", `"a\377b"`},
		{"a forged line", "x\nnamespace 0000000000000000", `"x\nnamespace 0000000000000000"`},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := quoteValue(c.in); got != c.want {
				t.Fatalf("quoteValue(%q) = %s, want %s", c.in, got, c.want)
			}
		})
	}
}

const (
	testNamespace = "0123456789abcdef"
	testDigest    = "0000000000000000000000000000000000000000000000000000000000000000"
)

func TestDropFlags(t *testing.T) {
	valid := func(extra ...string) []string {
		return append([]string{testNamespace, "--digest", testDigest}, extra...)
	}
	cwd, namespace, digest, err := dropFlags(valid("--cwd", "/repo"))
	if err != nil || cwd != "/repo" || namespace != testNamespace || digest != testDigest {
		t.Fatalf("got %q %q %q %v", cwd, namespace, digest, err)
	}
	if _, _, _, err := dropFlags([]string{"--digest", testDigest, testNamespace}); err != nil {
		t.Fatalf("the flag may come first: %v", err)
	}
	for _, c := range []struct {
		name string
		args []string
	}{
		{"no namespace", []string{"--digest", testDigest}},
		{"no digest", []string{testNamespace}},
		{"two namespaces", valid(testNamespace)},
		{"an uppercase namespace", []string{"0123456789ABCDEF", "--digest", testDigest}},
		{"a short namespace", []string{"0123456789abcde", "--digest", testDigest}},
		{"a short digest", []string{testNamespace, "--digest", testDigest[1:]}},
		{"an uppercase digest", []string{testNamespace, "--digest", strings.Repeat("A", 64)}},
		{"a digest with no value", []string{testNamespace, "--digest"}},
		{"a cwd with no value", valid("--cwd")},
		{"an unknown flag", valid("--limit", "1")},
		{"a flag that would confirm", valid("--yes")},
		{"a short flag that would confirm", valid("-y")},
		{"a flag that names the code", valid("--code", "abcdef")},
	} {
		t.Run(c.name, func(t *testing.T) {
			if _, _, _, err := dropFlags(c.args); err == nil {
				t.Fatalf("dropFlags(%q) succeeded", c.args)
			}
		})
	}
}

func TestDropRejectsBadArgumentsWithExitOne(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(exe, "drop", testNamespace)
	cmd.Env = append(os.Environ(), runAsMainEnv+"=1")
	var stderr bytes.Buffer
	cmd.Stderr = &stderr

	err = cmd.Run()

	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 1 || !strings.HasPrefix(stderr.String(), "agent-snap: --digest must be 64 lowercase hex digits") {
		t.Fatalf("got %v, stderr %q", err, stderr.String())
	}
}

type failingWriter struct{}

func (failingWriter) Write([]byte) (int, error) { return 0, errors.New("the terminal is gone") }

func intPtr(n int) *int { return &n }

func result(outcome snapshot.DropOutcome, exit *int, signal string, totals snapshot.DropTotals) snapshot.DropResult {
	return snapshot.DropResult{Outcome: outcome, Namespace: testNamespace, Digest: testDigest, Record: "/cache/record.txt", GitExit: exit, GitSignal: signal, Totals: totals}
}

func TestCLIDropResult(t *testing.T) {
	dropped := result(snapshot.DropDropped, intPtr(0), "", snapshot.DropTotals{Listed: 2, Absent: 2})
	refused := result(snapshot.DropRefused, intPtr(128), "", snapshot.DropTotals{Listed: 2, Unchanged: 2})
	killed := result(snapshot.DropRefused, nil, "SIGKILL", snapshot.DropTotals{Listed: 2, Unchanged: 1, Changed: 1})
	unknown := result(snapshot.DropUnknown, intPtr(0), "", snapshot.DropTotals{Listed: 2, Unchanged: 1, Absent: 1})
	unread := result(snapshot.DropUnknown, intPtr(0), "", snapshot.DropTotals{Listed: 2})

	t.Run("drop exits by the outcome", func(t *testing.T) {
		for _, c := range []struct {
			name        string
			result      snapshot.DropResult
			exit        int
			nothingGone bool
		}{
			{"dropped", dropped, 0, false},
			{"refused", refused, 4, true},
			{"refused by a signal", killed, 4, true},
			{"unknown", unknown, 3, false},
			{"unknown after a failed read", unread, 3, false},
		} {
			t.Run(c.name, func(t *testing.T) {
				var tty, stdout bytes.Buffer
				if got := reportDrop(c.result, &tty, &stdout); got != c.exit {
					t.Fatalf("exit %d, want %d", got, c.exit)
				}
				if said := strings.Contains(tty.String(), "Nothing was deleted."); said != c.nothingGone {
					t.Fatalf("says nothing was deleted: %t\n%s", said, tty.String())
				}
				if !strings.Contains(tty.String(), "/cache/record.txt") {
					t.Fatalf("the summary does not name the record:\n%s", tty.String())
				}
				var printed snapshot.DropResult
				if err := json.Unmarshal(stdout.Bytes(), &printed); err != nil || !reflect.DeepEqual(printed, c.result) {
					t.Fatalf("printed %q, %v", stdout.String(), err)
				}
				if !strings.HasPrefix(stdout.String(), "{\n  \"outcome\"") {
					t.Fatalf("the result is not indented as printJSON indents it: %q", stdout.String())
				}
				if got := reportDrop(c.result, failingWriter{}, failingWriter{}); got != c.exit {
					t.Fatalf("with failing writers: exit %d, want %d", got, c.exit)
				}
			})
		}
	})

	t.Run("drop summary names the garbage collection only after a drop", func(t *testing.T) {
		var tty bytes.Buffer
		reportDrop(dropped, &tty, &bytes.Buffer{})
		if !strings.Contains(tty.String(), "git gc --prune=now") {
			t.Fatalf("no git gc advice:\n%s", tty.String())
		}
	})

	t.Run("drop self-check rejects each broken result", func(t *testing.T) {
		for _, c := range []struct {
			name string
			r    snapshot.DropResult
		}{
			{"a dropped result with an unchanged ref", result(snapshot.DropDropped, intPtr(0), "", snapshot.DropTotals{Listed: 2, Unchanged: 1, Absent: 1})},
			{"a dropped result with a failed Git", result(snapshot.DropDropped, intPtr(128), "", snapshot.DropTotals{Listed: 2, Absent: 2})},
			{"a dropped result with a signal", result(snapshot.DropDropped, nil, "SIGKILL", snapshot.DropTotals{Listed: 2, Absent: 2})},
			{"a refused result with an absent ref", result(snapshot.DropRefused, intPtr(128), "", snapshot.DropTotals{Listed: 2, Unchanged: 1, Absent: 1})},
			{"a refused result with a Git that exited 0", result(snapshot.DropRefused, intPtr(0), "", snapshot.DropTotals{Listed: 2, Unchanged: 2})},
			{"totals below listed", result(snapshot.DropRefused, intPtr(1), "", snapshot.DropTotals{Listed: 3, Unchanged: 2})},
			{"totals above listed", result(snapshot.DropUnknown, intPtr(1), "", snapshot.DropTotals{Listed: 1, Unchanged: 1, Changed: 1})},
			{"an unchanged state with a failed read", result(snapshot.DropDropped, intPtr(0), "", snapshot.DropTotals{Listed: 2})},
			{"a result with both git_exit and git_signal", result(snapshot.DropRefused, intPtr(1), "SIGKILL", snapshot.DropTotals{Listed: 2, Unchanged: 2})},
			{"a result with neither", result(snapshot.DropRefused, nil, "", snapshot.DropTotals{Listed: 2, Unchanged: 2})},
			{"an unknown outcome name", result("lost", intPtr(0), "", snapshot.DropTotals{Listed: 2, Absent: 2})},
		} {
			t.Run(c.name, func(t *testing.T) {
				var tty bytes.Buffer
				if got := reportDrop(c.r, &tty, &bytes.Buffer{}); got != 3 {
					t.Fatalf("exit %d, want 3", got)
				}
				if strings.Contains(tty.String(), "Nothing was deleted.") {
					t.Fatalf("a result that failed its check says nothing was deleted:\n%s", tty.String())
				}
			})
		}
	})
}

func TestDropFailureMapsTheStoreErrors(t *testing.T) {
	for _, c := range []struct {
		name         string
		err          error
		exit         int
		nothingGone  bool
		mustContains string
	}{
		{"a changed namespace", snapshot.ErrNamespaceChanged, 4, true, "namespace changed since the report"},
		{"too many refs", fmt.Errorf("%w\ngit for-each-ref --by-hand", snapshot.ErrTooManyRefs), 4, true, "git for-each-ref --by-hand"},
		{"a running restore", snapshot.ErrRestoreRunning, 4, true, "a restore is running in the worktree"},
		{"a decline", snapshot.ErrDropDeclined, 4, true, "drop declined"},
		{"a read stopped by a signal", fmt.Errorf("%w: %w", snapshot.ErrDropDeclined, context.Canceled), 4, true, "drop declined"},
		{"an unknown namespace", snapshot.ErrNamespaceNotFound, 1, false, "snapshot namespace not found"},
		{"a broken ref", fmt.Errorf("%w: refs/x", snapshot.ErrBrokenRef), 1, false, "refs/x"},
		{"an old Git", snapshot.ErrDropGitTooOld, 1, false, "git 2.30"},
		{"any other error", errors.New("create the drop record: permission denied"), 1, false, "permission denied"},
	} {
		t.Run(c.name, func(t *testing.T) {
			var stderr bytes.Buffer
			if got := dropFailure(&stderr, c.err); got != c.exit {
				t.Fatalf("exit %d, want %d", got, c.exit)
			}
			text := stderr.String()
			if !strings.HasPrefix(text, "agent-snap: ") || !strings.Contains(text, c.mustContains) || strings.Contains(text, "Nothing was deleted.") != c.nothingGone {
				t.Fatalf("stderr %q", text)
			}
		})
	}
}
