//go:build darwin || linux

package ptytest

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

// Streams selects which of a child's standard streams are the terminal.
type Streams uint8

const (
	Stdin Streams = 1 << iota
	Stdout
	Stderr
	AllStreams = Stdin | Stdout | Stderr
)

const interrupt = 0x03

// Terminal is the controlling side of a pseudo-terminal. Every method is safe
// to call from several goroutines.
type Terminal struct {
	master *os.File
	done   chan struct{}

	mu      sync.Mutex
	sub     *os.File
	output  bytes.Buffer
	changed chan struct{}
}

// Open creates a pseudo-terminal and starts reading what is written to it.
func Open() (*Terminal, error) {
	master, err := os.OpenFile("/dev/ptmx", os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		return nil, fmt.Errorf("open /dev/ptmx: %w", err)
	}
	name, err := subsidiaryName(master)
	if err != nil {
		master.Close()
		return nil, err
	}
	sub, err := os.OpenFile(name, os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		master.Close()
		return nil, fmt.Errorf("open %s: %w", name, err)
	}
	t := &Terminal{master: master, sub: sub, done: make(chan struct{}), changed: make(chan struct{})}
	go t.collect()
	return t, nil
}

// Start runs cmd in a new session whose controlling terminal is the
// pseudo-terminal, and gives it the terminal as each stream in on. A stream
// outside on keeps whatever cmd already sets, so a child can hold pipes and
// still open /dev/tty. Start may be called once.
func (t *Terminal) Start(cmd *exec.Cmd, on Streams) error {
	t.mu.Lock()
	sub := t.sub
	t.mu.Unlock()
	if sub == nil {
		return errors.New("ptytest: terminal already started or closed")
	}
	if on&Stdin != 0 {
		cmd.Stdin = sub
	}
	if on&Stdout != 0 {
		cmd.Stdout = sub
	}
	if on&Stderr != 0 {
		cmd.Stderr = sub
	}
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.Setsid = true
	cmd.SysProcAttr.Setctty = true
	cmd.SysProcAttr.Ctty = 3 + len(cmd.ExtraFiles)
	cmd.ExtraFiles = append(cmd.ExtraFiles, sub)
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start %s: %w", cmd.Path, err)
	}
	t.mu.Lock()
	t.sub = nil
	t.mu.Unlock()
	return sub.Close()
}

// Write types bytes at the terminal, as a person would.
func (t *Terminal) Write(p []byte) (int, error) {
	return t.master.Write(p)
}

// Interrupt types ^C. The terminal turns it into SIGINT for the foreground
// process group.
func (t *Terminal) Interrupt() error {
	_, err := t.master.Write([]byte{interrupt})
	return err
}

// HangUp closes the controlling side. The child sees a hang-up, and its
// writes to the terminal fail. Output keeps what was read before.
func (t *Terminal) HangUp() error {
	err := t.master.Close()
	if errors.Is(err, os.ErrClosed) {
		return nil
	}
	return err
}

// Output returns everything the child has printed so far, with the terminal's
// echo of what was typed.
func (t *Terminal) Output() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.output.String()
}

// WaitOutput blocks until Output contains want or the timeout passes.
func (t *Terminal) WaitOutput(want string, timeout time.Duration) error {
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	for {
		t.mu.Lock()
		got := t.output.String()
		changed := t.changed
		t.mu.Unlock()
		if strings.Contains(got, want) {
			return nil
		}
		select {
		case <-changed:
		case <-t.done:
			t.mu.Lock()
			got = t.output.String()
			t.mu.Unlock()
			if strings.Contains(got, want) {
				return nil
			}
			return fmt.Errorf("ptytest: terminal ended before %q; output %q", want, got)
		case <-timer.C:
			return fmt.Errorf("ptytest: no %q within %s; output %q", want, timeout, got)
		}
	}
}

// Close hangs up, releases every descriptor, and waits for the reader to end.
// Wait for the child first, because Close hangs it up.
func (t *Terminal) Close() error {
	t.mu.Lock()
	sub := t.sub
	t.sub = nil
	t.mu.Unlock()
	err := t.HangUp()
	if sub != nil {
		if subErr := sub.Close(); err == nil {
			err = subErr
		}
	}
	<-t.done
	return err
}

func (t *Terminal) collect() {
	defer close(t.done)
	buf := make([]byte, 4096)
	for {
		n, err := t.master.Read(buf)
		if n > 0 {
			t.mu.Lock()
			t.output.Write(buf[:n])
			close(t.changed)
			t.changed = make(chan struct{})
			t.mu.Unlock()
		}
		if err != nil {
			return
		}
	}
}

func ioctl(f *os.File, request uintptr, arg unsafe.Pointer) error {
	raw, err := f.SyscallConn()
	if err != nil {
		return err
	}
	var errno syscall.Errno
	if err := raw.Control(func(fd uintptr) {
		_, _, errno = syscall.Syscall(syscall.SYS_IOCTL, fd, request, uintptr(arg))
	}); err != nil {
		return err
	}
	if errno != 0 {
		return errno
	}
	return nil
}
