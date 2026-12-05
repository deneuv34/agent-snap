package snapshot

import (
	"errors"
	"fmt"
	"runtime"
)

type DropOutcome string

const (
	DropDropped DropOutcome = "dropped"
	DropRefused DropOutcome = "refused"
	DropUnknown DropOutcome = "unknown"
)

const digestLength = 64

type DropTotals struct {
	Listed    int `json:"listed"`
	Unchanged int `json:"unchanged"`
	Changed   int `json:"changed"`
	Absent    int `json:"absent"`
}

// DropResult is the drop result object of section 8.8.
type DropResult struct {
	Outcome   DropOutcome `json:"outcome"`
	Namespace string      `json:"namespace"`
	Digest    string      `json:"digest"`
	Record    string      `json:"record"`
	GitExit   *int        `json:"git_exit,omitempty"`
	GitSignal string      `json:"git_signal,omitempty"`
	Totals    DropTotals  `json:"totals"`
	Left      []string    `json:"left,omitempty"`
	Error     *string     `json:"error,omitempty"`
}

// DropPrompt is what the person sees before the drop. Mapped tells a worktree
// whose path is unknown from a namespace that no worktree maps to.
type DropPrompt struct {
	Namespace NamespaceReport
	Mapped    bool
	Record    string
}

var (
	ErrNamespaceNotFound = errors.New("snapshot namespace not found")
	ErrBrokenRef         = errors.New("namespace holds a ref that Git cannot read")
	ErrNamespaceChanged  = errors.New("namespace changed since the report")
	ErrTooManyRefs       = errors.New("namespace holds more than 10001 refs")
	ErrRestoreRunning    = errors.New("a restore is running in the worktree")
	ErrDropDeclined      = errors.New("drop declined")
	ErrDropGitTooOld     = errors.New("drop needs git 2.30 or later")
	ErrDropUnsupported   = errors.New(unsupportedDropText(runtime.GOOS))
)

func unsupportedDropText(goos string) string {
	if goos == "windows" {
		return "drop is not supported on Windows yet"
	}
	return "drop is not supported on " + goos
}

func ValidNamespace(namespace string) bool { return isNamespace(namespace) }

func ValidDigest(digest string) bool { return len(digest) == digestLength && isLowerHex(digest) }

func tooManyRefs(namespace string) error {
	return fmt.Errorf("%w\nThese commands have none of the drop's checks. Keep the file as the record, and never leave out --no-deref.\n"+
		"git for-each-ref --format='delete %%(refname) %%(objectname)' %s%s/ > \"$HOME/drop-%s.txt\"\n"+
		"{ echo start; cat \"$HOME/drop-%s.txt\"; echo prepare; echo commit; } | git update-ref --no-deref --stdin",
		ErrTooManyRefs, refsPrefix, namespace, namespace, namespace)
}
