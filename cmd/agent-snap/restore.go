package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"

	"github.com/deneuv34/agent-snap/internal/snapshot"
)

const (
	restoreApplied    = 0
	restoreFailed     = 1
	restoreIncomplete = 3
	restoreRefused    = 4

	restorePromptGroupLimit = 20
	restorePromptMaxPages   = 5

	nothingWritten       = "Nothing was written."
	restoreNeedsTerminal = "a restore needs a terminal as standard input, standard output, and standard error"
)

var (
	storePlanRestore            = (*snapshot.Store).PlanRestore
	storeCreateBackup           = (*snapshot.Store).Create
	storeRestore                = (*snapshot.Store).Restore
	restoreCodeSource io.Reader = rand.Reader
)

var nothingWrittenErrors = []error{
	snapshot.ErrStale,
	snapshot.ErrNotApplicable,
	snapshot.ErrBackupMismatch,
	snapshot.ErrResultMismatch,
	snapshot.ErrRestoreBusy,
}

type restorePromptData struct {
	plan           snapshot.RestorePlan
	detail         snapshot.Detail
	flagged        []snapshot.PlanEntry
	other          []snapshot.PlanEntry
	flaggedTotal   int
	otherTotal     int
	stoppedAtLimit bool
}

func runRestore(ctx context.Context, args []string, stdout io.Writer) int {
	// A write to a gone terminal or stdout returns an error instead of ending
	// the core with SIGPIPE, so cleanup and exit by outcome still run.
	signal.Notify(make(chan os.Signal, 1), syscall.SIGPIPE)
	ctx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
	defer stop()

	cwd, explicitCwd, id, scope, err := restoreFlags(args)
	if err != nil {
		fmt.Fprintln(os.Stderr, "agent-snap:", err)
		return restoreFailed
	}
	cmdCwd := ""
	if explicitCwd {
		cmdCwd = cwd
	}

	tty, err := openTerminal()
	if err != nil {
		fmt.Fprintf(os.Stderr, "agent-snap: %s. %s\n", restoreNeedsTerminal, nothingWritten)
		return restoreRefused
	}
	defer tty.Close()

	if err := snapshot.CheckRestoreMachine(ctx); err != nil {
		if isRestoreCancelled(ctx, err) {
			printRestoreCancelled(os.Stderr, "")
			return restoreRefused
		}
		fmt.Fprintln(os.Stderr, "agent-snap:", err)
		return restoreFailed
	}
	store, err := snapshot.New(cwd)
	if err != nil {
		if isRestoreCancelled(ctx, err) {
			printRestoreCancelled(os.Stderr, "")
			return restoreRefused
		}
		fmt.Fprintln(os.Stderr, "agent-snap:", err)
		return restoreFailed
	}
	if err := store.CheckRestoreSupport(); err != nil {
		fmt.Fprintln(os.Stderr, "agent-snap:", err)
		return restoreFailed
	}

	promptData, code := planRestoreForPrompt(ctx, store, id, scope, cmdCwd)
	if code != 0 {
		return code
	}

	backup, err := storeCreateBackup(store, ctx, "restore backup", snapshot.Origin{Source: "restore-backup"})
	if err != nil {
		if isRestoreCancelled(ctx, err) {
			printRestoreCancelled(os.Stderr, "")
			return restoreRefused
		}
		fmt.Fprintln(os.Stderr, "agent-snap:", err)
		return restoreFailed
	}
	backupDetail, err := store.Get(ctx, backup.ID)
	if err != nil {
		if isRestoreCancelled(ctx, err) {
			printRestoreCancelled(os.Stderr, backup.ID)
			return restoreRefused
		}
		fmt.Fprintln(os.Stderr, "agent-snap:", err)
		return restoreFailed
	}
	if backupDetail.Tree != promptData.plan.CurrentTree {
		fmt.Fprintf(os.Stderr, "agent-snap: %v. %s Backup %s stays in the timeline.\n", snapshot.ErrStale, nothingWritten, backup.ID)
		return restoreRefused
	}

	if ctx.Err() != nil {
		printRestoreCancelled(os.Stderr, backup.ID)
		return restoreRefused
	}
	confirmCode, err := newRestoreCode()
	if err != nil {
		fmt.Fprintln(os.Stderr, "agent-snap: generate confirmation code:", err)
		return restoreFailed
	}
	if _, err := io.WriteString(tty, restorePromptText(promptData, backup.ID, confirmCode, cmdCwd)); err != nil {
		fmt.Fprintf(os.Stderr, "agent-snap: write prompt: %v. %s Backup %s stays in the timeline.\n", err, nothingWritten, backup.ID)
		return restoreRefused
	}

	confirmed, cancelled := readRestoreConfirmation(ctx, tty, confirmCode)
	if cancelled {
		_, _ = fmt.Fprintf(tty, "\nRestore cancelled before the write. %s Backup %s stays in the timeline.\n", nothingWritten, backup.ID)
		return restoreRefused
	}
	if !confirmed {
		_, _ = fmt.Fprintf(tty, "Restore declined. %s Backup %s stays in the timeline.\n", nothingWritten, backup.ID)
		return restoreRefused
	}

	req := snapshot.RestoreRequest{
		Snapshot:    id,
		Backup:      backup.ID,
		Scope:       scope,
		CurrentTree: promptData.plan.CurrentTree,
		ResultTree:  promptData.plan.ResultTree,
	}
	var (
		mu       sync.Mutex
		answered bool
		exitCode = restoreIncomplete
	)
	onDiscarded := func(stage snapshot.RestoreStage, pgid int) {
		mu.Lock()
		defer mu.Unlock()
		_, _ = io.WriteString(tty, restoreDiscardText(stage, pgid))
	}
	onAnswer := func(result snapshot.RestoreResult) {
		mu.Lock()
		defer mu.Unlock()
		answered = true
		exitCode = restoreOutcomeExit(result.Outcome)
		_, _ = io.WriteString(tty, restoreSummary(result, cmdCwd))
		_ = printJSON(stdout, result)
	}
	if err := storeRestore(store, ctx, req, onDiscarded, onAnswer); err != nil {
		return restoreFailure(os.Stderr, ctx, err, backup.ID)
	}
	if !answered {
		return restoreIncomplete
	}
	return exitCode
}

func restoreFlags(args []string) (cwd string, explicitCwd bool, id string, scope snapshot.Scope, err error) {
	cwd = defaultCwd()
	var (
		all        bool
		positional []string
		paths      []string
	)
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--all":
			all = true
		case "--cwd", "--path":
			if i+1 >= len(args) {
				return "", false, "", scope, fmt.Errorf("flag %s requires a value", args[i])
			}
			if args[i] == "--cwd" {
				cwd = args[i+1]
				explicitCwd = true
			} else {
				paths = append(paths, args[i+1])
			}
			i++
		default:
			if strings.HasPrefix(args[i], "-") {
				return "", false, "", scope, fmt.Errorf("unknown flag %q", args[i])
			}
			positional = append(positional, args[i])
		}
	}
	if len(positional) != 1 {
		return "", false, "", scope, fmt.Errorf("expected exactly one snapshot id, got %d", len(positional))
	}
	if !snapshot.ValidID(positional[0]) {
		return "", false, "", scope, fmt.Errorf("invalid snapshot id %q", positional[0])
	}
	if all && len(paths) > 0 {
		return "", false, "", scope, errors.New("--all and --path cannot be used together")
	}
	if !all && len(paths) == 0 {
		return "", false, "", scope, errors.New("restore requires --all or at least one --path")
	}
	if all {
		return cwd, explicitCwd, positional[0], snapshot.WholeTree(), nil
	}
	scope, err = snapshot.ParseScope(paths)
	if err != nil {
		return "", false, "", scope, fmt.Errorf("invalid --path: %w", err)
	}
	return cwd, explicitCwd, positional[0], scope, nil
}

func planRestoreForPrompt(ctx context.Context, store *snapshot.Store, id string, scope snapshot.Scope, cmdCwd string) (restorePromptData, int) {
	first, err := storePlanRestore(store, ctx, id, snapshot.PlanQuery{Scope: scope, Offset: 0})
	if err != nil {
		if isRestoreCancelled(ctx, err) {
			printRestoreCancelled(os.Stderr, "")
			return restorePromptData{}, restoreRefused
		}
		fmt.Fprintln(os.Stderr, "agent-snap:", err)
		return restorePromptData{}, restoreFailed
	}
	if !first.Applicable {
		fmt.Fprint(os.Stderr, restoreBlockedText(first, cmdCwd))
		return restorePromptData{}, restoreRefused
	}

	flaggedTotal := first.Totals.Unstaged + first.Totals.Untracked
	otherTotal := first.Totals.Entries - flaggedTotal
	wantFlagged := min(restorePromptGroupLimit, flaggedTotal)
	wantOther := min(restorePromptGroupLimit, otherTotal)
	var flagged, other []snapshot.PlanEntry
	collect := func(entries []snapshot.PlanEntry) {
		for _, e := range entries {
			if e.Unstaged || e.Untracked {
				if len(flagged) < restorePromptGroupLimit {
					flagged = append(flagged, e)
				}
			} else if len(other) < restorePromptGroupLimit {
				other = append(other, e)
			}
		}
	}

	page := first
	collect(page.Entries)
	pagesRead := 1
	for page.NextOffset > 0 && pagesRead < restorePromptMaxPages && (len(flagged) < wantFlagged || len(other) < wantOther) {
		next, err := storePlanRestore(store, ctx, id, snapshot.PlanQuery{
			Scope:       scope,
			Offset:      page.NextOffset,
			CurrentTree: first.CurrentTree,
		})
		if err != nil {
			if isRestoreCancelled(ctx, err) {
				printRestoreCancelled(os.Stderr, "")
				return restorePromptData{}, restoreRefused
			}
			if errors.Is(err, snapshot.ErrStale) {
				fmt.Fprintf(os.Stderr, "agent-snap: %v. %s\n", err, nothingWritten)
				return restorePromptData{}, restoreRefused
			}
			fmt.Fprintln(os.Stderr, "agent-snap:", err)
			return restorePromptData{}, restoreFailed
		}
		if !next.Applicable {
			fmt.Fprint(os.Stderr, restoreBlockedText(next, cmdCwd))
			return restorePromptData{}, restoreRefused
		}
		page = next
		pagesRead++
		collect(page.Entries)
	}

	stoppedAtLimit := page.NextOffset > 0 && pagesRead >= restorePromptMaxPages
	if stoppedAtLimit && len(flagged) < wantFlagged {
		fmt.Fprint(os.Stderr, restoreTooLargeText(first, cmdCwd))
		return restorePromptData{}, restoreRefused
	}

	detail, err := store.Get(ctx, id)
	if err != nil {
		if isRestoreCancelled(ctx, err) {
			printRestoreCancelled(os.Stderr, "")
			return restorePromptData{}, restoreRefused
		}
		fmt.Fprintln(os.Stderr, "agent-snap:", err)
		return restorePromptData{}, restoreFailed
	}

	return restorePromptData{
		plan:           first,
		detail:         detail,
		flagged:        flagged,
		other:          other,
		flaggedTotal:   flaggedTotal,
		otherTotal:     otherTotal,
		stoppedAtLimit: stoppedAtLimit,
	}, 0
}

func newRestoreCode() (string, error) {
	var b [3]byte
	if _, err := io.ReadFull(restoreCodeSource, b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}

func readRestoreConfirmation(ctx context.Context, tty *os.File, code string) (confirmed, cancelled bool) {
	if ctx.Err() != nil {
		return false, true
	}
	type readResult struct {
		line string
		ok   bool
	}
	ch := make(chan readResult, 1)
	go func() {
		text, err := bufio.NewReader(tty).ReadString('\n')
		if err != nil {
			ch <- readResult{}
			return
		}
		ch <- readResult{line: text, ok: true}
	}()
	select {
	case res := <-ch:
		if ctx.Err() != nil {
			return false, true
		}
		if !res.ok {
			return false, false
		}
		return strings.TrimSuffix(strings.TrimSuffix(res.line, "\n"), "\r") == code, false
	case <-ctx.Done():
		return false, true
	}
}

func restoreOutcomeExit(outcome snapshot.RestoreOutcome) int {
	switch outcome {
	case snapshot.OutcomeApplied, snapshot.OutcomeAlreadyApplied:
		return restoreApplied
	default:
		return restoreIncomplete
	}
}

func isRestoreCancelled(ctx context.Context, err error) bool {
	if ctx != nil && ctx.Err() != nil {
		return true
	}
	if err == nil {
		return false
	}
	return errors.Is(err, context.Canceled) ||
		errors.Is(err, context.DeadlineExceeded) ||
		err.Error() == "restore cancelled before the write"
}

func printRestoreCancelled(w io.Writer, backupID string) {
	if backupID != "" {
		fmt.Fprintf(w, "agent-snap: restore cancelled before the write. %s Backup %s stays in the timeline.\n", nothingWritten, backupID)
		return
	}
	fmt.Fprintf(w, "agent-snap: restore cancelled before the write. %s\n", nothingWritten)
}

func restoreFailure(stderr io.Writer, ctx context.Context, err error, backupID string) int {
	if isRestoreCancelled(ctx, err) {
		printRestoreCancelled(stderr, backupID)
		return restoreRefused
	}
	fmt.Fprintln(stderr, "agent-snap:", err)
	for _, refusal := range nothingWrittenErrors {
		if errors.Is(err, refusal) {
			if backupID != "" {
				fmt.Fprintf(stderr, "%s Backup %s stays in the timeline.\n", nothingWritten, backupID)
			} else {
				fmt.Fprintln(stderr, nothingWritten)
			}
			return restoreRefused
		}
	}
	return restoreFailed
}
