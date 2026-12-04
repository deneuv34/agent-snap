//go:build !darwin && !linux

package snapshot

import "context"

func CheckDropSupport(context.Context) error { return ErrDropUnsupported }

func (s *Store) Drop(context.Context, string, string, func(DropPrompt) bool, func() bool) (DropResult, error) {
	return DropResult{}, ErrDropUnsupported
}
