//go:build darwin || linux

package snapshot

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
)

// Tests in this package replace these variables. Nothing else reaches them,
// and no environment variable does.
var (
	// afterRestoreStep runs after each step with its number, and at 8.plan,
	// 10.indextime, and 10.signals inside steps 8 and 10. Point 10 comes after
	// the write's Git exited, and point 11 after the cleanup.
	afterRestoreStep = func(string) {}

	// recordedStat parses what ls-files --debug -z printed for the step-5 index.
	recordedStat = parseRecordedStat

	chtimesFile = os.Chtimes

	removeScratch = os.RemoveAll

	restoreLog io.Writer = os.Stderr
)

var gitVersionPattern = regexp.MustCompile(`^git version ([0-9]+)\.([0-9]+)`)

type restoreNext interface{ conclude() RestoreResult }

type restoreDone struct{ result RestoreResult }

func (d restoreDone) conclude() RestoreResult { return d.result }

type restoreStarted struct {
	run   *restoreRun
	write *restoreWrite
}

type restoreRun struct {
	ctx       context.Context
	s         *Store
	req       RestoreRequest
	discarded func(RestoreStage, int)

	snap, backup item
	lock         *restoreLock
	dir          string
	git          *restoreGit
	fingerprint  string
	c            capture
	computed     computedPlan
	catch        *signalCatch
}

// Restore applies one restore plan to the working tree, in the eleven steps of
// FR-16. Every error it returns means that the request wrote nothing. Once Git
// started, it returns a result and no error. discarded is called, if set, each
// time the core discards a stop signal from step 10 on, with the stage and the
// process group that the lock file names. Group 0 means that the write's Git
// has not started. The stop signals stay caught until Restore returns, and the
// caller keeps catching them until it has written the answer.
func (s *Store) Restore(ctx context.Context, req RestoreRequest, discarded func(RestoreStage, int)) (RestoreResult, error) {
	r := &restoreRun{ctx: ctx, s: s, req: req, discarded: discarded}
	next, err := r.begin()
	if err != nil {
		r.abandon()
		return RestoreResult{}, err
	}
	return next.conclude(), nil
}

// begin runs steps 1 to 10 up to the start of the write's Git. It returns an
// error, a finished result, or a started write, and nothing else.
func (r *restoreRun) begin() (restoreNext, error) {
	for _, s := range []struct {
		point string
		run   func() error
	}{
		{"1", r.req.check},
		{"2", r.resolve},
		{"3", r.matchBackup},
		{"4", r.takeLock},
		{"5", r.captureWorktree},
	} {
		if err := r.step(s.point, s.run); err != nil {
			return nil, err
		}
	}

	var applied bool
	if err := r.step("6", func() (err error) { applied, err = r.alreadyApplied(); return err }); err != nil {
		return nil, err
	}
	if applied {
		return r.finishApplied(), nil
	}

	for _, s := range []struct {
		point string
		run   func() error
	}{
		{"7", r.checkStale},
		{"8", r.recompute},
		{"9", r.writeResultTree},
	} {
		if err := r.step(s.point, s.run); err != nil {
			return nil, err
		}
	}
	return r.startWrite()
}

func (r *restoreRun) step(point string, run func() error) error {
	if err := r.refusal(run()); err != nil {
		return err
	}
	afterRestoreStep(point)
	return r.refusal(nil)
}

// refusal reads a cancel as the cause of a failure, because a cancelled Git
// command fails with whatever its own error says.
func (r *restoreRun) refusal(err error) error {
	if ctxErr := r.ctx.Err(); ctxErr != nil {
		return cancelledError{ctxErr}
	}
	return err
}

func (r *restoreRun) resolve() error {
	version, err := gitVersion(r.ctx)
	if err != nil {
		return fmt.Errorf("read git version: %w", err)
	}
	if err := checkGitVersion(version); err != nil {
		return err
	}
	if err := r.lookUp(); err != nil {
		return err
	}
	if r.req.Scope.whole() && r.req.ResultTree != r.snap.tree {
		return ErrResultMismatch
	}
	return nil
}

func checkGitVersion(out string) error {
	m := gitVersionPattern.FindStringSubmatch(out)
	if m == nil {
		return fmt.Errorf("read git version: unexpected output %q", strings.TrimSpace(out))
	}
	major, _ := strconv.Atoi(m[1])
	minor, _ := strconv.Atoi(m[2])
	if major < 2 || major == 2 && minor < 30 {
		return ErrGitTooOld
	}
	return nil
}

func (r *restoreRun) lookUp() error {
	snap, err := r.s.lookup(r.ctx, r.req.Snapshot)
	if err != nil {
		return err
	}
	backup, err := r.s.lookup(r.ctx, r.req.Backup)
	if err != nil {
		return err
	}
	r.snap, r.backup = snap, backup
	return nil
}

func (r *restoreRun) matchBackup() error {
	if r.backup.tree != r.req.CurrentTree {
		return ErrBackupMismatch
	}
	return nil
}

// takeLock looks both snapshots up again once it holds the lock. A drop takes
// the same lock, so one that ran between step 2 and here would have deleted
// the backup after its lookup, and none can run after this one.
func (r *restoreRun) takeLock() error {
	lock, err := r.s.lockRestore()
	if err != nil {
		return err
	}
	r.lock = lock
	return r.lookUp()
}

func (r *restoreRun) captureWorktree() error {
	dir, _, err := createScratchIndex(r.s.repo)
	if err != nil {
		return err
	}
	r.dir = dir
	if r.git, r.fingerprint, err = r.s.newRestoreGit(r.ctx, dir); err != nil {
		return err
	}
	r.c, err = r.git.captureCurrent(r.ctx)
	return err
}

func (r *restoreRun) alreadyApplied() (bool, error) {
	if r.c.current != r.req.ResultTree {
		return false, nil
	}
	tree, err := r.c.resultTreeOf(r.ctx, r.req.Scope, r.snap.tree, r.s.newHash)
	if err != nil {
		return false, err
	}
	if tree != r.req.ResultTree {
		return false, ErrResultMismatch
	}
	return true, nil
}

func (r *restoreRun) finishApplied() restoreDone {
	result := r.baseResult(OutcomeAlreadyApplied)
	result.AfterTree = r.c.current
	r.abandon()
	return restoreDone{result}
}

func (r *restoreRun) checkStale() error {
	if r.c.current != r.req.CurrentTree {
		return ErrStale
	}
	return nil
}

func (r *restoreRun) recompute() error {
	computed, err := r.c.computePlan(r.ctx, r.req.Scope, r.snap.tree)
	if err != nil {
		return err
	}
	switch {
	case !computed.plan.applicable(computed.blockers):
		return ErrNotApplicable
	case computed.resultTree != r.req.ResultTree:
		return ErrResultMismatch
	}
	r.computed = computed
	afterRestoreStep("8.plan")
	return r.checkRecordedStat()
}

// checkRecordedStat judges each planned path on the stat that the step-5
// capture recorded, never on the disk. That recorded stat is what Git trusts
// when it checks the path before the write.
func (r *restoreRun) checkRecordedStat() error {
	out, err := r.git.listRecordedStat(r.ctx)
	if err != nil {
		return err
	}
	records, err := recordedStat(out)
	if err != nil {
		return err
	}
	device, err := r.lock.device()
	if err != nil {
		return err
	}
	second := r.lock.lockTime.Unix()
	for _, c := range r.computed.plan.changes {
		if c.cur == nil {
			continue
		}
		rec, ok := records[c.path]
		switch {
		case !ok:
			return fmt.Errorf("read recorded stat: Git printed no record for planned path %q", c.path)
		case rec.device != device:
			return ErrOneFileSystem
		case rec.ctime >= second && rec.mtime < second:
			return ErrPlannedFileChanged
		}
	}
	return nil
}

func (r *restoreRun) writeResultTree() error {
	if r.req.Scope.whole() {
		return nil
	}
	tree, err := r.git.writeResultTree(r.ctx, r.computed.plan.result)
	if err != nil {
		return err
	}
	if tree != r.computed.resultTree {
		return fmt.Errorf("write result tree: Git wrote %s and the plan hashed %s", tree, r.computed.resultTree)
	}
	return nil
}

// startWrite is step 10 up to the process start. Everything in it that can
// fail or wait runs before the signal catch, so a signal still cancels it.
func (r *restoreRun) startWrite() (restoreNext, error) {
	config, err := r.git.readConfig(r.ctx)
	if err = r.refusal(err); err != nil {
		return nil, err
	}
	if config != r.fingerprint {
		return nil, r.refusal(ErrConfigChanged)
	}
	if err := r.refusal(r.setIndexTime()); err != nil {
		return nil, err
	}
	afterRestoreStep("10.indextime")

	r.catch = catchStopSignals(r.discarded)
	afterRestoreStep("10.signals")
	if err := r.refusal(nil); err != nil {
		return nil, err
	}

	write, err := r.git.startWrite(r.ctx, r.lock, r.c.current, r.req.ResultTree)
	if err != nil {
		return nil, err
	}
	r.catch.in(StageWrite, write.pgid())
	return &restoreStarted{run: r, write: write}, nil
}

// setIndexTime makes Git compare the content of exactly the entries that
// changed in T's second or later. Any other time would let Git trust stale
// stat data or compare every planned path before it writes the first.
func (r *restoreRun) setIndexTime() error {
	t := r.lock.lockTime
	if t.Unix() <= 0 {
		return fmt.Errorf("set index time: restore time %d is not a time Git compares", t.Unix())
	}
	index := filepath.Join(r.dir, captureIndexName)
	if err := chtimesFile(index, t, t); err != nil {
		return fmt.Errorf("set index time: %w", err)
	}
	info, err := os.Stat(index)
	if err != nil {
		return fmt.Errorf("set index time: %w", err)
	}
	if !info.ModTime().Equal(t) {
		return fmt.Errorf("set index time: the index reads back as %s, not %s", info.ModTime().UTC().Format("2006-01-02T15:04:05.000000000Z"), t.UTC().Format("2006-01-02T15:04:05Z"))
	}
	return nil
}

// conclude is the rest of step 10 and step 11. It has no error return, so no
// code after the process start can answer with an error.
func (w *restoreStarted) conclude() RestoreResult {
	r := w.run
	ctx := context.WithoutCancel(r.ctx)
	logRestoreFailure("write the lock line", writeLockLine(r.lock.file, lockWrite, w.write.pgid()))
	end := w.write.wait()
	afterRestoreStep("10")

	after, captureErr := r.git.captureAfterWrite(ctx, func(pgid int) {
		r.catch.in(StageCheck, pgid)
		logRestoreFailure("write the lock line", writeLockLine(r.lock.file, lockCheck, pgid))
	})
	result := r.report(ctx, end, after, captureErr)
	r.cleanup()
	afterRestoreStep("11")
	r.catch.stop()
	return result
}

func (r *restoreRun) baseResult(outcome RestoreOutcome) RestoreResult {
	return RestoreResult{
		Outcome:     outcome,
		Snapshot:    PlanSnapshot{ID: r.req.Snapshot, Commit: r.snap.commit, Tree: r.snap.tree},
		Backup:      PlanSnapshot{ID: r.req.Backup, Commit: r.backup.commit, Tree: r.backup.tree},
		Paths:       r.req.Scope.Paths(),
		CurrentTree: r.req.CurrentTree,
		ResultTree:  r.req.ResultTree,
		AtTarget:    []string{},
		AtCurrent:   []string{},
		AtNeither:   []string{},
		Unplanned:   []string{},
	}
}

// report names where the capture after the write holds each path, and claims
// nothing about what Git tried.
func (r *restoreRun) report(ctx context.Context, end writeEnd, after string, captureErr error) RestoreResult {
	result := r.baseResult(decideOutcome(end.status, captureErr, after, r.req.ResultTree))
	result.Error = end.errorText
	result.Totals.Planned = len(r.computed.plan.changes)
	if captureErr != nil {
		return result
	}
	if after == r.req.ResultTree {
		result.AfterTree = after
		for _, c := range r.computed.plan.changes {
			result.Totals.AtTarget++
			result.AtTarget = appendCapped(result.AtTarget, c.path)
		}
		return result
	}
	held, err := r.git.ev.listTree(ctx, after)
	if err != nil {
		result.Outcome = OutcomeUnknown
		return result
	}
	result.AfterTree = after
	r.place(&result, held)
	return result
}

func (r *restoreRun) place(result *RestoreResult, after listing) {
	plan := r.computed.plan
	for i := range plan.changes {
		c := &plan.changes[i]
		got, held := after.at(c.path)
		switch {
		case sameLeaf(c.tgt, got, held):
			result.Totals.AtTarget++
			result.AtTarget = appendCapped(result.AtTarget, c.path)
		case sameLeaf(c.cur, got, held):
			result.Totals.AtCurrent++
			result.AtCurrent = appendCapped(result.AtCurrent, c.path)
		default:
			result.Totals.AtNeither++
			result.AtNeither = appendCapped(result.AtNeither, c.path)
		}
	}
	unplanned := differingPaths(after, plan.result, plan.paths())
	result.Totals.Unplanned = len(unplanned)
	for _, path := range unplanned[:min(len(unplanned), restoreListLimit)] {
		var lossy bool
		result.Unplanned = append(result.Unplanned, repairUTF8([]byte(path), &lossy))
	}
}

func sameLeaf(want *leaf, got leaf, held bool) bool {
	if want == nil {
		return !held
	}
	return held && got.mode == want.mode && got.oid == want.oid
}

func appendCapped(list []string, path string) []string {
	if len(list) < restoreListLimit {
		list = append(list, path)
	}
	return list
}

func differingPaths(after, result listing, skip map[string]bool) []string {
	var paths []string
	for i, j := 0, 0; i < len(after) || j < len(result); {
		var a, b *leaf
		switch {
		case j == len(result) || i < len(after) && after[i].path < result[j].path:
			a, i = &after[i], i+1
		case i == len(after) || result[j].path < after[i].path:
			b, j = &result[j], j+1
		default:
			a, b, i, j = &after[i], &result[j], i+1, j+1
		}
		if path := pathOf(a, b); !skip[path] && (a == nil || b == nil || *a != *b) {
			paths = append(paths, path)
		}
	}
	return paths
}

func (r *restoreRun) abandon() {
	if r.catch != nil {
		r.catch.stop()
		r.catch = nil
	}
	r.cleanup()
}

// cleanup never changes what Restore answers. A failure goes to the core's
// standard error, with no file content.
func (r *restoreRun) cleanup() {
	if r.dir != "" {
		logRestoreFailure("remove the scratch directory", removeScratch(r.dir))
		r.dir = ""
	}
	if r.lock != nil {
		logRestoreFailure("end the restore lock", r.lock.release())
		r.lock = nil
	}
}

func logRestoreFailure(operation string, err error) {
	if err != nil {
		fmt.Fprintf(restoreLog, "agent-snap: restore: %s: %s\n", operation, strings.ReplaceAll(err.Error(), "\n", "; "))
	}
}

// signalCatch catches the four stop signals and discards them. Go's default
// action for each would end the core, and an ignored signal would stay
// ignored in the processes the core starts.
type signalCatch struct {
	signals chan os.Signal
	done    chan struct{}

	mu    sync.Mutex
	stage RestoreStage
	pgid  int
}

func catchStopSignals(discarded func(RestoreStage, int)) *signalCatch {
	c := &signalCatch{signals: make(chan os.Signal, 4), done: make(chan struct{}), stage: StageWrite}
	signal.Notify(c.signals, syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP, syscall.SIGQUIT)
	go func() {
		defer close(c.done)
		for range c.signals {
			if discarded != nil {
				discarded(c.where())
			}
		}
	}()
	return c
}

func (c *signalCatch) in(stage RestoreStage, pgid int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.stage, c.pgid = stage, pgid
}

func (c *signalCatch) where() (RestoreStage, int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.stage, c.pgid
}

func (c *signalCatch) stop() {
	signal.Stop(c.signals)
	close(c.signals)
	<-c.done
}

type statRecord struct {
	ctime, mtime int64
	device       uint32
}

// One record is the path, a NUL, and five fixed lines.
var recordedStatLines = regexp.MustCompile(`^  ctime: ([0-9]+):[0-9]+\n  mtime: ([0-9]+):[0-9]+\n  dev: ([0-9]+)\tino: [0-9]+\n  uid: [0-9]+\tgid: [0-9]+\n  size: [0-9]+\tflags: [0-9]+\n`)

func parseRecordedStat(out string) (map[string]statRecord, error) {
	records := map[string]statRecord{}
	for rest := out; rest != ""; {
		path, lines, ok := strings.Cut(rest, "\x00")
		m := recordedStatLines.FindStringSubmatch(lines)
		if !ok || m == nil {
			return nil, fmt.Errorf("read recorded stat: ls-files --debug printed a record that does not match its form after %q", path)
		}
		ctime, _ := strconv.ParseInt(m[1], 10, 64)
		mtime, _ := strconv.ParseInt(m[2], 10, 64)
		device, err := strconv.ParseUint(m[3], 10, 32)
		if err != nil {
			return nil, fmt.Errorf("read recorded stat: device %q of %q: %w", m[3], path, err)
		}
		records[path] = statRecord{ctime: ctime, mtime: mtime, device: uint32(device)}
		rest = lines[len(m[0]):]
	}
	return records, nil
}
