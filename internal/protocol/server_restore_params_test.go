package protocol

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var restoreFormats = []string{"sha1", "sha256"}

func protocolRepoIn(t *testing.T, format string) string {
	t.Helper()
	if format == "sha1" {
		return protocolRepo(t)
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "file.txt"), []byte("initial\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"init", "-b", "main", "--object-format=" + format}, {"add", "file.txt"}, {"commit", "-m", "initial"}} {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(), "GIT_AUTHOR_NAME=Test", "GIT_AUTHOR_EMAIL=test@example.com", "GIT_COMMITTER_NAME=Test", "GIT_COMMITTER_EMAIL=test@example.com")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
	}
	return dir
}

func worktreeState(t *testing.T, dir string) map[string]string {
	t.Helper()
	files := map[string]string{}
	err := filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(dir, path)
		if err != nil {
			return err
		}
		switch {
		case rel == ".git":
			return filepath.SkipDir
		case d.IsDir():
			return nil
		}
		content, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		files[rel] = string(content)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return files
}

type restoreCase struct {
	dir    string
	before string
	backup string
	params map[string]any
}

func dirtyTheTree(t *testing.T, dir string) {
	t.Helper()
	writeFiles(t, dir, "file.txt", "new.txt")
	if err := os.Remove(filepath.Join(dir, "made.txt")); err != nil && !errors.Is(err, fs.ErrNotExist) {
		t.Fatal(err)
	}
}

func newRestoreCase(t *testing.T, dir string, paths ...string) restoreCase {
	t.Helper()
	before := createdID(t, dir)
	dirtyTheTree(t, dir)
	planParams := map[string]any{"cwd": dir, "id": before}
	if len(paths) > 0 {
		planParams["paths"] = paths
	}
	plan := planResult(t, planParams)
	created := serveRequestFor(t, 3, "snapshot.create", map[string]any{"cwd": dir, "reason": "restore backup", "source": "restore-backup"})
	backup := created["result"].(map[string]any)["id"].(string)
	detail := serveRequestFor(t, 4, "snapshot.get", map[string]any{"cwd": dir, "id": backup})
	if tree := detail["result"].(map[string]any)["tree"]; tree != plan["current_tree"] {
		t.Fatalf("the backup holds %v, the plan's current tree is %v", tree, plan["current_tree"])
	}
	params := map[string]any{
		"cwd": dir, "snapshot": before, "current_tree": plan["current_tree"], "result_tree": plan["result_tree"], "backup": backup,
	}
	if len(paths) > 0 {
		params["paths"] = paths
	}
	return restoreCase{dir: dir, before: before, backup: backup, params: params}
}

func (c restoreCase) request() string { return requestLine(1, "snapshot.restore", c.params) }

func decodeResponses(t *testing.T, output string) []map[string]any {
	t.Helper()
	var responses []map[string]any
	for _, line := range strings.Split(strings.TrimSpace(output), "\n") {
		if line == "" {
			continue
		}
		var response map[string]any
		if err := json.Unmarshal([]byte(line), &response); err != nil {
			t.Fatalf("response %q: %v", line, err)
		}
		responses = append(responses, response)
	}
	return responses
}

const restoreWait = 60 * time.Second

type restoreConn struct {
	t     *testing.T
	in    *io.PipeWriter
	lines chan string
	done  chan error
}

func startRestoreServer(t *testing.T, ctx context.Context) *restoreConn {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	c := &restoreConn{t: t, in: inW, lines: make(chan string, 16), done: make(chan error, 1)}
	go func() {
		err := ServeRestore(ctx, inR, outW)
		outW.Close()
		c.done <- err
	}()
	go func() {
		defer close(c.lines)
		scanner := bufio.NewScanner(outR)
		scanner.Buffer(make([]byte, 64*1024), 8*1024*1024)
		for scanner.Scan() {
			c.lines <- scanner.Text()
		}
	}()
	t.Cleanup(func() {
		inW.Close()
		outR.Close()
	})
	return c
}

func (c *restoreConn) send(line string) {
	c.t.Helper()
	if _, err := fmt.Fprintln(c.in, line); err != nil {
		c.t.Fatalf("write a request: %v", err)
	}
}

func (c *restoreConn) receive() map[string]any {
	c.t.Helper()
	select {
	case line, ok := <-c.lines:
		if !ok {
			c.t.Fatal("the server ended without an answer")
		}
		var response map[string]any
		if err := json.Unmarshal([]byte(line), &response); err != nil {
			c.t.Fatalf("response %q: %v", line, err)
		}
		return response
	case <-time.After(restoreWait):
		c.t.Fatal("no answer from ServeRestore")
		return nil
	}
}

func (c *restoreConn) wait() error {
	c.t.Helper()
	select {
	case err := <-c.done:
		return err
	case <-time.After(restoreWait):
		c.t.Fatal("ServeRestore did not return")
		return nil
	}
}

func serveRestoreLines(t *testing.T, lines ...string) []map[string]any {
	t.Helper()
	var out bytes.Buffer
	if err := ServeRestore(context.Background(), strings.NewReader(strings.Join(lines, "\n")+"\n"), &out); err != nil {
		t.Fatal(err)
	}
	return decodeResponses(t, out.String())
}

func restoreAnswer(t *testing.T, params map[string]any) map[string]any {
	t.Helper()
	server := startRestoreServer(t, context.Background())
	server.send(requestLine(1, "snapshot.restore", params))
	response := server.receive()
	if err := server.wait(); err != nil {
		t.Fatal(err)
	}
	return response
}

func wantError(t *testing.T, response map[string]any, code int, message string) {
	t.Helper()
	if got := errCode(t, response); got != float64(code) {
		t.Fatalf("code = %v, want %d: %v", got, code, response)
	}
	if got := errMessage(t, response); got != message {
		t.Fatalf("message = %q, want %q", got, message)
	}
	if _, answered := response["result"]; answered {
		t.Fatalf("an error response holds a result: %v", response)
	}
}

const (
	sha1Tree   = "0123456789abcdef0123456789abcdef01234567"
	sha256Tree = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
)

var restoreInvalidRows = []struct {
	name    string
	extra   map[string]any
	message string
}{
	{"unknown key", map[string]any{"limit": 5}, "unknown param: limit"},
	{"unknown key before bad cwd", map[string]any{"limit": 5, "cwd": 7}, "unknown param: limit"},
	{"id instead of snapshot", map[string]any{"id": wellFormedID}, "unknown param: id"},
	{"offset", map[string]any{"offset": 0}, "unknown param: offset"},
	{"missing cwd", map[string]any{"cwd": "<delete>"}, "missing required param: cwd"},
	{"missing snapshot", map[string]any{"snapshot": "<delete>"}, "missing required param: snapshot"},
	{"missing current_tree", map[string]any{"current_tree": "<delete>"}, "missing required param: current_tree"},
	{"missing result_tree", map[string]any{"result_tree": "<delete>"}, "missing required param: result_tree"},
	{"missing backup", map[string]any{"backup": "<delete>"}, "missing required param: backup"},
	{"blank cwd", map[string]any{"cwd": " "}, "param must be a non-empty string: cwd"},
	{"empty cwd", map[string]any{"cwd": ""}, "param must be a non-empty string: cwd"},
	{"numeric cwd", map[string]any{"cwd": 7}, "param must be a non-empty string: cwd"},
	{"null cwd", map[string]any{"cwd": nil}, "param must be a non-empty string: cwd"},
	{"blank snapshot", map[string]any{"snapshot": ""}, "param must be a non-empty string: snapshot"},
	{"numeric snapshot", map[string]any{"snapshot": 7}, "param must be a non-empty string: snapshot"},
	{"null snapshot", map[string]any{"snapshot": nil}, "param must be a non-empty string: snapshot"},
	{"blank backup", map[string]any{"backup": " "}, "param must be a non-empty string: backup"},
	{"numeric backup", map[string]any{"backup": 7}, "param must be a non-empty string: backup"},
	{"null backup", map[string]any{"backup": nil}, "param must be a non-empty string: backup"},
	{"revision as snapshot", map[string]any{"snapshot": "HEAD"}, "param must be a snapshot id: snapshot"},
	{"path as snapshot", map[string]any{"snapshot": "../latest"}, "param must be a snapshot id: snapshot"},
	{"revision as backup", map[string]any{"backup": "HEAD~1"}, "param must be a snapshot id: backup"},
	{"uppercase backup", map[string]any{"backup": strings.ToUpper(wellFormedID)}, "param must be a snapshot id: backup"},
	{"short current_tree", map[string]any{"current_tree": strings.Repeat("a", 39)}, "param must be an object id: current_tree"},
	{"long current_tree", map[string]any{"current_tree": strings.Repeat("a", 41)}, "param must be an object id: current_tree"},
	{"63-digit current_tree", map[string]any{"current_tree": strings.Repeat("a", 63)}, "param must be an object id: current_tree"},
	{"65-digit current_tree", map[string]any{"current_tree": strings.Repeat("a", 65)}, "param must be an object id: current_tree"},
	{"uppercase current_tree", map[string]any{"current_tree": strings.Repeat("A", 40)}, "param must be an object id: current_tree"},
	{"non-hex current_tree", map[string]any{"current_tree": strings.Repeat("g", 40)}, "param must be an object id: current_tree"},
	{"numeric current_tree", map[string]any{"current_tree": 7}, "param must be an object id: current_tree"},
	{"empty current_tree", map[string]any{"current_tree": ""}, "param must be an object id: current_tree"},
	{"null current_tree", map[string]any{"current_tree": nil}, "param must be an object id: current_tree"},
	{"short result_tree", map[string]any{"result_tree": strings.Repeat("a", 39)}, "param must be an object id: result_tree"},
	{"long result_tree", map[string]any{"result_tree": strings.Repeat("a", 65)}, "param must be an object id: result_tree"},
	{"uppercase result_tree", map[string]any{"result_tree": strings.Repeat("A", 64)}, "param must be an object id: result_tree"},
	{"numeric result_tree", map[string]any{"result_tree": 7}, "param must be an object id: result_tree"},
	{"empty result_tree", map[string]any{"result_tree": ""}, "param must be an object id: result_tree"},
	{"null result_tree", map[string]any{"result_tree": nil}, "param must be an object id: result_tree"},
	{"bad cwd before bad snapshot", map[string]any{"cwd": " ", "snapshot": "HEAD"}, "param must be a non-empty string: cwd"},
	{"bad snapshot before bad current_tree", map[string]any{"snapshot": "HEAD", "current_tree": 7}, "param must be a snapshot id: snapshot"},
	{"bad current_tree before bad result_tree", map[string]any{"current_tree": 7, "result_tree": 7}, "param must be an object id: current_tree"},
	{"bad result_tree before bad backup", map[string]any{"result_tree": 7, "backup": "HEAD"}, "param must be an object id: result_tree"},
	{"bad backup before bad paths", map[string]any{"backup": "HEAD", "paths": []any{}}, "param must be a snapshot id: backup"},
	{"paths is a string", map[string]any{"paths": "src"}, "param must be an array of strings: paths"},
	{"paths is null", map[string]any{"paths": nil}, "param must be an array of strings: paths"},
	{"paths is an object", map[string]any{"paths": map[string]any{"a": 1}}, "param must be an array of strings: paths"},
	{"paths holds a number", map[string]any{"paths": []any{"a", 1}}, "param must be an array of strings: paths"},
	{"paths holds null", map[string]any{"paths": []any{nil}}, "param must be an array of strings: paths"},
	{"empty paths", map[string]any{"paths": []any{}}, "param must hold 1 to 100 paths: paths"},
	{"101 paths", map[string]any{"paths": numberedPaths(101)}, "param must hold 1 to 100 paths: paths"},
	{"empty segment", map[string]any{"paths": []any{"a//b"}}, "param must hold only repository paths: paths"},
	{"blank path", map[string]any{"paths": []any{""}}, "param must hold only repository paths: paths"},
	{"parent segment", map[string]any{"paths": []any{"a/../b"}}, "param must hold only repository paths: paths"},
	{"NUL byte", map[string]any{"paths": []any{"a\x00b"}}, "param must hold only repository paths: paths"},
	{"parent covers child", map[string]any{"paths": []any{"src", "src/a"}}, "param must not hold overlapping paths: paths"},
	{"duplicate path", map[string]any{"paths": []any{"src", "src"}}, "param must not hold overlapping paths: paths"},
}

func changed(base, changes map[string]any) map[string]any {
	params := maps.Clone(base)
	for key, value := range changes {
		if value == "<delete>" {
			delete(params, key)
		} else {
			params[key] = value
		}
	}
	return params
}

func TestServeRestoreValidatesParamsBeforeResolvingTheRepository(t *testing.T) {
	base := map[string]any{
		"cwd": "/not/a/repo", "snapshot": wellFormedID, "current_tree": sha1Tree, "result_tree": sha1Tree, "backup": otherWellFormedID,
	}
	for _, tc := range restoreInvalidRows {
		t.Run(tc.name, func(t *testing.T) {
			wantError(t, restoreAnswer(t, changed(base, tc.extra)), CodeInvalidParams, tc.message)
		})
	}
}

func TestServeRestoreRefusesEveryInvalidParamAndLeavesTheWorkingTreeAlone(t *testing.T) {
	c := newRestoreCase(t, protocolRepo(t))
	dirty := worktreeState(t, c.dir)
	for _, tc := range restoreInvalidRows {
		t.Run(tc.name, func(t *testing.T) {
			wantError(t, restoreAnswer(t, changed(c.params, tc.extra)), CodeInvalidParams, tc.message)
			if !maps.Equal(dirty, worktreeState(t, c.dir)) {
				t.Fatal("a refused request changed the working tree")
			}
		})
	}
}

func TestServeRestoreAcceptsObjectIdsOfBothLengthsAndPathsThenResolvesTheRepository(t *testing.T) {
	for name, tree := range map[string]string{"sha1": sha1Tree, "sha256": sha256Tree} {
		t.Run(name, func(t *testing.T) {
			params := map[string]any{
				"cwd": "/not/a/repo", "snapshot": wellFormedID, "current_tree": tree, "result_tree": tree, "backup": otherWellFormedID, "paths": []any{"a", "b/c"},
			}
			response := restoreAnswer(t, params)
			if got := errCode(t, response); got != CodeInternalError {
				t.Fatalf("code = %v, want %d: %v", got, CodeInternalError, response)
			}
			if got := errMessage(t, response); !strings.HasPrefix(got, "find git repository") {
				t.Fatalf("message = %q, want the repository lookup to fail", got)
			}
		})
	}
}

func TestServeAnswersSnapshotRestoreWithMethodNotFound(t *testing.T) {
	c := newRestoreCase(t, protocolRepo(t))
	dirty := worktreeState(t, c.dir)

	wantError(t, serveRequest(t, c.request()), CodeMethodNotFound, "method not found")

	if !maps.Equal(dirty, worktreeState(t, c.dir)) {
		t.Fatal("the shared serve changed the working tree")
	}
}
