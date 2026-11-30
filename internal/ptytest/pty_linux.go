package ptytest

import (
	"fmt"
	"os"
	"syscall"
	"unsafe"
)

func subsidiaryName(master *os.File) (string, error) {
	var unlock int32
	if err := ioctl(master, syscall.TIOCSPTLCK, unsafe.Pointer(&unlock)); err != nil {
		return "", fmt.Errorf("unlock pseudo-terminal: %w", err)
	}
	var number uint32
	if err := ioctl(master, syscall.TIOCGPTN, unsafe.Pointer(&number)); err != nil {
		return "", fmt.Errorf("name pseudo-terminal: %w", err)
	}
	return fmt.Sprintf("/dev/pts/%d", number), nil
}
