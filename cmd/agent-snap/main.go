package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"

	"github.com/deneuv34/agent-snap/internal/protocol"
	"github.com/deneuv34/agent-snap/internal/snapshot"
)

const usage = `agent-snap - zero-impact working-tree snapshots for agent sessions

Usage:
  agent-snap create [reason] [--cwd <dir>]     create a snapshot, print JSON
  agent-snap list [--cwd <dir>] [--limit <n>]  list snapshots, print JSON
  agent-snap get <id> [--cwd <dir>]            show one snapshot, print JSON
  agent-snap diff <from> <to> [--cwd <dir>] [--offset <n>] [--max-patch-bytes <n>]
                                               show one page of the diff between two snapshots, print JSON
  agent-snap restore-plan <id> [--cwd <dir>] [--path <path>]... [--offset <n>] [--current-tree <oid>]
                                               show one page of the plan to restore a snapshot, print JSON. Writes nothing.
  agent-snap restore <id> [--cwd <dir>] (--all | --path <path>...)
                                               apply a snapshot to the working tree, after you type a code on the terminal
  agent-snap retention-report [--cwd <dir>] [--offset <n>]
                                               show one page of the snapshot namespaces in the repository, print JSON. Writes nothing.
  agent-snap ping                              print protocol version info
  agent-snap serve                             JSONL request/response server on stdin/stdout
  agent-snap serve --restore                   JSONL server that answers ping, applies one restore, and exits
  agent-snap version                           print version
  agent-snap drop <namespace> --digest <hex> [--cwd <dir>]
                                               delete every snapshot ref of one namespace, after you type a code on the terminal

Snapshots are stored as hidden git refs (refs/agent-snapshots/...). HEAD and the
real index are never touched.

Restore exits 0 (applied or already_applied), 1 (error before any write),
3 (stopped or unknown), or 4 (refused, nothing written). Any other status
means the outcome is unknown.`

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	// After the first signal, restore default handling so a second one kills at once.
	go func() {
		<-ctx.Done()
		stop()
	}()
	if err := run(ctx, os.Args[1:], os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "agent-snap:", err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string, stdout io.Writer) error {
	if len(args) == 0 {
		fmt.Fprintln(stdout, usage)
		return nil
	}
	switch args[0] {
	case "serve":
		switch {
		case len(args) == 1:
			return protocol.Serve(ctx, os.Stdin, stdout)
		case len(args) == 2 && args[1] == "--restore":
			return serveRestore(ctx, stdout)
		}
		return fmt.Errorf("command %q takes no arguments or exactly --restore", args[0])
	case "ping":
		if len(args) > 1 {
			return fmt.Errorf("command %q takes no arguments", args[0])
		}
		return printJSON(stdout, map[string]string{"status": "ok", "version": protocol.Version})
	case "version":
		if len(args) > 1 {
			return fmt.Errorf("command %q takes no arguments", args[0])
		}
		fmt.Fprintln(stdout, protocol.Version)
		return nil
	case "drop":
		os.Exit(runDrop(ctx, args[1:], stdout))
		return nil
	case "restore":
		os.Exit(runRestore(ctx, args[1:], stdout))
		return nil
	case "create":
		cwd, reason, err := flags(args[1:])
		if err != nil {
			return err
		}
		if !snapshot.ValidReason(reason) {
			return fmt.Errorf("%w: it contains a NUL byte or ends with an origin paragraph", snapshot.ErrInvalidReason)
		}
		store, err := snapshot.New(cwd)
		if err != nil {
			return err
		}
		snap, err := store.Create(ctx, reason, snapshot.Origin{Source: "cli"})
		if err != nil {
			return err
		}
		return printJSON(stdout, snap)
	case "list":
		cwd, limit, err := listFlags(args[1:])
		if err != nil {
			return err
		}
		store, err := snapshot.New(cwd)
		if err != nil {
			return err
		}
		items, err := store.List(ctx, limit)
		if err != nil {
			return err
		}
		return printJSON(stdout, map[string]any{"snapshots": items})
	case "get":
		cwd, id, err := getFlags(args[1:])
		if err != nil {
			return err
		}
		store, err := snapshot.New(cwd)
		if err != nil {
			return err
		}
		detail, err := store.Get(ctx, id)
		if err != nil {
			return err
		}
		return printJSON(stdout, detail)
	case "diff":
		cwd, from, to, page, err := diffFlags(args[1:])
		if err != nil {
			return err
		}
		store, err := snapshot.New(cwd)
		if err != nil {
			return err
		}
		diff, err := store.Diff(ctx, from, to, page)
		if err != nil {
			return err
		}
		return printJSON(stdout, diff)
	case "restore-plan":
		cwd, id, query, err := restorePlanFlags(args[1:])
		if err != nil {
			return err
		}
		store, err := snapshot.New(cwd)
		if err != nil {
			return err
		}
		plan, err := store.PlanRestore(ctx, id, query)
		if err != nil {
			return err
		}
		return printJSON(stdout, plan)
	case "retention-report":
		cwd, offset, err := retentionReportFlags(args[1:])
		if err != nil {
			return err
		}
		store, err := snapshot.New(cwd)
		if err != nil {
			return err
		}
		report, err := store.RetentionReport(ctx, offset)
		if err != nil {
			return err
		}
		return printJSON(stdout, report)
	default:
		return fmt.Errorf("unknown command %q\n\n%s", args[0], usage)
	}
}

// A write to a closed standard output or error returns an error instead of
// ending the core with SIGPIPE, so the core still ends the restore lock and
// removes its scratch directory. The context stays registered after main stops
// its own, so a second signal is caught too.
func serveRestore(ctx context.Context, stdout io.Writer) error {
	signal.Notify(make(chan os.Signal, 1), syscall.SIGPIPE)
	ctx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
	defer stop()
	return protocol.ServeRestore(ctx, os.Stdin, stdout)
}

func flags(args []string) (cwd, reason string, err error) {
	cwd = defaultCwd()
	var positional []string
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--cwd", "--reason":
			if i+1 >= len(args) {
				return "", "", fmt.Errorf("flag %s requires a value", args[i])
			}
			if args[i] == "--cwd" {
				cwd = args[i+1]
			} else {
				reason = args[i+1]
			}
			i++
		default:
			if strings.HasPrefix(args[i], "-") {
				return "", "", fmt.Errorf("unknown flag %q", args[i])
			}
			positional = append(positional, args[i])
		}
	}
	if len(positional) > 1 {
		return "", "", fmt.Errorf("expected a single positional reason, got %d", len(positional))
	}
	if reason != "" && len(positional) == 1 {
		return "", "", fmt.Errorf("conflicting reason arguments: both --reason and a positional reason were given")
	}
	if reason == "" && len(positional) == 1 {
		reason = positional[0]
	}
	return cwd, reason, nil
}

func listFlags(args []string) (cwd string, limit int, err error) {
	cwd = defaultCwd()
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--cwd", "--limit":
			if i+1 >= len(args) {
				return "", 0, fmt.Errorf("flag %s requires a value", args[i])
			}
			if args[i] == "--cwd" {
				cwd = args[i+1]
			} else {
				limit, err = strconv.Atoi(args[i+1])
				if err != nil || limit <= 0 {
					return "", 0, fmt.Errorf("invalid value for --limit: %q", args[i+1])
				}
			}
			i++
		default:
			return "", 0, fmt.Errorf("unknown flag %q", args[i])
		}
	}
	return cwd, limit, nil
}

func getFlags(args []string) (cwd, id string, err error) {
	cwd = defaultCwd()
	var positional []string
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--cwd":
			if i+1 >= len(args) {
				return "", "", fmt.Errorf("flag %s requires a value", args[i])
			}
			cwd = args[i+1]
			i++
		default:
			if strings.HasPrefix(args[i], "-") {
				return "", "", fmt.Errorf("unknown flag %q", args[i])
			}
			positional = append(positional, args[i])
		}
	}
	if len(positional) != 1 {
		return "", "", fmt.Errorf("expected exactly one snapshot id, got %d", len(positional))
	}
	if !snapshot.ValidID(positional[0]) {
		return "", "", fmt.Errorf("invalid snapshot id %q", positional[0])
	}
	return cwd, positional[0], nil
}

func diffFlags(args []string) (cwd, from, to string, page snapshot.DiffPage, err error) {
	cwd = defaultCwd()
	var positional []string
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--cwd", "--offset", "--max-patch-bytes":
			if i+1 >= len(args) {
				return "", "", "", page, fmt.Errorf("flag %s requires a value", args[i])
			}
			value := args[i+1]
			switch args[i] {
			case "--cwd":
				cwd = value
			case "--offset":
				if page.Offset, err = intFlag(args[i], value, 0, snapshot.MaxPageOffset); err != nil {
					return "", "", "", page, err
				}
			default:
				if page.MaxPatchBytes, err = intFlag(args[i], value, snapshot.DiffMinPatchBytes, snapshot.DiffMaxPatchBytes); err != nil {
					return "", "", "", page, err
				}
			}
			i++
		default:
			if strings.HasPrefix(args[i], "-") {
				return "", "", "", page, fmt.Errorf("unknown flag %q", args[i])
			}
			positional = append(positional, args[i])
		}
	}
	if len(positional) != 2 {
		return "", "", "", page, fmt.Errorf("expected two snapshot ids, got %d", len(positional))
	}
	for _, id := range positional {
		if !snapshot.ValidID(id) {
			return "", "", "", page, fmt.Errorf("invalid snapshot id %q", id)
		}
	}
	return cwd, positional[0], positional[1], page, nil
}

func restorePlanFlags(args []string) (cwd, id string, query snapshot.PlanQuery, err error) {
	cwd = defaultCwd()
	var positional, paths []string
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--cwd", "--path", "--offset", "--current-tree":
			if i+1 >= len(args) {
				return "", "", query, fmt.Errorf("flag %s requires a value", args[i])
			}
			value := args[i+1]
			switch args[i] {
			case "--cwd":
				cwd = value
			case "--path":
				paths = append(paths, value)
			case "--offset":
				if query.Offset, err = intFlag(args[i], value, 0, snapshot.MaxPageOffset); err != nil {
					return "", "", query, err
				}
			default:
				if !snapshot.ValidObjectID(value) {
					return "", "", query, fmt.Errorf("invalid value for --current-tree: %q (want a lowercase object id)", value)
				}
				query.CurrentTree = value
			}
			i++
		default:
			if strings.HasPrefix(args[i], "-") {
				return "", "", query, fmt.Errorf("unknown flag %q", args[i])
			}
			positional = append(positional, args[i])
		}
	}
	if len(positional) != 1 {
		return "", "", query, fmt.Errorf("expected exactly one snapshot id, got %d", len(positional))
	}
	if !snapshot.ValidID(positional[0]) {
		return "", "", query, fmt.Errorf("invalid snapshot id %q", positional[0])
	}
	if query.Offset > 0 && query.CurrentTree == "" {
		return "", "", query, fmt.Errorf("--offset above 0 requires --current-tree from the first page")
	}
	query.Scope = snapshot.WholeTree()
	if len(paths) > 0 {
		if query.Scope, err = snapshot.ParseScope(paths); err != nil {
			return "", "", query, fmt.Errorf("invalid --path: %w", err)
		}
	}
	return cwd, positional[0], query, nil
}

func defaultCwd() string {
	cwd, err := os.Getwd()
	if err != nil {
		return "."
	}
	return cwd
}

func retentionReportFlags(args []string) (cwd string, offset int, err error) {
	cwd = defaultCwd()
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--cwd", "--offset":
			if i+1 >= len(args) {
				return "", 0, fmt.Errorf("flag %s requires a value", args[i])
			}
			if args[i] == "--cwd" {
				cwd = args[i+1]
			} else if offset, err = intFlag(args[i], args[i+1], 0, snapshot.MaxPageOffset); err != nil {
				return "", 0, err
			}
			i++
		default:
			return "", 0, fmt.Errorf("unknown flag %q", args[i])
		}
	}
	return cwd, offset, nil
}

func intFlag(name, value string, min, max int) (int, error) {
	n, err := strconv.Atoi(value)
	if err != nil || n < min || n > max {
		return 0, fmt.Errorf("invalid value for %s: %q (want an integer from %d through %d)", name, value, min, max)
	}
	return n, nil
}

func printJSON(stdout io.Writer, v any) error {
	enc := json.NewEncoder(stdout)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}
