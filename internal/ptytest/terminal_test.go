//go:build darwin || linux

package ptytest

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"os/signal"
	"strings"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

const (
	childEnv    = "PTYTEST_CHILD"
	waitTimeout = 10 * time.Second
)

func TestMain(m *testing.M) {
	if mode := os.Getenv(childEnv); mode != "" {
		os.Exit(runChild(mode))
	}
	os.Exit(m.Run())
}

func runChild(mode string) int {
	switch mode {
	case "session":
		if sid, errno := sessionID(); errno != 0 || sid != os.Getpid() {
			return 1
		}
		return 0
	case "tty":
		tty, err := os.OpenFile("/dev/tty", os.O_RDWR, 0)
		if err != nil {
			return 1
		}
		tty.Close()
		return 0
	case "sigint":
		signals := make(chan os.Signal, 1)
		signal.Notify(signals, syscall.SIGINT)
		os.Stdout.WriteString("ready\n")
		select {
		case <-signals:
			os.Stdout.WriteString("got-sigint\n")
			return 0
		case <-time.After(waitTimeout):
			return 2
		}
	case "hangup":
		signals := make(chan os.Signal, 1)
		signal.Notify(signals, syscall.SIGHUP)
		os.Stdout.WriteString("ready\n")
		select {
		case <-signals:
		case <-time.After(waitTimeout):
			return 2
		}
		if _, err := os.Stdout.WriteString("after-hangup\n"); err == nil {
			return 3
		}
		return 0
	case "print":
		os.Stdout.WriteString("hello from child\n")
		return 0
	}
	return 99
}

func sessionID() (int, syscall.Errno) {
	sid, _, errno := syscall.RawSyscall(syscall.SYS_GETSID, 0, 0, 0)
	return int(sid), errno
}

func terminalFDs() int {
	count := 0
	for fd := 0; fd < 256; fd++ {
		var size [4]uint16
		_, _, errno := syscall.RawSyscall(syscall.SYS_IOCTL, uintptr(fd), syscall.TIOCGWINSZ, uintptr(unsafe.Pointer(&size)))
		if errno == 0 {
			count++
		}
	}
	return count
}

func helper(t *testing.T, mode string) *exec.Cmd {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(exe)
	cmd.Env = append(os.Environ(), childEnv+"="+mode, "GORACE=atexit_sleep_ms=0")
	return cmd
}

func openTerminal(t *testing.T) *Terminal {
	t.Helper()
	term, err := Open()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { term.Close() })
	return term
}

func waitChild(t *testing.T, cmd *exec.Cmd) error {
	t.Helper()
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		return err
	case <-time.After(waitTimeout):
		cmd.Process.Kill()
		<-done
		t.Fatal("child did not exit in time")
		return nil
	}
}

func exitCode(err error) int {
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return exit.ExitCode()
	}
	if err != nil {
		return -1
	}
	return 0
}

func TestAllStreamsAreTerminals(t *testing.T) {
	term := openTerminal(t)
	cmd := exec.Command("sh", "-c", "test -t 0 && test -t 1 && test -t 2")
	if err := term.Start(cmd, AllStreams); err != nil {
		t.Fatal(err)
	}
	if err := waitChild(t, cmd); err != nil {
		t.Fatalf("a stream is not a terminal: %v", err)
	}
}

func TestStreamsOutsideOnStayPipes(t *testing.T) {
	for _, tc := range []struct {
		name string
		on   Streams
		want string
	}{
		{"stdin piped", Stdout | Stderr, "! test -t 0 && test -t 1 && test -t 2"},
		{"stdout piped", Stdin | Stderr, "test -t 0 && ! test -t 1 && test -t 2"},
		{"stderr piped", Stdin | Stdout, "test -t 0 && test -t 1 && ! test -t 2"},
		{"stdout and stderr piped", Stdin, "test -t 0 && ! test -t 1 && ! test -t 2"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			term := openTerminal(t)
			cmd := exec.Command("sh", "-c", tc.want)
			if tc.on&Stdin == 0 {
				cmd.Stdin = strings.NewReader("")
			}
			if tc.on&Stdout == 0 {
				cmd.Stdout = &bytes.Buffer{}
			}
			if tc.on&Stderr == 0 {
				cmd.Stderr = &bytes.Buffer{}
			}
			if err := term.Start(cmd, tc.on); err != nil {
				t.Fatal(err)
			}
			if err := waitChild(t, cmd); err != nil {
				t.Fatalf("stream mix is wrong: %v", err)
			}
		})
	}
}

func TestDevTTYOpensWithEveryStreamPiped(t *testing.T) {
	for _, tc := range []struct {
		name string
		on   Streams
	}{
		{"all piped", 0},
		{"stdin terminal", Stdin},
		{"stdout terminal", Stdout},
		{"stderr terminal", Stderr},
		{"stdin piped", Stdout | Stderr},
		{"stdout piped", Stdin | Stderr},
		{"stderr piped", Stdin | Stdout},
	} {
		t.Run(tc.name, func(t *testing.T) {
			term := openTerminal(t)
			cmd := helper(t, "tty")
			if tc.on&Stdin == 0 {
				cmd.Stdin = strings.NewReader("")
			}
			if tc.on&Stdout == 0 {
				cmd.Stdout = &bytes.Buffer{}
			}
			if tc.on&Stderr == 0 {
				cmd.Stderr = &bytes.Buffer{}
			}
			if err := term.Start(cmd, tc.on); err != nil {
				t.Fatal(err)
			}
			if err := waitChild(t, cmd); err != nil {
				t.Fatalf("/dev/tty did not open: %v", err)
			}
		})
	}
}

func TestChildLeadsItsOwnSession(t *testing.T) {
	term := openTerminal(t)
	cmd := helper(t, "session")
	if err := term.Start(cmd, AllStreams); err != nil {
		t.Fatal(err)
	}
	if err := waitChild(t, cmd); err != nil {
		t.Fatalf("child is not a session leader: %v", err)
	}
}

func TestInterruptReachesChildAsSIGINT(t *testing.T) {
	term := openTerminal(t)
	cmd := helper(t, "sigint")
	if err := term.Start(cmd, AllStreams); err != nil {
		t.Fatal(err)
	}
	if err := term.WaitOutput("ready", waitTimeout); err != nil {
		cmd.Process.Kill()
		waitChild(t, cmd)
		t.Fatal(err)
	}
	if err := term.Interrupt(); err != nil {
		t.Fatal(err)
	}
	err := waitChild(t, cmd)
	if code := exitCode(err); code != 0 {
		t.Fatalf("child exit %d, want 0: %v", code, err)
	}
	if err := term.WaitOutput("got-sigint", waitTimeout); err != nil {
		t.Fatal(err)
	}
}

func TestHangUpEndsTheChildsTerminal(t *testing.T) {
	term := openTerminal(t)
	cmd := helper(t, "hangup")
	if err := term.Start(cmd, AllStreams); err != nil {
		t.Fatal(err)
	}
	if err := term.WaitOutput("ready", waitTimeout); err != nil {
		cmd.Process.Kill()
		waitChild(t, cmd)
		t.Fatal(err)
	}
	if err := term.HangUp(); err != nil {
		t.Fatal(err)
	}
	err := waitChild(t, cmd)
	switch code := exitCode(err); code {
	case 0:
	case 2:
		t.Fatal("child never saw SIGHUP")
	case 3:
		t.Fatal("child wrote to its terminal after the hang-up")
	default:
		t.Fatalf("child exit %d: %v", code, err)
	}
	if _, err := term.Write([]byte("x")); err == nil {
		t.Fatal("write to a hung-up terminal succeeded")
	}
	if !strings.Contains(term.Output(), "ready") {
		t.Fatalf("output lost after hang-up: %q", term.Output())
	}
}

func TestOutputReadsWhatTheChildPrinted(t *testing.T) {
	term := openTerminal(t)
	cmd := helper(t, "print")
	if err := term.Start(cmd, AllStreams); err != nil {
		t.Fatal(err)
	}
	if err := waitChild(t, cmd); err != nil {
		t.Fatal(err)
	}
	if err := term.WaitOutput("hello from child", waitTimeout); err != nil {
		t.Fatal(err)
	}
	if got := term.Output(); !strings.Contains(got, "hello from child\r\n") {
		t.Fatalf("output %q misses the child's line", got)
	}
}

func TestWaitOutputTimesOutAndReportsOutput(t *testing.T) {
	term := openTerminal(t)
	cmd := helper(t, "print")
	if err := term.Start(cmd, AllStreams); err != nil {
		t.Fatal(err)
	}
	waitChild(t, cmd)
	err := term.WaitOutput("never printed", 100*time.Millisecond)
	if err == nil || !strings.Contains(err.Error(), "hello from child") {
		t.Fatalf("want an error that carries the output, got %v", err)
	}
}

func TestStartTwiceFails(t *testing.T) {
	term := openTerminal(t)
	first := exec.Command("true")
	if err := term.Start(first, AllStreams); err != nil {
		t.Fatal(err)
	}
	waitChild(t, first)
	if err := term.Start(exec.Command("true"), AllStreams); err == nil {
		t.Fatal("second Start succeeded")
	}
}

func TestStartFailureLeavesTheTerminalClosable(t *testing.T) {
	term, err := Open()
	if err != nil {
		t.Fatal(err)
	}
	if err := term.Start(exec.Command("/nonexistent/ptytest"), AllStreams); err == nil {
		t.Fatal("Start of a missing program succeeded")
	}
	if err := term.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestCloseReleasesDescriptorsAndReader(t *testing.T) {
	open := func() int {
		count := 0
		for fd := 0; fd < 256; fd++ {
			if _, _, errno := syscall.RawSyscall(syscall.SYS_FCNTL, uintptr(fd), syscall.F_GETFD, 0); errno == 0 {
				count++
			}
		}
		return count
	}
	warm, err := Open()
	if err != nil {
		t.Fatal(err)
	}
	warm.Close()
	before := open()
	terminals := terminalFDs()
	for range 3 {
		term, err := Open()
		if err != nil {
			t.Fatal(err)
		}
		cmd := helper(t, "print")
		if err := term.Start(cmd, AllStreams); err != nil {
			t.Fatal(err)
		}
		if held := terminalFDs() - terminals; held != 1 {
			t.Fatalf("a started terminal holds %d descriptors, want only the controlling side", held)
		}
		waitChild(t, cmd)
		select {
		case <-term.done:
		case <-time.After(waitTimeout):
			t.Fatal("reader did not end after the child exited")
		}
		if err := term.Close(); err != nil {
			t.Fatal(err)
		}
		select {
		case <-term.done:
		default:
			t.Fatal("reader still running after Close")
		}
		if err := term.Close(); err != nil {
			t.Fatalf("second Close: %v", err)
		}
	}
	if after := open(); after != before {
		t.Fatalf("descriptors: %d before, %d after", before, after)
	}
}

func TestCloseWithoutStartEndsReader(t *testing.T) {
	term, err := Open()
	if err != nil {
		t.Fatal(err)
	}
	if err := term.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-term.done:
	default:
		t.Fatal("reader still running after Close")
	}
}
