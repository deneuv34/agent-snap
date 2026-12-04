//go:build darwin || linux

package main

import (
	"errors"
	"os"
	"syscall"
	"unsafe"
)

// TIOCGPGRP succeeds only on the calling process's controlling terminal, but
// macOS also answers it on a pipe, so TIOCGWINSZ, which only a terminal
// answers, checks that the stream is one.
func openTerminal() (*os.File, error) {
	for _, f := range []*os.File{os.Stdin, os.Stdout, os.Stderr} {
		var size [4]uint16
		var group int32
		if !ioctlSucceeds(f, syscall.TIOCGWINSZ, unsafe.Pointer(&size)) || !ioctlSucceeds(f, syscall.TIOCGPGRP, unsafe.Pointer(&group)) {
			return nil, errors.New(needsTerminal)
		}
	}
	return os.OpenFile("/dev/tty", os.O_RDWR, 0)
}

func ioctlSucceeds(f *os.File, request uintptr, arg unsafe.Pointer) bool {
	raw, err := f.SyscallConn()
	if err != nil {
		return false
	}
	var errno syscall.Errno
	if err := raw.Control(func(fd uintptr) {
		_, _, errno = syscall.Syscall(syscall.SYS_IOCTL, fd, request, uintptr(arg))
	}); err != nil {
		return false
	}
	return errno == 0
}
