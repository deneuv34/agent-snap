package main

import (
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/deneuv34/agent-snap/internal/snapshot"
)

var dropEscapeNames = map[rune]string{'\a': `\a`, '\b': `\b`, '\t': `\t`, '\n': `\n`, '\v': `\v`, '\f': `\f`, '\r': `\r`, '"': `\"`, '\\': `\\`}

// A byte that is no UTF-8 is quoted too, because a terminal may read it as a
// control character.
func quoteValue(s string) string {
	if !strings.ContainsFunc(s, unsafeRune) && utf8.ValidString(s) {
		return s
	}
	var b strings.Builder
	b.WriteByte('"')
	for i := 0; i < len(s); {
		r, size := utf8.DecodeRuneInString(s[i:])
		switch name, named := dropEscapeNames[r]; {
		case named:
			b.WriteString(name)
		case unsafeRune(r) || r == utf8.RuneError && size == 1:
			for _, c := range []byte(s[i : i+size]) {
				fmt.Fprintf(&b, `\%03o`, c)
			}
		default:
			b.WriteString(s[i : i+size])
		}
		i += size
	}
	b.WriteByte('"')
	return b.String()
}

func unsafeRune(r rune) bool {
	return r < 0x20 || r >= 0x7f && r <= 0x9f || r == 0x2028 || r == 0x2029 || r == '"' || r == '\\'
}

func dropPromptText(p snapshot.DropPrompt, code string) string {
	n := p.Namespace
	var b strings.Builder
	fmt.Fprintf(&b, "Drop snapshot namespace %s\n", quoteValue(n.Namespace))
	fmt.Fprintf(&b, "  namespace of this directory: %s\n", map[bool]string{true: "yes", false: "no"}[n.Current])
	fmt.Fprintf(&b, "  worktree: %s\n", dropWorktreeText(p))
	fmt.Fprintf(&b, "  refs: %d, snapshots: %d, other refs: %d\n", n.Refs, n.Snapshots, n.Refs-n.Snapshots)
	for _, stamp := range []struct {
		name string
		at   *snapshot.SnapshotStamp
	}{{"oldest", n.Oldest}, {"newest", n.Newest}} {
		if stamp.at != nil {
			fmt.Fprintf(&b, "  %s: %s %s\n", stamp.name, quoteValue(stamp.at.ID), stamp.at.CreatedAt.UTC().Format(time.RFC3339))
		}
	}
	fmt.Fprintf(&b, "  latest: %s\n", quoteValue(string(n.Latest)))
	b.WriteString("The timeline can hold the safety backup that a restore made. Dropping the namespace removes that undo.\n")
	fmt.Fprintf(&b, "The record of the deleted refs goes to %s. The system may clear that directory,\n", quoteValue(p.Record))
	b.WriteString("and after the next git gc, including an automatic one, recovery may already be impossible.\n")
	b.WriteString("The drop can take a few seconds. Keep this terminal open.\n")
	fmt.Fprintf(&b, "Code: %s\n", code)
	b.WriteString("Type the code and press Enter to drop the namespace. Anything else, an empty line, or Ctrl-C deletes nothing.\n")
	return b.String()
}

func dropWorktreeText(p snapshot.DropPrompt) string {
	switch {
	case !p.Mapped:
		return "none, no current worktree maps to this namespace"
	case p.Namespace.Worktree == "":
		return "a worktree whose path is unknown"
	}
	return quoteValue(p.Namespace.Worktree)
}

func dropSummary(r snapshot.DropResult) string {
	var b strings.Builder
	record := quoteValue(r.Record)
	switch r.Outcome {
	case snapshot.DropDropped:
		fmt.Fprintf(&b, "Dropped namespace %s: %d refs deleted.\nThe record of the deleted refs is %s.\n", quoteValue(r.Namespace), r.Totals.Listed, record)
		b.WriteString("Run git gc --prune=now in the repository to free their objects.\n")
	case snapshot.DropRefused:
		fmt.Fprintf(&b, "Git refused the drop. %s\n%s", nothingGone, dropGitEnd(r))
		fmt.Fprintf(&b, "The record is %s.\n", record)
	default:
		fmt.Fprintf(&b, "The outcome of the drop is unknown. Some refs may be deleted.\n%s", dropGitEnd(r))
		if t := r.Totals; t.Unchanged+t.Changed+t.Absent == t.Listed {
			fmt.Fprintf(&b, "Of %d listed refs, %d are unchanged, %d changed, and %d absent.\n", t.Listed, t.Unchanged, t.Changed, t.Absent)
		} else {
			fmt.Fprintf(&b, "The read of the namespace after Git failed, so the state of the %d listed refs is not known.\n", t.Listed)
		}
		fmt.Fprintf(&b, "Run agent-snap retention-report to see what is left. The record is %s.\n", record)
	}
	return b.String()
}

func dropGitEnd(r snapshot.DropResult) string {
	var b strings.Builder
	switch {
	case r.GitSignal != "":
		fmt.Fprintf(&b, "Git ended with %s and can have left lock files in the Git directory.\n", quoteValue(r.GitSignal))
	case r.GitExit != nil:
		fmt.Fprintf(&b, "Git exited with status %d.\n", *r.GitExit)
	}
	if r.Error != nil {
		fmt.Fprintf(&b, "Git said %s.\n", quoteValue(*r.Error))
	}
	return b.String()
}

func dropCheckText(r snapshot.DropResult, err error) string {
	return fmt.Sprintf("The result of the drop failed its own check: %s. Some refs may be deleted.\nThe record is %s.\n", err, quoteValue(r.Record))
}
