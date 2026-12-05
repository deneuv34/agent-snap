package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

const childWait = 60 * time.Second

func asMain(args ...string) *exec.Cmd {
	cmd := exec.Command(os.Args[0], args...)
	cmd.Env = append(os.Environ(), runAsMainEnv+"=1")
	return cmd
}

func waitFor(t *testing.T, cmd *exec.Cmd) error {
	t.Helper()
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		return err
	case <-time.After(childWait):
		_ = cmd.Process.Kill()
		t.Fatal("the process did not exit")
		return nil
	}
}

func TestServeTakesNoArgumentButExactlyRestore(t *testing.T) {
	for _, args := range [][]string{
		{"serve", "-restore"},
		{"serve", "--restore=1"},
		{"serve", "--restore", "x"},
		{"serve", "--restore", "--restore"},
		{"serve", "--restore", ""},
		{"serve", "x"},
		{"serve", "restore"},
		{"serve", "--Restore"},
	} {
		t.Run(strings.Join(args, " "), func(t *testing.T) {
			cmd := asMain(args...)
			stdin, err := cmd.StdinPipe()
			if err != nil {
				t.Fatal(err)
			}
			var stdout, stderr bytes.Buffer
			cmd.Stdout, cmd.Stderr = &stdout, &stderr
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { stdin.Close() })

			err = waitFor(t, cmd)

			var exit *exec.ExitError
			if !errors.As(err, &exit) || exit.ExitCode() != 1 {
				t.Fatalf("exit = %v, want status 1 with the input still open", err)
			}
			if stdout.Len() != 0 {
				t.Fatalf("a refused argument list wrote %q to standard output", stdout.String())
			}
			if want := `agent-snap: command "serve" takes no arguments or exactly --restore`; !strings.Contains(stderr.String(), want) {
				t.Fatalf("standard error = %q, want it to hold %q", stderr.String(), want)
			}
		})
	}
}

func TestServeRestoreAnswersPingAndEndsWithItsInput(t *testing.T) {
	cmd := asMain("serve", "--restore")
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { stdin.Close() })

	if _, err := stdin.Write([]byte(`{"id":1,"method":"ping"}` + "\n")); err != nil {
		t.Fatal(err)
	}
	var ping struct {
		ID     int               `json:"id"`
		Result map[string]string `json:"result"`
	}
	line, err := bufio.NewReader(stdout).ReadBytes('\n')
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(line, &ping); err != nil {
		t.Fatalf("ping answer %q: %v", line, err)
	}
	if ping.ID != 1 || ping.Result["status"] != "ok" || ping.Result["restore"] == "" {
		t.Fatalf("ping answer: %s", line)
	}

	stdin.Close()
	if err := waitFor(t, cmd); err != nil {
		t.Fatalf("serve --restore at the end of its input: %v", err)
	}
}
