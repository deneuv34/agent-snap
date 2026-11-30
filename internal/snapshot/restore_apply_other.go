//go:build !darwin && !linux

package snapshot

import "context"

// Restore refuses on every system but Darwin and Linux. Windows stays refused
// until a CI job shows that the write survives a console interrupt, a console
// close, and a forced termination of the core.
func (s *Store) Restore(_ context.Context, req RestoreRequest, _ func(RestoreStage, int), _ func(RestoreResult)) error {
	if err := req.check(); err != nil {
		return err
	}
	return ErrRestoreUnsupported
}
