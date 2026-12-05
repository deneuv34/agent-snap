//go:build !darwin && !linux

package snapshot

import "context"

func (s *Store) Restore(_ context.Context, req RestoreRequest, _ func(RestoreStage, int), _ func(RestoreResult)) error {
	if err := req.check(); err != nil {
		return err
	}
	return ErrRestoreUnsupported
}

func CheckRestoreMachine(context.Context) error { return ErrRestoreUnsupported }

func (s *Store) CheckRestoreSupport() error { return ErrRestoreUnsupported }
