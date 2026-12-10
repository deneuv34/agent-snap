package main

import (
	"fmt"
	"strings"
	"time"

	"github.com/deneuv34/agent-snap/internal/snapshot"
)

const restoreSummaryListLimit = 20

func isShellSafePath(p string) bool {
	if p == "" || p[0] == '-' {
		return false
	}
	for i := range len(p) {
		c := p[i]
		ok := c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' ||
			c == '.' || c == '_' || c == '/' || c == '@' || c == '+' || c == '-'
		if !ok {
			return false
		}
	}
	return true
}

func allShellSafePaths(paths []string) bool {
	if len(paths) == 0 {
		return false
	}
	for _, p := range paths {
		if !isShellSafePath(p) {
			return false
		}
	}
	return true
}

func quotedPathList(paths []string) string {
	quoted := make([]string, len(paths))
	for i, p := range paths {
		quoted[i] = quoteValue(p)
	}
	return strings.Join(quoted, ", ")
}

func formatCommandWithScope(base string, paths []string, cwd string, includeAll bool) string {
	var b strings.Builder
	b.WriteString(base)
	var notes []string
	if cwd != "" {
		if isShellSafePath(cwd) {
			fmt.Fprintf(&b, " --cwd %s", cwd)
		} else {
			notes = append(notes, fmt.Sprintf("--cwd for directory: %s", quoteValue(cwd)))
		}
	}
	if len(paths) == 0 {
		if includeAll {
			b.WriteString(" --all")
		}
	} else if allShellSafePaths(paths) {
		for _, p := range paths {
			fmt.Fprintf(&b, " --path %s", p)
		}
	} else {
		notes = append(notes, fmt.Sprintf("--path for each scope path: %s", quotedPathList(paths)))
	}
	if len(notes) > 0 {
		fmt.Fprintf(&b, " (pass %s)", strings.Join(notes, " and "))
	}
	return b.String()
}

func restorePlanCommand(id string, paths []string, cwd string) string {
	return formatCommandWithScope("agent-snap restore-plan "+id, paths, cwd, false)
}

func restoreApplyCommand(id string, paths []string, cwd string) string {
	return formatCommandWithScope("agent-snap restore "+id, paths, cwd, true)
}

func restoreDiffCommand(backupID, snapshotID, cwd string) string {
	return formatCommandWithScope(fmt.Sprintf("agent-snap diff %s %s", backupID, snapshotID), nil, cwd, false)
}

func formatPlanTotals(t snapshot.PlanTotals) string {
	return fmt.Sprintf(
		"%d entries: %d create, %d modify, %d type_change, %d delete; %d staged, %d unstaged, %d untracked, %d blocked",
		t.Entries, t.Create, t.Modify, t.TypeChange, t.Delete, t.Staged, t.Unstaged, t.Untracked, t.Blocked,
	)
}

func formatPlanEntry(e snapshot.PlanEntry) string {
	var flags []string
	if e.Staged {
		flags = append(flags, "staged")
	}
	if e.Unstaged {
		flags = append(flags, "unstaged")
	}
	if e.Untracked {
		flags = append(flags, "untracked")
	}
	var b strings.Builder
	fmt.Fprintf(&b, "  %s  %s", e.Action, quoteValue(e.Path))
	if len(flags) > 0 {
		fmt.Fprintf(&b, "  [%s]", strings.Join(flags, ", "))
	}
	if e.Blocker != "" {
		fmt.Fprintf(&b, "  blocker: %s", e.Blocker)
	}
	b.WriteByte('\n')
	return b.String()
}

func restoreBlockedText(plan snapshot.RestorePlan, cwd string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "agent-snap: restore plan is not applicable. %s\n", nothingWritten)
	if len(plan.Blockers) > 0 {
		blockers := make([]string, len(plan.Blockers))
		for i, bl := range plan.Blockers {
			blockers[i] = string(bl)
		}
		fmt.Fprintf(&b, "  repository blockers: %s\n", strings.Join(blockers, ", "))
	}
	if len(plan.Unmatched) > 0 {
		b.WriteString("  unmatched paths:\n")
		for _, p := range plan.Unmatched {
			fmt.Fprintf(&b, "    %s\n", quoteValue(p))
		}
	}
	shownBlocked := 0
	for _, e := range plan.Entries {
		if e.Blocker == "" {
			continue
		}
		if shownBlocked == 0 {
			b.WriteString("  blocked entries:\n")
		}
		fmt.Fprintf(&b, "    %s  %s  blocker: %s\n", e.Action, quoteValue(e.Path), e.Blocker)
		shownBlocked++
	}
	if plan.Totals.Blocked > shownBlocked {
		if shownBlocked == 0 {
			fmt.Fprintf(&b, "  blocked entries: %d (past the first page)\n", plan.Totals.Blocked)
		} else {
			fmt.Fprintf(&b, "    ... and %d more blocked entries\n", plan.Totals.Blocked-shownBlocked)
		}
	}
	fmt.Fprintf(&b, "Run %s to list every blocker.\n", restorePlanCommand(plan.Snapshot.ID, plan.Paths, cwd))
	return b.String()
}

func restoreTooLargeText(plan snapshot.RestorePlan, cwd string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "agent-snap: restore plan is too large to review in the prompt (first 1,000 entries did not include all unstaged or untracked entries). %s\n", nothingWritten)
	fmt.Fprintf(&b, "  totals: %s\n", formatPlanTotals(plan.Totals))
	fmt.Fprintf(&b, "Narrow the restore with --path or inspect the full plan with %s.\n", restorePlanCommand(plan.Snapshot.ID, plan.Paths, cwd))
	return b.String()
}

func restorePromptText(data restorePromptData, backupID, code, cwd string) string {
	plan := data.plan
	var b strings.Builder
	fmt.Fprintf(&b, "Restore snapshot %s\n", plan.Snapshot.ID)
	fmt.Fprintf(&b, "  created: %s\n", data.detail.CreatedAt.UTC().Format(time.RFC3339))
	fmt.Fprintf(&b, "  reason: %s\n", quoteValue(data.detail.Reason))
	if len(plan.Paths) == 0 {
		b.WriteString("  scope: whole tree (--all)\n")
	} else {
		b.WriteString("  scope: paths\n")
		for _, p := range plan.Paths {
			fmt.Fprintf(&b, "    %s\n", quoteValue(p))
		}
	}
	fmt.Fprintf(&b, "  totals: %s\n", formatPlanTotals(plan.Totals))
	if plan.Totals.Entries == 0 {
		b.WriteString("  entries: none\n")
	} else {
		if data.flaggedTotal > 0 {
			fmt.Fprintf(&b, "Unstaged or untracked entries (%d):\n", data.flaggedTotal)
			for _, e := range data.flagged {
				b.WriteString(formatPlanEntry(e))
			}
			if omitted := data.flaggedTotal - len(data.flagged); omitted > 0 {
				fmt.Fprintf(&b, "  ... and %d more unstaged or untracked entries omitted\n", omitted)
			}
		}
		if data.otherTotal > 0 {
			fmt.Fprintf(&b, "Other entries (%d):\n", data.otherTotal)
			for _, e := range data.other {
				b.WriteString(formatPlanEntry(e))
			}
			if omitted := data.otherTotal - len(data.other); omitted > 0 {
				fmt.Fprintf(&b, "  ... and %d more entries omitted\n", omitted)
			}
		}
	}
	if data.stoppedAtLimit {
		b.WriteString("Note: read the first 1,000 entries; additional entries are not shown.\n")
	}
	fmt.Fprintf(&b, "Safety backup: %s\n", backupID)
	fmt.Fprintf(&b, "List every entry: %s\n", restorePlanCommand(plan.Snapshot.ID, plan.Paths, cwd))
	fmt.Fprintf(&b, "Show diff: %s\n", restoreDiffCommand(backupID, plan.Snapshot.ID, cwd))
	fmt.Fprintf(&b, "Code: %s\n", code)
	b.WriteString("Type the code and press Enter to restore. Anything else, an empty line, or Ctrl-C writes nothing.\n")
	return b.String()
}

func restoreDiscardText(stage snapshot.RestoreStage, pgid int) string {
	switch stage {
	case snapshot.StageCheck:
		if pgid > 0 {
			return fmt.Sprintf("\nThe write has ended and Blink is checking the result. Stopping the check with kill -TERM -%d leaves the outcome unknown.\n", pgid)
		}
		return "\nThe write has ended and Blink is checking the result. Stopping the check leaves the outcome unknown.\n"
	default:
		if pgid > 0 {
			return fmt.Sprintf("\nThe interrupt does not stop the write. To stop the write part way, run kill -TERM -%d.\n", pgid)
		}
		return "\nThe interrupt does not stop the write.\n"
	}
}

func restoreScopeLabel(paths []string) string {
	if len(paths) == 0 {
		return "whole tree (--all)"
	}
	return "paths " + quotedPathList(paths)
}

func writeSummaryPathList(b *strings.Builder, label string, paths []string, total int) {
	if total == 0 {
		return
	}
	shown := min(len(paths), restoreSummaryListLimit)
	fmt.Fprintf(b, "  %s (%d):\n", label, total)
	for _, p := range paths[:shown] {
		fmt.Fprintf(b, "    %s\n", quoteValue(p))
	}
	if total > shown {
		fmt.Fprintf(b, "    ... and %d more\n", total-shown)
	}
}

func writeIncompleteDetails(b *strings.Builder, r snapshot.RestoreResult) {
	fmt.Fprintf(b, "Totals: %d planned, %d at_target, %d at_current, %d at_neither, %d unplanned.\n",
		r.Totals.Planned, r.Totals.AtTarget, r.Totals.AtCurrent, r.Totals.AtNeither, r.Totals.Unplanned)
	writeSummaryPathList(b, "at_target", r.AtTarget, r.Totals.AtTarget)
	writeSummaryPathList(b, "at_current", r.AtCurrent, r.Totals.AtCurrent)
	writeSummaryPathList(b, "at_neither", r.AtNeither, r.Totals.AtNeither)
	writeSummaryPathList(b, "unplanned", r.Unplanned, r.Totals.Unplanned)
	if r.Error != "" {
		fmt.Fprintf(b, "Git error: %s\n", quoteValue(r.Error))
	}
}

func restoreSummary(r snapshot.RestoreResult, cwd string) string {
	var b strings.Builder
	scope := restoreScopeLabel(r.Paths)
	switch r.Outcome {
	case snapshot.OutcomeApplied:
		fmt.Fprintf(&b, "Restored snapshot %s (%s).\n", r.Snapshot.ID, scope)
		fmt.Fprintf(&b, "Applied %d planned paths. Safety backup: %s.\n", r.Totals.Planned, r.Backup.ID)
	case snapshot.OutcomeAlreadyApplied:
		fmt.Fprintf(&b, "Restore already applied for snapshot %s (%s).\n", r.Snapshot.ID, scope)
		fmt.Fprintf(&b, "The working tree already matches the target tree. Safety backup: %s.\n", r.Backup.ID)
	case snapshot.OutcomeStopped:
		fmt.Fprintf(&b, "Restore stopped part way for snapshot %s (%s); files may have changed.\n", r.Snapshot.ID, scope)
		fmt.Fprintf(&b, "Safety backup: %s (holds the working tree from before this restore).\n", r.Backup.ID)
		writeIncompleteDetails(&b, r)
		b.WriteString("Next steps:\n")
		fmt.Fprintf(&b, "  Finish the move: run %s and then %s.\n", restorePlanCommand(r.Snapshot.ID, r.Paths, cwd), restoreApplyCommand(r.Snapshot.ID, r.Paths, cwd))
		fmt.Fprintf(&b, "  Go back: run %s (records its own backup first).\n", restoreApplyCommand(r.Backup.ID, r.Paths, cwd))
	default:
		fmt.Fprintf(&b, "Restore ended with an unknown outcome for snapshot %s (%s); files may have changed.\n", r.Snapshot.ID, scope)
		fmt.Fprintf(&b, "Safety backup: %s (holds the working tree from before this restore).\n", r.Backup.ID)
		b.WriteString("A line-ending rule causes this when HEAD changed since the snapshot.\n")
		if r.AfterTree == "" {
			b.WriteString("The capture after the write failed, so path states could not be read.\n")
		}
		writeIncompleteDetails(&b, r)
		b.WriteString("Next steps:\n")
		fmt.Fprintf(&b, "  See which paths differ and finish the move: run %s and then %s.\n", restorePlanCommand(r.Snapshot.ID, r.Paths, cwd), restoreApplyCommand(r.Snapshot.ID, r.Paths, cwd))
		fmt.Fprintf(&b, "  Go back: run %s (records its own backup first).\n", restoreApplyCommand(r.Backup.ID, r.Paths, cwd))
	}
	return b.String()
}
