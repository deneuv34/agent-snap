package ptytest

import (
	"fmt"
	"os"
	"unsafe"
)

const (
	tiocPTYGRANT = 0x20007454
	tiocPTYUNLK  = 0x20007452
	tiocPTYGNAME = 0x40807453
)

func subsidiaryName(master *os.File) (string, error) {
	if err := ioctl(master, tiocPTYGRANT, nil); err != nil {
		return "", fmt.Errorf("grant pseudo-terminal: %w", err)
	}
	if err := ioctl(master, tiocPTYUNLK, nil); err != nil {
		return "", fmt.Errorf("unlock pseudo-terminal: %w", err)
	}
	var name [128]byte
	if err := ioctl(master, tiocPTYGNAME, unsafe.Pointer(&name[0])); err != nil {
		return "", fmt.Errorf("name pseudo-terminal: %w", err)
	}
	for i, b := range name {
		if b == 0 {
			return string(name[:i]), nil
		}
	}
	return "", fmt.Errorf("name pseudo-terminal: unterminated name")
}
