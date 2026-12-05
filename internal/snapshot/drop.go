//go:build darwin || linux

package snapshot

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

const dropRefLimit = 10001

var (
	afterDropStep = func(string) {}

	runDropGit = func(cmd *exec.Cmd) error {
		if err := cmd.Start(); err != nil {
			return err
		}
		return cmd.Wait()
	}

	readAfterDrop = (*Store).readNamespace

	userCacheDir           = os.UserCacheDir
	dropOwner              = os.Geteuid
	dropLog      io.Writer = os.Stderr

	signalNames = map[syscall.Signal]string{
		syscall.SIGHUP: "SIGHUP", syscall.SIGINT: "SIGINT", syscall.SIGQUIT: "SIGQUIT", syscall.SIGABRT: "SIGABRT",
		syscall.SIGKILL: "SIGKILL", syscall.SIGSEGV: "SIGSEGV", syscall.SIGPIPE: "SIGPIPE", syscall.SIGALRM: "SIGALRM",
		syscall.SIGTERM: "SIGTERM",
	}
)

func CheckDropSupport(ctx context.Context) error {
	version, err := gitVersion(ctx)
	if err != nil {
		return fmt.Errorf("read git version: %w", err)
	}
	err = checkGitVersion(version)
	if errors.Is(err, ErrGitTooOld) {
		return ErrDropGitTooOld
	}
	return err
}

type namespaceView struct {
	report NamespaceReport
	lines  []digestLine
	entry  worktreeEntry
	mapped bool
}

func (s *Store) readNamespace(ctx context.Context, namespace string) (namespaceView, error) {
	all, err := s.mapWorktrees(ctx)
	if err != nil {
		return namespaceView{}, err
	}
	reads, _, err := s.readNamespaces(ctx)
	if err != nil {
		return namespaceView{}, err
	}
	view := namespaceView{}
	view.entry, view.mapped = all[namespace]
	one, mapped := map[string]*namespaceRead{}, map[string]worktreeEntry{}
	if read := reads[namespace]; read != nil {
		one[namespace] = read
	}
	if view.mapped {
		mapped[namespace] = view.entry
	}
	if err := s.readSymbolicLatests(ctx, one, mapped); err != nil {
		return namespaceView{}, err
	}
	if err := s.typeLatests(ctx, one); err != nil {
		return namespaceView{}, err
	}
	if read := one[namespace]; read != nil {
		view.report = s.namespaceReport(namespace, read, view.entry.path)
		view.lines = read.lines
	}
	return view, nil
}

func (s *Store) readOrDecline(ctx context.Context, namespace string) (namespaceView, error) {
	view, err := s.readNamespace(ctx, namespace)
	if err != nil && ctx.Err() != nil {
		return namespaceView{}, fmt.Errorf("%w: %w", ErrDropDeclined, err)
	}
	return view, err
}

func refuseDrop(view namespaceView, namespace, digest string) error {
	for _, line := range view.lines {
		if line.value == valueBroken {
			return fmt.Errorf("%w: %s", ErrBrokenRef, line.ref)
		}
	}
	switch {
	case len(view.lines) == 0:
		return ErrNamespaceNotFound
	case view.report.Digest != digest:
		return ErrNamespaceChanged
	case len(view.lines) > dropRefLimit:
		return tooManyRefs(namespace)
	}
	return nil
}

// Drop deletes every ref of one namespace in one transaction, in steps 4 to
// 10 of FR-18. An error means that Git never started and nothing was deleted.
// Once Git started, Drop returns a result and no error. confirm shows the
// prompt and returns whether the person typed the code. beforeGit is the last
// decision, and Git starts only when it returns true. Steps 4 to 6 run on ctx,
// and steps 7 to 10 on a context that cannot be cancelled.
func (s *Store) Drop(ctx context.Context, namespace, digest string, confirm func(DropPrompt) bool, beforeGit func() bool) (DropResult, error) {
	if !ValidNamespace(namespace) || !ValidDigest(digest) {
		return DropResult{}, fmt.Errorf("invalid drop request: namespace %q and digest %q are not 16 and 64 lowercase hex digits", namespace, digest)
	}
	first, err := s.readOrDecline(ctx, namespace)
	if err == nil {
		err = refuseDrop(first, namespace, digest)
	}
	if err != nil {
		return DropResult{}, err
	}
	afterDropStep("4")

	base, err := s.dropBase(namespace)
	if err != nil {
		return DropResult{}, err
	}
	if !confirm(DropPrompt{Namespace: first.report, Mapped: first.mapped, Record: base + ".txt"}) {
		return DropResult{}, ErrDropDeclined
	}
	afterDropStep("5")

	lock, err := lockDropWorktree(first)
	if err != nil {
		return DropResult{}, err
	}
	run, err := s.prepareDrop(ctx, namespace, digest, base, lock, beforeGit)
	if err != nil {
		endDropLock(lock)
		return DropResult{}, err
	}
	return run.execute()
}

func (s *Store) dropBase(namespace string) (string, error) {
	cache, err := userCacheDir()
	if err != nil {
		return "", fmt.Errorf("find the user cache directory: %w", err)
	}
	dir := filepath.Join(cache, "agent-snap", "drops")
	if !outsideWorktree(s.repo, dir) {
		return "", fmt.Errorf("the drop record directory %s is inside the worktree %s", dir, s.repo)
	}
	return filepath.Join(dir, s.now().UTC().Format(idTimeLayout)+"-"+namespace), nil
}

func lockDropWorktree(view namespaceView) (*restoreLock, error) {
	if !view.mapped {
		return nil, nil
	}
	path := filepath.Join(view.entry.gitDir, restoreLockName)
	f, err := openLockFile(path, os.O_RDONLY)
	if err != nil {
		return nil, err
	}
	if err := flockFile(f, syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, ErrRestoreRunning
		}
		return nil, fmt.Errorf("take restore lock: %w", err)
	}
	lock := &restoreLock{file: f}
	if err := lockedFileIsOnPath(f, path); err != nil {
		logDropFailure("end the restore lock", lock.unlock())
		return nil, err
	}
	return lock, nil
}

func endDropLock(lock *restoreLock) {
	if lock != nil {
		logDropFailure("end the restore lock", lock.unlock())
	}
}

func logDropFailure(operation string, err error) {
	if err != nil {
		fmt.Fprintf(dropLog, "agent-snap: drop: %s: %s\n", operation, strings.ReplaceAll(err.Error(), "\n", "; "))
	}
}

type dropFiles struct{ record, out, errs *os.File }

func (d *dropFiles) close() {
	for _, f := range []*os.File{d.record, d.out, d.errs} {
		if f != nil {
			f.Close()
		}
	}
}

type dropRun struct {
	ctx       context.Context
	store     *Store
	git       *Store
	namespace string
	result    DropResult
	listed    []digestLine
	files     dropFiles
	errPath   string
	lock      *restoreLock
}

func (s *Store) prepareDrop(ctx context.Context, namespace, digest, base string, lock *restoreLock, beforeGit func() bool) (*dropRun, error) {
	second, err := s.readOrDecline(ctx, namespace)
	if err == nil && second.report.Digest != digest {
		err = ErrNamespaceChanged
	}
	if err != nil {
		return nil, err
	}
	afterDropStep("6")

	ctx = context.WithoutCancel(ctx)
	if !beforeGit() {
		return nil, ErrDropDeclined
	}
	afterDropStep("7")

	files, git, err := s.writeDropFiles(ctx, namespace, base, second)
	if err != nil {
		return nil, err
	}
	afterDropStep("8")
	return &dropRun{
		ctx: ctx, store: s, git: git, namespace: namespace, listed: second.lines, files: files, errPath: base + ".err", lock: lock,
		result: DropResult{Namespace: namespace, Digest: digest, Record: base + ".txt", Totals: DropTotals{Listed: len(second.lines)}},
	}, nil
}

// A ref with an object ID, direct or symbolic, goes only while it holds that
// ID. A dangling symbolic latest has no value to check, and a missing latest
// is guarded, so that a create after the read refuses the drop.
func (s *Store) dropTransaction(namespace string, view namespaceView) string {
	var b strings.Builder
	b.WriteString("start\n")
	for _, line := range view.lines {
		if line.value == s.zeroOID {
			fmt.Fprintf(&b, "delete %s\n", line.ref)
		} else {
			fmt.Fprintf(&b, "delete %s %s\n", line.ref, line.value)
		}
	}
	if view.report.Latest == LatestMissing {
		fmt.Fprintf(&b, "verify %s %s\n", s.inNamespace(namespace).latestRef(), s.zeroOID)
	}
	b.WriteString("prepare\ncommit\n")
	return b.String()
}

func (s *Store) writeDropFiles(ctx context.Context, namespace, base string, view namespaceView) (dropFiles, *Store, error) {
	var files dropFiles
	fail := func(err error) (dropFiles, *Store, error) {
		files.close()
		return dropFiles{}, nil, err
	}
	var err error
	if files.record, err = createDropRecord(base+".txt", s.dropTransaction(namespace, view)); err != nil {
		return fail(err)
	}
	afterDropStep("8.synced")
	if files.out, err = createStreamFile(base + ".out"); err != nil {
		return fail(err)
	}
	if files.errs, err = createStreamFile(base + ".err"); err != nil {
		return fail(err)
	}
	git, err := s.withNewHooksDir(ctx, base+".hooks")
	if err != nil {
		return fail(err)
	}
	return files, git, nil
}

func createDropRecord(path, transaction string) (*os.File, error) {
	dir := filepath.Dir(path)
	if err := checkDropDir(dir); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return nil, fmt.Errorf("create the drop record: %w", err)
	}
	if err := writeSynced(f, dir, transaction); err != nil {
		f.Close()
		return nil, fmt.Errorf("write the drop record: %w", err)
	}
	return f, nil
}

func writeSynced(f *os.File, dir, content string) error {
	if _, err := f.WriteString(content); err != nil {
		return err
	}
	if err := f.Sync(); err != nil {
		return err
	}
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	if err := d.Sync(); err != nil {
		return err
	}
	_, err = f.Seek(0, io.SeekStart)
	return err
}

func checkDropDir(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create the drop record directory: %w", err)
	}
	info, err := os.Lstat(dir)
	if err != nil {
		return fmt.Errorf("read the drop record directory: %w", err)
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !info.IsDir() || info.Mode().Perm() != 0o700 || int(st.Uid) != dropOwner() {
		return fmt.Errorf("the drop record directory %s is not a directory that the user owns with mode 0700", dir)
	}
	return nil
}

func createStreamFile(path string) (*os.File, error) {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return nil, fmt.Errorf("create the drop stream file: %w", err)
	}
	return f, nil
}

// Git starts in a new session, with no pipe to this process and with no
// context, so no signal that reaches the CLI reaches it, and the lock
// descriptor is the only one it inherits. After the process starts, execute
// has no error to return.
func (r *dropRun) execute() (DropResult, error) {
	cmd := r.git.build(func(args ...string) *exec.Cmd { return exec.Command("git", args...) }, nil,
		"-c", "core.filesRefLockTimeout=1000", "update-ref", "--no-deref", "--stdin")
	cmd.Stdin, cmd.Stdout, cmd.Stderr = r.files.record, r.files.out, r.files.errs
	if r.lock != nil {
		cmd.ExtraFiles = []*os.File{r.lock.file}
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	waitErr := runDropGit(cmd)
	r.files.close()
	if cmd.Process == nil {
		endDropLock(r.lock)
		if waitErr == nil {
			waitErr = errors.New("the runner started no process")
		}
		return DropResult{}, fmt.Errorf("start git: %w", waitErr)
	}
	afterDropStep("9")
	return r.conclude(waitErr), nil
}

func (r *dropRun) conclude(waitErr error) DropResult {
	result := r.result
	noteGitEnd(&result, waitErr)
	after, err := readAfterDrop(r.store, r.ctx, r.namespace)
	var left []string
	if err == nil {
		result.Totals, left = classifyListed(r.listed, after.lines)
	} else {
		logDropFailure("read the namespace after the drop", err)
	}
	result.Outcome = dropOutcome(result, err == nil)
	if result.Outcome == DropUnknown {
		result.Left = left
	}
	endDropLock(r.lock)
	if result.GitExit == nil || *result.GitExit != 0 {
		text := dropErrorText(r.errPath)
		result.Error = &text
	}
	afterDropStep("10")
	return result
}

func noteGitEnd(result *DropResult, waitErr error) {
	var exit *exec.ExitError
	if waitErr == nil {
		zero := 0
		result.GitExit = &zero
		return
	}
	if !errors.As(waitErr, &exit) {
		logDropFailure("read git's exit status", waitErr)
		return
	}
	status, ok := exit.Sys().(syscall.WaitStatus)
	switch {
	case ok && status.Signaled():
		result.GitSignal = signalName(status.Signal())
	case ok && status.Exited():
		code := status.ExitStatus()
		result.GitExit = &code
	default:
		logDropFailure("read git's exit status", waitErr)
	}
}

func signalName(sig syscall.Signal) string {
	if name, ok := signalNames[sig]; ok {
		return name
	}
	return fmt.Sprintf("signal %d", int(sig))
}

func classifyListed(listed, after []digestLine) (totals DropTotals, left []string) {
	now := make(map[string]string, len(after))
	for _, line := range after {
		now[line.ref] = line.String()
	}
	totals.Listed = len(listed)
	for _, line := range listed {
		got, held := now[line.ref]
		switch {
		case !held:
			totals.Absent++
			continue
		case got == line.String():
			totals.Unchanged++
		default:
			totals.Changed++
		}
		left = append(left, line.ref)
	}
	return totals, left
}

func dropOutcome(result DropResult, read bool) DropOutcome {
	exitedZero := result.GitExit != nil && *result.GitExit == 0
	failed := result.GitSignal != "" || result.GitExit != nil && *result.GitExit != 0
	switch {
	case !read:
		return DropUnknown
	case exitedZero && result.Totals.Unchanged == 0:
		return DropDropped
	case failed && result.Totals.Absent == 0:
		return DropRefused
	}
	return DropUnknown
}

func dropErrorText(path string) string {
	first, err := readWriteStderr(path)
	if err != nil {
		return "standard error unreadable: " + err.Error()
	}
	var lossy bool
	return repairUTF8(first, &lossy)
}
