//go:build darwin || linux

package main

import (
	"bytes"
	"context"
	"encoding/hex"
	"os"
	"strings"
	"syscall"

	"github.com/deneuv34/agent-snap/internal/snapshot"
)

const (
	restoreModeEnv = "AGENT_SNAP_TEST_RESTORE_MODE"
	restoreCodeEnv = "AGENT_SNAP_TEST_RESTORE_CODE"
)

func init() {
	if code := os.Getenv(restoreCodeEnv); code != "" {
		fixed, err := hex.DecodeString(code)
		if err != nil {
			panic(err)
		}
		restoreCodeSource = bytes.NewReader(fixed)
	}
	mode, arg, _ := strings.Cut(os.Getenv(restoreModeEnv), ":")
	switch mode {
	case "stale-later-page":
		realPlan := storePlanRestore
		storePlanRestore = func(s *snapshot.Store, ctx context.Context, id string, q snapshot.PlanQuery) (snapshot.RestorePlan, error) {
			plan, err := realPlan(s, ctx, id, q)
			if err == nil && q.Offset == 0 {
				if writeErr := os.WriteFile(arg, []byte("mutated between pages\n"), 0o644); writeErr != nil {
					panic(writeErr)
				}
			}
			return plan, err
		}
	case "change-before-backup":
		realCreate := storeCreateBackup
		storeCreateBackup = func(s *snapshot.Store, ctx context.Context, reason string, origin snapshot.Origin) (snapshot.Snapshot, error) {
			if err := os.WriteFile(arg, []byte("mutated before backup\n"), 0o644); err != nil {
				panic(err)
			}
			return realCreate(s, ctx, reason, origin)
		}
	case "cancel-before-restore":
		realRestore := storeRestore
		storeRestore = func(s *snapshot.Store, ctx context.Context, req snapshot.RestoreRequest, discarded func(snapshot.RestoreStage, int), answer func(snapshot.RestoreResult)) error {
			_ = syscall.Kill(os.Getpid(), syscall.SIGINT)
			<-ctx.Done()
			return realRestore(s, ctx, req, discarded, answer)
		}
	case "synthetic-unknown":
		storeRestore = func(_ *snapshot.Store, _ context.Context, req snapshot.RestoreRequest, _ func(snapshot.RestoreStage, int), answer func(snapshot.RestoreResult)) error {
			answer(snapshot.RestoreResult{
				Outcome:     snapshot.OutcomeUnknown,
				Snapshot:    snapshot.PlanSnapshot{ID: req.Snapshot, Commit: req.ResultTree, Tree: req.ResultTree},
				Backup:      snapshot.PlanSnapshot{ID: req.Backup, Commit: req.CurrentTree, Tree: req.CurrentTree},
				Paths:       req.Scope.Paths(),
				CurrentTree: req.CurrentTree,
				ResultTree:  req.ResultTree,
				Error:       "git exited with status 128\n\x1b[31mforged stderr",
				Totals:      snapshot.RestoreTotals{Planned: 1},
				AtTarget:    []string{},
				AtCurrent:   []string{},
				AtNeither:   []string{},
				Unplanned:   []string{},
			})
			return nil
		}
	}
}
