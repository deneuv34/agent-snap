//go:build windows

package main

import (
	"errors"
	"os"
	"os/exec"
	"strings"
	"testing"
)

func TestCLIDropOnWindows(t *testing.T) {
	t.Run("drop refuses on Windows", func(t *testing.T) {
		exe, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command(exe, "drop", testNamespace, "--digest", testDigest)
		cmd.Env = append(os.Environ(), runAsMainEnv+"=1")

		out, err := cmd.CombinedOutput()

		var exit *exec.ExitError
		if !errors.As(err, &exit) || exit.ExitCode() != 1 || !strings.Contains(string(out), "drop is not supported on Windows") {
			t.Fatalf("got %v, output %q", err, out)
		}
	})
}
