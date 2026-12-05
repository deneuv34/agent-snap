//go:build darwin || linux

package main

import (
	"bytes"
	"context"
	"encoding/hex"
	"os"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/deneuv34/agent-snap/internal/snapshot"
)

const (
	dropModeEnv = "AGENT_SNAP_TEST_DROP_MODE"
	dropCodeEnv = "AGENT_SNAP_TEST_DROP_CODE"
)

type dropCall = func(*snapshot.Store, context.Context, string, string, func(snapshot.DropPrompt) bool, func() bool) (snapshot.DropResult, error)

func init() {
	if code := os.Getenv(dropCodeEnv); code != "" {
		fixed, err := hex.DecodeString(code)
		if err != nil {
			panic(err)
		}
		codeSource = bytes.NewReader(fixed)
	}
	mode, arg, _ := strings.Cut(os.Getenv(dropModeEnv), ":")
	real := storeDrop
	switch mode {
	case "signal-after-confirm":
		sig := map[string]syscall.Signal{"INT": syscall.SIGINT, "HUP": syscall.SIGHUP}[arg]
		storeDrop = func(s *snapshot.Store, ctx context.Context, ns, digest string, confirm func(snapshot.DropPrompt) bool, beforeGit func() bool) (snapshot.DropResult, error) {
			return real(s, ctx, ns, digest, func(p snapshot.DropPrompt) bool {
				ok := confirm(p)
				if ok {
					syscall.Kill(os.Getpid(), sig)
				}
				return ok
			}, beforeGit)
		}
	case "signal-before-git":
		micros, err := strconv.Atoi(arg)
		if err != nil {
			panic(err)
		}
		storeDrop = func(s *snapshot.Store, ctx context.Context, ns, digest string, confirm func(snapshot.DropPrompt) bool, beforeGit func() bool) (snapshot.DropResult, error) {
			return real(s, ctx, ns, digest, confirm, func() bool {
				syscall.Kill(os.Getpid(), syscall.SIGINT)
				time.Sleep(time.Duration(micros) * time.Microsecond)
				return beforeGit()
			})
		}
	case "dropped-with-an-unchanged-ref":
		storeDrop = func(_ *snapshot.Store, _ context.Context, ns, digest string, _ func(snapshot.DropPrompt) bool, _ func() bool) (snapshot.DropResult, error) {
			zero := 0
			return snapshot.DropResult{
				Outcome: snapshot.DropDropped, Namespace: ns, Digest: digest, Record: "/record.txt", GitExit: &zero,
				Totals: snapshot.DropTotals{Listed: 2, Unchanged: 1, Absent: 1},
			}, nil
		}
	}
}
