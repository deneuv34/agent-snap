package snapshot

import (
	"errors"
	"fmt"
	"runtime"
)

// A refusal before the write is an error, never an outcome.
type RestoreOutcome string

const (
	OutcomeApplied        RestoreOutcome = "applied"
	OutcomeAlreadyApplied RestoreOutcome = "already_applied"
	OutcomeStopped        RestoreOutcome = "stopped"
	OutcomeUnknown        RestoreOutcome = "unknown"
)

// RestoreStage names what a restore runs when it discards a stop signal, paired
// with the process group that the lock file names.
type RestoreStage string

const (
	StageWrite RestoreStage = "write"
	StageCheck RestoreStage = "check"
)

// RestoreRequest refuses an unset Scope, so omitted input never restores the
// whole tree.
type RestoreRequest struct {
	Snapshot    string
	Backup      string
	Scope       Scope
	CurrentTree string
	ResultTree  string
}

type RestoreTotals struct {
	Planned   int `json:"planned"`
	AtTarget  int `json:"at_target"`
	AtCurrent int `json:"at_current"`
	AtNeither int `json:"at_neither"`
	Unplanned int `json:"unplanned"`
}

// RestoreResult is the restore result object of section 8.6. Each path list
// holds the first restoreListLimit paths of its kind, and its total is in
// Totals.
type RestoreResult struct {
	Outcome     RestoreOutcome `json:"outcome"`
	Snapshot    PlanSnapshot   `json:"snapshot"`
	Backup      PlanSnapshot   `json:"backup"`
	Paths       []string       `json:"paths,omitempty"`
	CurrentTree string         `json:"current_tree"`
	ResultTree  string         `json:"result_tree"`
	AfterTree   string         `json:"after_tree,omitempty"`
	Error       string         `json:"error,omitempty"`
	Totals      RestoreTotals  `json:"totals"`
	AtTarget    []string       `json:"at_target"`
	AtCurrent   []string       `json:"at_current"`
	AtNeither   []string       `json:"at_neither"`
	Unplanned   []string       `json:"unplanned"`
}

const restoreListLimit = 100

var (
	ErrRestoreBusy        = errors.New("another restore is running in this worktree")
	ErrNotApplicable      = errors.New("restore plan is not applicable")
	ErrBackupMismatch     = errors.New("backup does not match current_tree")
	ErrResultMismatch     = errors.New("restore plan does not match result_tree")
	ErrGitTooOld          = errors.New("restore needs git 2.30 or later")
	ErrOneFileSystem      = errors.New("restore needs the git directory and the restored files on one file system")
	ErrRestoreUnsupported = errors.New(unsupportedRestoreText(runtime.GOOS))

	// Both answer -32002, as ErrStale does, and say which check refused.
	ErrPlannedFileChanged error = staleError("a planned file changed during the restore")
	ErrConfigChanged      error = staleError("repository configuration changed during the restore")
)

// FR-16 fixes the Windows text, which a client acts on.
func unsupportedRestoreText(goos string) string {
	if goos == "windows" {
		return "restore is not supported on Windows yet"
	}
	return "restore is not supported on " + goos
}

type staleError string

func (e staleError) Error() string { return string(e) }

func (staleError) Is(target error) bool { return target == ErrStale }

// cancelledError keeps the cause reachable for errors.Is while its text stays
// the fixed message that the caller acts on.
type cancelledError struct{ cause error }

func (cancelledError) Error() string { return "restore cancelled before the write" }

func (e cancelledError) Unwrap() error { return e.cause }

func (q RestoreRequest) check() error {
	switch {
	case q.Scope.unset():
		return fmt.Errorf("restore: %w: pass WholeTree() to restore every path", ErrNoScope)
	case !ValidID(q.Snapshot):
		return fmt.Errorf("%w: %q", ErrInvalidID, q.Snapshot)
	case !ValidID(q.Backup):
		return fmt.Errorf("%w: %q", ErrInvalidID, q.Backup)
	case !ValidObjectID(q.CurrentTree):
		return fmt.Errorf("invalid restore request: current tree %q is not an object id", q.CurrentTree)
	case !ValidObjectID(q.ResultTree):
		return fmt.Errorf("invalid restore request: result tree %q is not an object id", q.ResultTree)
	}
	return nil
}
