//go:build !darwin && !linux

package snapshot

import "context"

// Restore refuses until a Windows CI job shows that the write survives a
// console interrupt, a console close, and a forced termination of the core.
func (s *Store) Restore(_ context.Context, req RestoreRequest, _ func(RestoreStage, int)) (RestoreResult, error) {
	if err := req.check(); err != nil {
		return RestoreResult{}, err
	}
	return RestoreResult{}, ErrRestoreUnsupported
}
