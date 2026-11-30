package snapshot

// RestoreOutcome is what a restore reports once its write started. A refusal
// before the write is an error and never an outcome.
type RestoreOutcome string

const (
	OutcomeApplied RestoreOutcome = "applied"
	OutcomeStopped RestoreOutcome = "stopped"
	OutcomeUnknown RestoreOutcome = "unknown"
)
