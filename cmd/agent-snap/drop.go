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
	"syscall"

	"github.com/deneuv34/agent-snap/internal/snapshot"
)

const (
	dropDeleted   = 0
	dropFailed    = 1
	dropUnknown   = 3
	dropNotDone   = 4
	nothingGone   = "Nothing was deleted."
	needsTerminal = "a drop needs a terminal as standard input, standard output, and standard error"
)

var (
	storeDrop            = (*snapshot.Store).Drop
	codeSource io.Reader = rand.Reader
)

var nothingDeletedErrors = []error{snapshot.ErrNamespaceChanged, snapshot.ErrTooManyRefs, snapshot.ErrRestoreRunning, snapshot.ErrDropDeclined}

func runDrop(ctx context.Context, args []string, stdout io.Writer) int {
	cwd, namespace, digest, err := dropFlags(args)
	if err != nil {
		fmt.Fprintln(os.Stderr, "agent-snap:", err)
		return dropFailed
	}
	// The channel stays registered until the process exits. A caught signal
	// reaches Git as the default action, where an ignored one would not.
	signals := make(chan os.Signal, 4)
	signal.Notify(signals, syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP, syscall.SIGQUIT)
	if err := snapshot.CheckDropSupport(ctx); err != nil {
		fmt.Fprintln(os.Stderr, "agent-snap:", err)
		return dropFailed
	}
	tty, err := openTerminal()
	if err != nil {
		fmt.Fprintf(os.Stderr, "agent-snap: %s. %s\n", needsTerminal, nothingGone)
		return dropNotDone
	}
	store, err := snapshot.New(cwd)
	if err != nil {
		fmt.Fprintln(os.Stderr, "agent-snap:", err)
		return dropFailed
	}
	flow := &dropFlow{signals: signals, tty: tty}
	result, err := storeDrop(store, ctx, namespace, digest, flow.confirm, flow.beforeGit)
	if err != nil {
		return dropFailure(os.Stderr, err)
	}
	return reportDrop(result, tty, stdout)
}

func dropFlags(args []string) (cwd, namespace, digest string, err error) {
	cwd = defaultCwd()
	var positional []string
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--cwd", "--digest":
			if i+1 >= len(args) {
				return "", "", "", fmt.Errorf("flag %s requires a value", args[i])
			}
			if args[i] == "--cwd" {
				cwd = args[i+1]
			} else {
				digest = args[i+1]
			}
			i++
		default:
			if strings.HasPrefix(args[i], "-") {
				return "", "", "", fmt.Errorf("unknown flag %q", args[i])
			}
			positional = append(positional, args[i])
		}
	}
	if len(positional) != 1 {
		return "", "", "", fmt.Errorf("expected exactly one namespace, got %d", len(positional))
	}
	if !snapshot.ValidNamespace(positional[0]) {
		return "", "", "", fmt.Errorf("invalid namespace %q (want 16 lowercase hex digits)", positional[0])
	}
	if !snapshot.ValidDigest(digest) {
		return "", "", "", fmt.Errorf("--digest must be 64 lowercase hex digits, got %q", digest)
	}
	return cwd, positional[0], digest, nil
}

type dropFlow struct {
	signals chan os.Signal
	tty     *os.File
}

func (f *dropFlow) confirm(prompt snapshot.DropPrompt) bool {
	if f.signalled() {
		return false
	}
	code, err := newDropCode()
	if err != nil {
		return false
	}
	if _, err := io.WriteString(f.tty, dropPromptText(prompt, code)); err != nil {
		return false
	}
	line := make(chan string, 1)
	go func() {
		text, err := bufio.NewReader(f.tty).ReadString('\n')
		if err != nil {
			text = ""
		}
		line <- text
	}()
	select {
	case text := <-line:
		return strings.TrimSuffix(strings.TrimSuffix(text, "\n"), "\r") == code
	case <-f.signals:
		return false
	}
}

func (f *dropFlow) beforeGit() bool { return !f.signalled() }

func (f *dropFlow) signalled() bool {
	select {
	case <-f.signals:
		return true
	default:
		return false
	}
}

func newDropCode() (string, error) {
	var b [3]byte
	if _, err := io.ReadFull(codeSource, b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}

func dropFailure(stderr io.Writer, err error) int {
	fmt.Fprintln(stderr, "agent-snap:", err)
	for _, refusal := range nothingDeletedErrors {
		if errors.Is(err, refusal) {
			fmt.Fprintln(stderr, nothingGone)
			return dropNotDone
		}
	}
	return dropFailed
}

func reportDrop(result snapshot.DropResult, tty, stdout io.Writer) int {
	exit, text := dropExit(result.Outcome), dropSummary(result)
	if err := checkDropResult(result); err != nil {
		exit, text = dropUnknown, dropCheckText(result, err)
	}
	_, _ = io.WriteString(tty, text)
	_ = printJSON(stdout, result)
	return exit
}

func dropExit(outcome snapshot.DropOutcome) int {
	switch outcome {
	case snapshot.DropDropped:
		return dropDeleted
	case snapshot.DropRefused:
		return dropNotDone
	}
	return dropUnknown
}

func checkDropResult(r snapshot.DropResult) error {
	t := r.Totals
	states := t.Unchanged + t.Changed + t.Absent
	if states != t.Listed && (r.Outcome != snapshot.DropUnknown || states != 0) {
		return errors.New("unchanged, changed, and absent do not add up to listed")
	}
	if (r.GitExit == nil) == (r.GitSignal == "") {
		return errors.New("the result does not hold exactly one of git_exit and git_signal")
	}
	exitedZero := r.GitExit != nil && *r.GitExit == 0
	switch {
	case r.Outcome == snapshot.DropDropped && (!exitedZero || t.Unchanged != 0):
		return errors.New("a dropped result needs git_exit 0 and no unchanged ref")
	case r.Outcome == snapshot.DropRefused && (exitedZero || t.Absent != 0):
		return errors.New("a refused result needs a Git that did not exit 0 and no absent ref")
	}
	return nil
}
