package protocol

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"strings"

	"github.com/deneuv34/agent-snap/internal/snapshot"
)

// ServeRestore is the entry of `agent-snap serve --restore`, the only one that
// dispatches snapshot.restore. A cancel of ctx never ends its loop, so every
// line it takes before a snapshot.restore gets an answer. The loop ends after
// the answer to one snapshot.restore, or when the line channel closes, which
// happens only after the request in flight has answered. After it takes a
// snapshot.restore it takes no more lines, and the reader discards the rest
// until the end of input, so that the end of input still cancels the restore.
// The end of input cancels a snapshot.restore in flight and never a ping.
func ServeRestore(ctx context.Context, in io.Reader, out io.Writer) error {
	lines := make(chan string)
	ended := make(chan struct{})
	draining := make(chan struct{})
	stop := make(chan struct{})
	defer close(stop)
	var readErr error
	go func() {
		defer close(lines)
		scanner := bufio.NewScanner(in)
		scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
		for scanner.Scan() {
			select {
			case lines <- scanner.Text():
			case <-draining:
			case <-stop:
				return
			}
		}
		readErr = scanner.Err()
		close(ended)
	}()
	enc := json.NewEncoder(out)
	for text := range lines {
		line := strings.TrimSpace(text)
		if line == "" {
			continue
		}
		req, rerr := decodeRequest([]byte(line))
		var restored bool
		var err error
		if rerr == nil {
			restored, err = dispatchRestore(ctx, ended, draining, enc, &req)
		} else {
			err = writeResponse(enc, req.ID, nil, rerr)
		}
		if err != nil {
			return fmt.Errorf("write response: %w", err)
		}
		if restored {
			return nil
		}
	}
	if readErr != nil {
		return fmt.Errorf("read requests: %w", readErr)
	}
	return nil
}

// dispatchRestore writes its own response, because the answer to a
// snapshot.restore is written inside Store.Restore, while the core still
// discards stop signals.
func dispatchRestore(ctx context.Context, ended <-chan struct{}, draining chan<- struct{}, enc *json.Encoder, req *Request) (restored bool, err error) {
	var result any
	var rerr *Error
	switch req.Method {
	case "ping":
		result, rerr = pingRestore(ctx, req.Params)
	case "snapshot.restore":
		return true, restoreSnapshot(ctx, ended, draining, enc, req)
	default:
		rerr = &Error{Code: CodeMethodNotFound, Message: "method not found"}
	}
	return false, writeResponse(enc, req.ID, result, rerr)
}

func pingRestore(ctx context.Context, params map[string]any) (any, *Error) {
	if err := validateParams(params, "cwd"); err != nil {
		return nil, err
	}
	var cwd string
	if _, present := params["cwd"]; present {
		var rerr *Error
		if cwd, rerr = requireString(params, "cwd"); rerr != nil {
			return nil, rerr
		}
	}
	return map[string]string{"status": "ok", "version": Version, "restore": restoreSupport(ctx, cwd)}, nil
}

func restoreSupport(ctx context.Context, cwd string) string {
	err := snapshot.CheckRestoreMachine(ctx)
	if err == nil && cwd != "" {
		err = checkWorktreeSupport(cwd)
	}
	switch {
	case ctx.Err() != nil:
		return "restore cancelled before the write"
	case err != nil:
		return err.Error()
	}
	return "supported"
}

func checkWorktreeSupport(cwd string) error {
	store, err := snapshot.New(cwd)
	if err != nil {
		return err
	}
	return store.CheckRestoreSupport()
}

func restoreSnapshot(ctx context.Context, ended <-chan struct{}, draining chan<- struct{}, enc *json.Encoder, req *Request) error {
	close(draining)
	cwd, restoreReq, rerr := restoreParams(req.Params)
	if rerr != nil {
		return writeResponse(enc, req.ID, nil, rerr)
	}
	store, err := snapshot.New(cwd)
	if err != nil {
		return writeResponse(enc, req.ID, nil, &Error{Code: CodeInternalError, Message: err.Error()})
	}
	reqCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() {
		select {
		case <-ended:
			cancel()
		case <-reqCtx.Done():
		}
	}()
	var writeErr error
	err = store.Restore(reqCtx, restoreReq, nil, func(result snapshot.RestoreResult) {
		writeErr = writeResponse(enc, req.ID, result, nil)
	})
	if err != nil {
		return writeResponse(enc, req.ID, nil, storeError(err))
	}
	return writeErr
}

func restoreParams(params map[string]any) (string, snapshot.RestoreRequest, *Error) {
	var req snapshot.RestoreRequest
	if err := validateParams(params, "cwd", "snapshot", "current_tree", "result_tree", "backup", "paths"); err != nil {
		return "", req, err
	}
	cwd, rerr := requireString(params, "cwd")
	if rerr != nil {
		return "", req, rerr
	}
	if req.Snapshot, rerr = requireSnapshotID(params, "snapshot"); rerr != nil {
		return "", req, rerr
	}
	if req.CurrentTree, rerr = requireObjectID(params, "current_tree"); rerr != nil {
		return "", req, rerr
	}
	if req.ResultTree, rerr = requireObjectID(params, "result_tree"); rerr != nil {
		return "", req, rerr
	}
	if req.Backup, rerr = requireSnapshotID(params, "backup"); rerr != nil {
		return "", req, rerr
	}
	if req.Scope, rerr = optionalScope(params); rerr != nil {
		return "", req, rerr
	}
	return cwd, req, nil
}
