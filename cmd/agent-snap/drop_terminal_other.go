//go:build !darwin && !linux

package main

import (
	"errors"
	"os"
)

func openTerminal() (*os.File, error) { return nil, errors.New(needsTerminal) }
