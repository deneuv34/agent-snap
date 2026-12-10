import { execFile, spawn, type ChildProcessByStdio } from "node:child_process"
import { createInterface, type Interface } from "node:readline"
import type { Readable, Writable } from "node:stream"
import { spendRestoreConfirmation, type RestoreConfirmation } from "./confirmation.js"
import { GUARDIAN_SCRIPT } from "./guardian.js"
import { quoteName } from "./quote.js"
import {
  GROUP_POLL_MS,
  GUARDIAN_WAIT_MS,
  WINDOWS_TREE_WAIT_MS,
  groupEmptyDecision,
  windowsTreeCompletionDecision,
  type GroupState,
} from "./teardown.js"
import type {
  PingResult,
  SnapDiff,
  SnapDiffFile,
  SnapDiffHunk,
  SnapDiffPage,
  SnapDiffPatch,
  SnapDiffSide,
  SnapDiffStatus,
  SnapLike,
  SnapListResult,
  SnapOrigin,
  SnapRestoreAction,
  SnapRestoreEntry,
  SnapRestoreOptions,
  SnapRestorePathBlocker,
  SnapRestorePlan,
  SnapRestorePlanOptions,
  SnapRestoreRepoBlocker,
  SnapRestoreResult,
  SnapRestoreResultTotals,
  SnapRestoreSide,
  SnapRestoreTotals,
  SnapRetentionLatest,
  SnapRetentionNamespace,
  SnapRetentionReport,
  SnapRetentionStamp,
  SnapSnapshot,
  SnapSnapshotDetail,
} from "./types.js"

type SnapChild = ChildProcessByStdio<Writable, Readable, null>

export class SnapRpcError extends Error {
  readonly code: number
  constructor(code: number, message: string) {
    super(message)
    this.name = "SnapRpcError"
    this.code = code
  }
}

export class SnapRestorePlanUnsupportedError extends SnapRpcError {
  constructor() {
    super(-32601, "the installed agent-snap cannot plan restores; upgrade agent-snap")
    this.name = "SnapRestorePlanUnsupportedError"
  }
}

export class SnapRetentionReportUnsupportedError extends SnapRpcError {
  constructor() {
    super(-32601, "the installed agent-snap cannot report retention; upgrade agent-snap")
    this.name = "SnapRetentionReportUnsupportedError"
  }
}

export class SnapProtocolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SnapProtocolError"
  }
}

const RESTORE_UNSUPPORTED_MESSAGE = "the installed agent-snap cannot apply restores; upgrade agent-snap"
const WINDOWS_RESTORE_UNSUPPORTED = "restore is not supported on Windows yet"

export class SnapRestoreUnsupportedError extends Error {
  constructor(message = RESTORE_UNSUPPORTED_MESSAGE) {
    super(message)
    this.name = "SnapRestoreUnsupportedError"
  }
}

function restoreScope(paths: readonly string[] | undefined): string {
  return paths === undefined ? "--all" : `paths ${paths.map(quoteName).join(", ")}`
}

/**
 * A restore whose write ran and did not end as planned. `result` says where
 * each path stands. The message leaves out `result.error`, which can hold
 * file content.
 */
export class SnapRestoreIncompleteError extends Error {
  readonly result: SnapRestoreResult
  constructor(result: SnapRestoreResult) {
    const scope = restoreScope(result.paths)
    const what = result.outcome === "stopped" ? "stopped part way" : "ended with an unknown outcome"
    super(
      `restore ${what}, and files may have changed. Backup ${result.backup.id} holds the working tree from before it. ` +
        `To finish the move, run restore-plan toward snapshot ${result.snapshot.id} (${scope}) and restore that plan. ` +
        `To go back, restore backup ${result.backup.id} (${scope}); that restore records its own backup first.`,
    )
    this.name = "SnapRestoreIncompleteError"
    this.result = result
  }
}

/** A restore request was sent and no valid response says what it did. */
export class SnapRestoreOutcomeUnknownError extends Error {
  readonly cwd: string
  readonly backup: string
  constructor(restore: RestoreConfirmation, reason: string) {
    super(
      `restore outcome unknown: ${reason}. A write may still be running in ${JSON.stringify(restore.cwd)}. ` +
        `Backup ${restore.backup} holds the working tree from before the restore. ` +
        `Once a restore no longer refuses with -32005, run restore-plan toward snapshot ${restore.snapshot} (${restoreScope(restore.paths)}) to see what is left.`,
    )
    this.name = "SnapRestoreOutcomeUnknownError"
    this.cwd = restore.cwd
    this.backup = restore.backup
  }
}

export interface SnapClientOptions {
  bin?: string
  serveArgs?: string[]
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  log?: (message: string) => void
}

interface Pending {
  child: SnapChild
  method: string
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

interface RestoreRun {
  readonly cwd: string
  sent: boolean
  readonly settled: Promise<void>
  stop(error: Error): void
}

interface RestoreSession {
  readonly child: SnapChild
  readonly control: Writable
  readonly rl: Interface
  readonly reportRl: Interface
  readonly run: RestoreRun
  readonly confirmation: RestoreConfirmation
  readonly signal: AbortSignal | undefined
  readonly timeoutMs: number
  readonly remainingMs: number
  readonly isClosed: () => boolean
  readonly markSettled: () => void
  readonly resolve: (value: SnapRestoreResult) => void
  readonly reject: (error: Error) => void
}

interface InternalRequestOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

interface RequestBudget {
  readonly deadline: number
  readonly totalMs: number
}

export interface RestoreSupported {
  readonly supported: true
}

export interface RestoreUnsupported {
  readonly supported: false
  readonly reason: string
}

export type RestoreSupportCheck = RestoreSupported | RestoreUnsupported

type AssertNever<T extends never> = T
type _RestoreExcludedFromSnapLike = AssertNever<Extract<keyof SnapLike, "restore">>

const PING_ID = 1
const RESTORE_ID = 2
export const MAX_TIMEOUT_MS = 2_147_483_647

const requestDeadlines = new WeakMap<AbortSignal, RequestBudget>()

export function setRequestDeadline(signal: AbortSignal, deadline: number, totalMs: number): void {
  requestDeadlines.set(signal, { deadline, totalMs })
}

let readClientTimeoutMs: (client: SnapClient) => number
let runRestoreSupportCheck: (
  client: SnapClient,
  cwd: string,
  signal: AbortSignal | undefined,
  timeoutMs: number,
) => Promise<RestoreSupportCheck>

export function clientTimeoutMs(client: SnapClient): number {
  return readClientTimeoutMs(client)
}

export function checkRestoreSupport(
  client: SnapClient,
  cwd: string,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<RestoreSupportCheck> {
  return runRestoreSupportCheck(client, cwd, signal, timeoutMs)
}
function restoreStillRunningMessage(cwd: string): string {
  return (
    `a restore in ${JSON.stringify(cwd)} is still running, and close() did not stop its write. ` +
    "To stop it, work in that worktree from another terminal. " +
    'cat "$(git rev-parse --git-path agent-snap-restore.lock)" prints the lock line. Act only on a "write <pgid>" or "check <pgid>" line. ' +
    "pgrep -l -g <pgid> lists that group, and it must show git. " +
    "kill -TERM -<pgid> then stops it and leaves the working tree part way. Never delete the lock file."
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function errnoCode(err: unknown): string | undefined {
  return (err as { code?: unknown } | null)?.code as string | undefined
}

function isEsrch(err: unknown): boolean {
  return errnoCode(err) === "ESRCH"
}

/**
 * Observes whether the POSIX process group identified by `pid` still has any
 * member. Returns "live"/"empty" and throws on observation failures other
 * than ESRCH (e.g. EPERM), so callers fail closed rather than guessing.
 * Observation only — this never signals.
 */
function observeGroup(pid: number): GroupState {
  try {
    process.kill(-pid, 0)
    return "live"
  } catch (err) {
    if (isEsrch(err)) return "empty"
    throw err
  }
}

function groupSignalError(pid: number, err: unknown): Error {
  return new Error(`failed to inspect agent-snap process group ${pid}: ${err instanceof Error ? err.message : String(err)}`)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string")
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string"
}

// A 0.1.0 binary answers origin params with exactly this rejection, before it
// resolves the repository, so a create can be retried without them.
function rejectsOrigin(error: unknown): boolean {
  return (
    error instanceof SnapRpcError &&
    error.code === -32602 &&
    (error.message === "unknown param: source" || error.message === "unknown param: host")
  )
}

const SNAPSHOT_ID = /^[0-9]{8}T[0-9]{6}\.[0-9]{9}Z-[0-9a-f]{12}$/

function isSnapshotId(value: unknown): value is string {
  return typeof value === "string" && SNAPSHOT_ID.test(value)
}

function validateSnapshot(result: unknown, method: "snapshot.create" | "snapshot.list"): SnapSnapshot {
  if (!isRecord(result)) throw new SnapProtocolError(`${method} result must be an object`)
  const { id, commit, reason, created_at, source, host, changed_files, reused } = result
  if (typeof id !== "string" || typeof commit !== "string" || typeof reason !== "string" || typeof created_at !== "string") {
    throw new SnapProtocolError(`${method} result is missing string fields`)
  }
  if (!isSnapshotId(id)) throw new SnapProtocolError(`${method} result has a malformed id`)
  if (!isOptionalString(source) || !isOptionalString(host)) {
    throw new SnapProtocolError(`${method} result has a malformed origin`)
  }
  if (changed_files !== undefined && !isStringArray(changed_files)) {
    throw new SnapProtocolError(`${method} result has malformed changed_files`)
  }
  if (reused !== undefined && typeof reused !== "boolean") {
    throw new SnapProtocolError(`${method} result has malformed reused flag`)
  }
  return {
    id,
    commit,
    reason,
    created_at,
    source,
    host,
    changed_files: changed_files as string[] | undefined,
    reused: reused as boolean | undefined,
  }
}

function validateDetail(result: unknown): SnapSnapshotDetail {
  if (!isRecord(result)) throw new SnapProtocolError("snapshot.get result must be an object")
  const { id, commit, reason, created_at, source, host, tree, parent, parent_id, changed_files, changed_files_truncated } = result
  if (
    typeof id !== "string" ||
    typeof commit !== "string" ||
    typeof reason !== "string" ||
    typeof created_at !== "string" ||
    typeof tree !== "string"
  ) {
    throw new SnapProtocolError("snapshot.get result is missing string fields")
  }
  if (!isSnapshotId(id)) throw new SnapProtocolError("snapshot.get result has a malformed id")
  if (!isOptionalString(source) || !isOptionalString(host)) {
    throw new SnapProtocolError("snapshot.get result has a malformed origin")
  }
  if ((parent !== undefined && typeof parent !== "string") || (parent_id !== undefined && typeof parent_id !== "string")) {
    throw new SnapProtocolError("snapshot.get result has a malformed parent")
  }
  if (parent_id !== undefined && !isSnapshotId(parent_id)) throw new SnapProtocolError("snapshot.get result has a malformed parent_id")
  if (!isStringArray(changed_files)) {
    throw new SnapProtocolError("snapshot.get result has malformed changed_files")
  }
  if (changed_files_truncated !== undefined && typeof changed_files_truncated !== "boolean") {
    throw new SnapProtocolError("snapshot.get result has malformed changed_files_truncated flag")
  }
  return {
    id,
    commit,
    reason,
    created_at,
    source,
    host,
    tree,
    parent: parent as string | undefined,
    parent_id: parent_id as string | undefined,
    changed_files,
    changed_files_truncated: changed_files_truncated as boolean | undefined,
  }
}

const MAX_DIFF_FILES = 200
const MAX_PATCH_BYTES_REPORTED = 1_048_576
const DIFF_STATUSES: readonly string[] = ["added", "deleted", "modified", "renamed", "type_changed"]
const DIFF_PATCHES: readonly string[] = ["full", "truncated", "deferred", "binary"]

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function validateDiffSide(side: unknown, name: string): SnapDiffSide {
  if (!isRecord(side) || typeof side.id !== "string" || typeof side.commit !== "string") {
    throw new SnapProtocolError(`snapshot.diff result has a malformed ${name}`)
  }
  if (!isSnapshotId(side.id)) throw new SnapProtocolError(`snapshot.diff result has a malformed ${name}.id`)
  return { id: side.id, commit: side.commit }
}

function hasDiffBodyLines(text: string): boolean {
  let start = 0
  while (start < text.length) {
    const end = text.indexOf("\n", start)
    if (end === -1 || end === start || !" +-\\".includes(text[start] as string)) return false
    start = end + 1
  }
  return true
}

function validateDiffHunk(hunk: unknown): SnapDiffHunk {
  if (!isRecord(hunk)) throw new SnapProtocolError("snapshot.diff result has a malformed hunk")
  const { old_start, old_lines, new_start, new_lines, section, text } = hunk
  if (!isCount(old_start) || !isCount(old_lines) || !isCount(new_start) || !isCount(new_lines)) {
    throw new SnapProtocolError("snapshot.diff result has a malformed hunk range")
  }
  if (!isOptionalString(section)) throw new SnapProtocolError("snapshot.diff result has a malformed hunk section")
  if (typeof text !== "string" || !hasDiffBodyLines(text)) {
    throw new SnapProtocolError("snapshot.diff result has malformed hunk text")
  }
  return { old_start, old_lines, new_start, new_lines, section, text }
}

function validateDiffFile(file: unknown): SnapDiffFile {
  if (!isRecord(file)) throw new SnapProtocolError("snapshot.diff result has a malformed file entry")
  const { status, path, old_path, similarity, old_mode, new_mode, old_oid, new_oid, additions, deletions, patch, patch_bytes, hunks, lossy } = file
  if (typeof status !== "string" || !DIFF_STATUSES.includes(status)) {
    throw new SnapProtocolError("snapshot.diff result has a malformed file status")
  }
  if (typeof patch !== "string" || !DIFF_PATCHES.includes(patch)) {
    throw new SnapProtocolError("snapshot.diff result has a malformed patch kind")
  }
  if (typeof path !== "string" || !isOptionalString(old_path)) {
    throw new SnapProtocolError("snapshot.diff result has a malformed file path")
  }
  if (!isOptionalString(old_mode) || !isOptionalString(new_mode) || !isOptionalString(old_oid) || !isOptionalString(new_oid)) {
    throw new SnapProtocolError("snapshot.diff result has a malformed mode or object ID")
  }
  if (!isCount(additions) || !isCount(deletions)) {
    throw new SnapProtocolError("snapshot.diff result has malformed line counts")
  }
  if (similarity !== undefined && (!isCount(similarity) || similarity < 50 || similarity > 100)) {
    throw new SnapProtocolError("snapshot.diff result has a malformed similarity")
  }
  if (patch_bytes !== undefined && !isCount(patch_bytes)) {
    throw new SnapProtocolError("snapshot.diff result has a malformed patch_bytes")
  }
  if (lossy !== undefined && lossy !== true) {
    throw new SnapProtocolError("snapshot.diff result has a malformed lossy flag")
  }
  if (!Array.isArray(hunks)) throw new SnapProtocolError("snapshot.diff result has malformed hunks")

  const renamed = status === "renamed"
  if ((old_path !== undefined) !== renamed || (similarity !== undefined) !== renamed) {
    throw new SnapProtocolError("snapshot.diff old_path and similarity must be present exactly for renamed files")
  }
  const added = status === "added"
  if ((old_mode === undefined) !== added || (old_oid === undefined) !== added) {
    throw new SnapProtocolError("snapshot.diff old_mode and old_oid must be absent exactly for added files")
  }
  const deleted = status === "deleted"
  if ((new_mode === undefined) !== deleted || (new_oid === undefined) !== deleted) {
    throw new SnapProtocolError("snapshot.diff new_mode and new_oid must be absent exactly for deleted files")
  }
  if (patch === "binary" && (additions !== 0 || deletions !== 0 || hunks.length !== 0)) {
    throw new SnapProtocolError("snapshot.diff binary file must have zero line counts and no hunks")
  }
  if (patch === "deferred" && hunks.length !== 0) {
    throw new SnapProtocolError("snapshot.diff deferred file must have no hunks")
  }
  if (patch_bytes !== undefined && patch !== "truncated") {
    throw new SnapProtocolError("snapshot.diff patch_bytes is allowed only on truncated files")
  }
  if (patch_bytes !== undefined && patch_bytes > MAX_PATCH_BYTES_REPORTED) {
    throw new SnapProtocolError("snapshot.diff patch_bytes exceeds the reportable limit")
  }
  return {
    status: status as SnapDiffStatus,
    path,
    old_path,
    similarity,
    old_mode,
    new_mode,
    old_oid,
    new_oid,
    additions,
    deletions,
    patch: patch as SnapDiffPatch,
    patch_bytes,
    hunks: hunks.map((hunk) => validateDiffHunk(hunk)),
    lossy,
  }
}

function validateDiff(result: unknown): SnapDiff {
  if (!isRecord(result)) throw new SnapProtocolError("snapshot.diff result must be an object")
  const { from, to, offset, next_offset, totals, files } = result
  const fromSide = validateDiffSide(from, "from")
  const toSide = validateDiffSide(to, "to")
  if (!isCount(offset) || (next_offset !== undefined && !isCount(next_offset))) {
    throw new SnapProtocolError("snapshot.diff result has a malformed offset")
  }
  if (!isRecord(totals) || !isCount(totals.files) || !isCount(totals.additions) || !isCount(totals.deletions)) {
    throw new SnapProtocolError("snapshot.diff result has malformed totals")
  }
  if (!Array.isArray(files) || files.length > MAX_DIFF_FILES) {
    throw new SnapProtocolError("snapshot.diff result has malformed files")
  }
  if (files.length > 0 && offset + files.length > totals.files) {
    throw new SnapProtocolError("snapshot.diff page extends past totals.files")
  }
  if (next_offset !== undefined && (next_offset <= offset || next_offset > offset + files.length)) {
    throw new SnapProtocolError("snapshot.diff next_offset is outside the page")
  }
  return {
    from: fromSide,
    to: toSide,
    offset,
    next_offset,
    totals: { files: totals.files, additions: totals.additions, deletions: totals.deletions },
    files: files.map((file) => validateDiffFile(file)),
  }
}

const MAX_RESTORE_ENTRIES = 200
const MAX_RESTORE_PATHS = 100
const MAX_RESTORE_PATH_BYTES = 4096
const RESTORE_ACTIONS: readonly string[] = ["create", "modify", "type_change", "delete"]
const RESTORE_REPO_BLOCKERS: readonly string[] = ["operation_in_progress", "unmerged_index", "sparse_checkout"]
const RESTORE_PATH_BLOCKERS: readonly string[] = [
  "unaddressable_path",
  "unsafe_path",
  "submodule",
  "parent_conflict",
  "index_flag",
  "name_collision",
  "untracked_in_the_way",
]
const ACTION_TOTALS = ["create", "modify", "type_change", "delete"] as const
const FLAG_TOTALS = ["staged", "unstaged", "untracked", "blocked"] as const
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const FILE_MODE = /^[0-7]{6}$/
const utf8 = new TextEncoder()

function restorePlanError(message: string): SnapProtocolError {
  return new SnapProtocolError(`snapshot.restore_plan result ${message}`)
}

function isObjectId(value: unknown, length?: number): value is string {
  return typeof value === "string" && OBJECT_ID.test(value) && (length === undefined || value.length === length)
}

function compareBytes(a: string, b: string): number {
  const left = utf8.encode(a)
  const right = utf8.encode(b)
  const shared = Math.min(left.length, right.length)
  for (let i = 0; i < shared; i++) {
    if (left[i] !== right[i]) return (left[i] as number) - (right[i] as number)
  }
  return left.length - right.length
}

function isRepositoryPath(path: string): boolean {
  if (path.length === 0 || path.includes("\0") || utf8.encode(path).length > MAX_RESTORE_PATH_BYTES) return false
  return path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..")
}

function validateRestoreScope(paths: unknown): string[] | undefined {
  if (paths === undefined) return undefined
  if (!isStringArray(paths) || paths.length < 1 || paths.length > MAX_RESTORE_PATHS) {
    throw restorePlanError("has malformed paths")
  }
  if (!paths.every(isRepositoryPath)) throw restorePlanError("has a path that is not a repository path")
  const overlaps = paths.some((path, i) =>
    paths.some((other, j) => i !== j && (path === other || other.startsWith(`${path}/`))),
  )
  if (overlaps) throw restorePlanError("has overlapping paths")
  return paths
}

function validateRestoreSide(side: unknown, oidLength: number): SnapRestoreSide {
  if (!isRecord(side) || typeof side.mode !== "string" || !FILE_MODE.test(side.mode) || !isObjectId(side.oid, oidLength)) {
    throw restorePlanError("has a malformed mode or object ID")
  }
  return { mode: side.mode, oid: side.oid }
}

function isOptionalTrue(value: unknown): value is true | undefined {
  return value === undefined || value === true
}

function validateRestoreEntry(entry: unknown, oidLength: number): SnapRestoreEntry {
  if (!isRecord(entry)) throw restorePlanError("has a malformed entry")
  const { path, action, current, target, staged, unstaged, untracked, blocker } = entry
  if (typeof path !== "string" || path.length === 0) throw restorePlanError("has a malformed entry path")
  if (typeof action !== "string" || !RESTORE_ACTIONS.includes(action)) throw restorePlanError("has a malformed entry action")
  if ((action === "create") !== (current === undefined)) {
    throw restorePlanError("entry current must be absent exactly for create")
  }
  if ((action === "delete") !== (target === undefined)) {
    throw restorePlanError("entry target must be absent exactly for delete")
  }
  if (!isOptionalTrue(staged) || !isOptionalTrue(unstaged) || !isOptionalTrue(untracked)) {
    throw restorePlanError("has a malformed entry flag")
  }
  if (unstaged !== undefined && untracked !== undefined) {
    throw restorePlanError("entry cannot be both unstaged and untracked")
  }
  if (blocker !== undefined && (typeof blocker !== "string" || !RESTORE_PATH_BLOCKERS.includes(blocker))) {
    throw restorePlanError("has a malformed entry blocker")
  }
  if (blocker === "unaddressable_path" && !path.includes("\uFFFD")) {
    throw restorePlanError("unaddressable_path entry must carry a repaired path")
  }
  return {
    path,
    action: action as SnapRestoreAction,
    current: current === undefined ? undefined : validateRestoreSide(current, oidLength),
    target: target === undefined ? undefined : validateRestoreSide(target, oidLength),
    staged,
    unstaged,
    untracked,
    blocker: blocker as SnapRestorePathBlocker | undefined,
  }
}

function validateRestoreTotals(totals: unknown): SnapRestoreTotals {
  if (!isRecord(totals) || !["entries", ...ACTION_TOTALS, ...FLAG_TOTALS].every((key) => isCount(totals[key]))) {
    throw restorePlanError("has malformed totals")
  }
  const counts = totals as unknown as SnapRestoreTotals
  if (ACTION_TOTALS.reduce((sum, key) => sum + counts[key], 0) !== counts.entries) {
    throw restorePlanError("totals.entries must equal the sum of the actions")
  }
  if (FLAG_TOTALS.some((key) => counts[key] > counts.entries)) throw restorePlanError("has a flag total above totals.entries")
  return {
    entries: counts.entries,
    create: counts.create,
    modify: counts.modify,
    type_change: counts.type_change,
    delete: counts.delete,
    staged: counts.staged,
    unstaged: counts.unstaged,
    untracked: counts.untracked,
    blocked: counts.blocked,
  }
}

function validateRestoreBlockers(blockers: unknown): SnapRestoreRepoBlocker[] {
  if (!Array.isArray(blockers)) throw restorePlanError("has malformed blockers")
  let previous = -1
  for (const blocker of blockers) {
    const rank = typeof blocker === "string" ? RESTORE_REPO_BLOCKERS.indexOf(blocker) : -1
    if (rank === -1) throw restorePlanError("has a malformed repository blocker")
    if (rank <= previous) throw restorePlanError("repository blockers must be unique and in FR-15 order")
    previous = rank
  }
  return blockers as SnapRestoreRepoBlocker[]
}

// Entries are in byte order before the server repairs invalid UTF-8, so a
// repaired path can sit anywhere. Only the addressable paths are comparable.
function requireIncreasingPaths(entries: SnapRestoreEntry[]): void {
  let previous: string | undefined
  for (const entry of entries) {
    if (entry.blocker === "unaddressable_path") continue
    if (previous !== undefined && compareBytes(previous, entry.path) >= 0) {
      throw restorePlanError("entry paths must be strictly increasing in byte order")
    }
    previous = entry.path
  }
}

function followsPagingRule(nextOffset: unknown, end: number, total: number): boolean {
  return end < total ? nextOffset === end : nextOffset === undefined
}

function validateRestorePlan(result: unknown): SnapRestorePlan {
  if (!isRecord(result)) throw restorePlanError("must be an object")
  const { snapshot, paths, current_tree, result_tree, applicable, blockers, unmatched, offset, next_offset, totals, entries } = result
  if (!isObjectId(current_tree)) throw restorePlanError("has a malformed current_tree")
  const oidLength = current_tree.length
  if (
    !isRecord(snapshot) ||
    typeof snapshot.id !== "string" ||
    typeof snapshot.commit !== "string" ||
    !isObjectId(snapshot.tree, oidLength)
  ) {
    throw restorePlanError("has a malformed snapshot")
  }
  if (!isSnapshotId(snapshot.id)) throw restorePlanError("has a malformed snapshot.id")
  if (result_tree !== undefined && !isObjectId(result_tree, oidLength)) throw restorePlanError("has a malformed result_tree")
  const scope = validateRestoreScope(paths)
  if (typeof applicable !== "boolean") throw restorePlanError("has a malformed applicable flag")
  const repoBlockers = validateRestoreBlockers(blockers)
  if (!isStringArray(unmatched) || !unmatched.every((path) => scope?.includes(path))) {
    throw restorePlanError("has malformed unmatched paths")
  }
  if (!isCount(offset) || (next_offset !== undefined && !isCount(next_offset))) {
    throw restorePlanError("has a malformed offset")
  }
  const checkedTotals = validateRestoreTotals(totals)
  if (!Array.isArray(entries) || entries.length > MAX_RESTORE_ENTRIES) throw restorePlanError("has malformed entries")
  const checkedEntries = entries.map((entry) => validateRestoreEntry(entry, oidLength))
  requireIncreasingPaths(checkedEntries)
  if (entries.length > 0 && offset + entries.length > checkedTotals.entries) {
    throw restorePlanError("page extends past totals.entries")
  }
  if (!followsPagingRule(next_offset, offset + entries.length, checkedTotals.entries)) {
    throw restorePlanError("next_offset must be offset plus the page length exactly when entries remain")
  }
  const expectApplicable = repoBlockers.length === 0 && unmatched.length === 0 && checkedTotals.blocked === 0
  if (applicable !== expectApplicable) throw restorePlanError("applicable disagrees with its blockers, unmatched paths, and totals")
  if (applicable && result_tree === undefined) throw restorePlanError("applicable plan must carry a result_tree")
  return {
    snapshot: { id: snapshot.id, commit: snapshot.commit, tree: snapshot.tree },
    paths: scope,
    current_tree,
    result_tree,
    applicable,
    blockers: repoBlockers,
    unmatched,
    offset,
    next_offset,
    totals: checkedTotals,
    entries: checkedEntries,
  }
}

const RESTORE_OUTCOMES: readonly string[] = ["applied", "already_applied", "stopped", "unknown"]
const RESTORE_LISTS = ["at_target", "at_current", "at_neither", "unplanned"] as const
const MAX_RESTORE_LIST = 100

type RestoreRef = SnapRestoreResult["snapshot"]
type RestoreLists = Pick<SnapRestoreResult, (typeof RESTORE_LISTS)[number]>

function restoreResultError(message: string): SnapProtocolError {
  return new SnapProtocolError(`snapshot.restore result ${message}`)
}

function validateRestoreRef(ref: unknown, name: "snapshot" | "backup", oidLength: number): RestoreRef {
  if (!isRecord(ref) || !isObjectId(ref.commit, oidLength) || !isObjectId(ref.tree, oidLength)) {
    throw restoreResultError(`has a malformed ${name}`)
  }
  if (!isSnapshotId(ref.id)) throw restoreResultError(`has a malformed ${name}.id`)
  return { id: ref.id, commit: ref.commit, tree: ref.tree }
}

function validateRestoreResultTotals(totals: unknown): SnapRestoreResultTotals {
  if (!isRecord(totals) || !["planned", ...RESTORE_LISTS].every((key) => isCount(totals[key]))) {
    throw restoreResultError("has malformed totals")
  }
  const counts = totals as unknown as SnapRestoreResultTotals
  return {
    planned: counts.planned,
    at_target: counts.at_target,
    at_current: counts.at_current,
    at_neither: counts.at_neither,
    unplanned: counts.unplanned,
  }
}

// The server repairs invalid UTF-8 after it sorts, so a repaired path in
// `unplanned` can sit anywhere and can equal another path.
function validateRestoreLists(result: Record<string, unknown>, totals: SnapRestoreResultTotals): RestoreLists {
  const seen = new Set<string>()
  const lists = {} as RestoreLists
  for (const name of RESTORE_LISTS) {
    const list = result[name]
    if (!isStringArray(list) || list.length !== Math.min(totals[name], MAX_RESTORE_LIST)) {
      throw restoreResultError(`has a malformed ${name} list`)
    }
    let previous: string | undefined
    for (const path of list) {
      if (path.length === 0) throw restoreResultError(`has an empty path in ${name}`)
      if (name === "unplanned" && path.includes("\uFFFD")) continue
      if (previous !== undefined && compareBytes(previous, path) >= 0) {
        throw restoreResultError(`${name} paths must be strictly increasing in byte order`)
      }
      if (seen.has(path)) throw restoreResultError("has a path in two lists")
      seen.add(path)
      previous = path
    }
    lists[name] = list
  }
  return lists
}

function validateRestoreResult(result: unknown): SnapRestoreResult {
  if (!isRecord(result)) throw restoreResultError("must be an object")
  const { outcome, snapshot, backup, paths, current_tree, result_tree, after_tree, error } = result
  if (typeof outcome !== "string" || !RESTORE_OUTCOMES.includes(outcome)) throw restoreResultError("has a malformed outcome")
  if (!isObjectId(current_tree)) throw restoreResultError("has a malformed current_tree")
  const oidLength = current_tree.length
  if (!isObjectId(result_tree, oidLength)) throw restoreResultError("has a malformed result_tree")
  if (after_tree !== undefined && !isObjectId(after_tree, oidLength)) throw restoreResultError("has a malformed after_tree")
  const checkedSnapshot = validateRestoreRef(snapshot, "snapshot", oidLength)
  const checkedBackup = validateRestoreRef(backup, "backup", oidLength)
  if (paths !== undefined && (!isStringArray(paths) || paths.length < 1 || paths.length > MAX_RESTORE_PATHS)) {
    throw restoreResultError("has malformed paths")
  }
  if (error !== undefined && typeof error !== "string") throw restoreResultError("has a malformed error")
  const totals = validateRestoreResultTotals(result.totals)
  const lists = validateRestoreLists(result, totals)

  if (checkedBackup.tree !== current_tree) throw restoreResultError("backup.tree must equal current_tree")
  if (paths === undefined && result_tree !== checkedSnapshot.tree) {
    throw restoreResultError("result_tree must equal snapshot.tree for the whole tree")
  }
  const finished = outcome === "applied" || outcome === "already_applied"
  if (after_tree === undefined && outcome !== "unknown") throw restoreResultError("after_tree may be absent only for unknown")
  if (finished && after_tree !== result_tree) throw restoreResultError(`after_tree must equal result_tree for ${outcome}`)
  if (outcome === "stopped" && after_tree === result_tree) throw restoreResultError("after_tree must differ from result_tree for stopped")
  if (finished && error !== undefined) throw restoreResultError(`error must be absent for ${outcome}`)
  if (outcome === "stopped" && error === undefined) throw restoreResultError("error must be present for stopped")
  if (outcome === "unknown" && after_tree === result_tree && error === undefined) {
    throw restoreResultError("unknown with after_tree equal to result_tree must carry an error")
  }
  if (
    outcome === "applied" &&
    (totals.at_target !== totals.planned || totals.at_current !== 0 || totals.at_neither !== 0 || totals.unplanned !== 0)
  ) {
    throw restoreResultError("applied must hold every planned path at its target and no other path")
  }
  if (
    outcome === "already_applied" &&
    (totals.planned !== 0 || totals.at_target !== 0 || totals.at_current !== 0 || totals.at_neither !== 0 || totals.unplanned !== 0)
  ) {
    throw restoreResultError("already_applied must hold only zero totals")
  }
  const hasZeroPostTotals = totals.at_target === 0 && totals.at_current === 0 && totals.at_neither === 0 && totals.unplanned === 0
  if (after_tree === undefined ? !hasZeroPostTotals : totals.at_target + totals.at_current + totals.at_neither !== totals.planned) {
    throw restoreResultError("totals disagree with after_tree")
  }
  const validated: SnapRestoreResult = {
    outcome: outcome as SnapRestoreResult["outcome"],
    snapshot: checkedSnapshot,
    backup: checkedBackup,
    ...(paths === undefined ? {} : { paths }),
    current_tree,
    result_tree,
    ...(after_tree === undefined ? {} : { after_tree }),
    ...(error === undefined ? {} : { error }),
    totals,
    ...lists,
  }
  return validated
}

const MAX_RETENTION_NAMESPACES = 100
const RETENTION_LATEST_STATES: readonly string[] = ["commit", "not_commit", "missing_object", "symbolic", "broken", "missing"]
const NAMESPACE_NAME = /^[0-9a-f]{16}$/
const REFS_DIGEST = /^[0-9a-f]{64}$/

function retentionReportError(message: string): SnapProtocolError {
  return new SnapProtocolError(`snapshot.retention_report result ${message}`)
}

function validateRetentionStamp(stamp: unknown, name: "oldest" | "newest"): SnapRetentionStamp {
  if (!isRecord(stamp) || typeof stamp.created_at !== "string") throw retentionReportError(`has a malformed ${name}`)
  if (!isSnapshotId(stamp.id)) throw retentionReportError(`has a malformed ${name}.id`)
  return { id: stamp.id, created_at: stamp.created_at }
}

function validateRetentionNamespace(entry: unknown): SnapRetentionNamespace {
  if (!isRecord(entry)) throw retentionReportError("has a malformed namespace entry")
  const { namespace, current, worktree, refs, snapshots, broken, oldest, newest, latest, digest } = entry
  if (typeof namespace !== "string" || !NAMESPACE_NAME.test(namespace)) throw retentionReportError("has a malformed namespace")
  if (typeof current !== "boolean") throw retentionReportError("has a malformed current flag")
  if (worktree !== undefined && typeof worktree !== "string") throw retentionReportError("has a malformed worktree")
  if (!isCount(refs) || !isCount(snapshots) || !isCount(broken)) throw retentionReportError("has malformed ref counts")
  if (refs < 1) throw retentionReportError("has a namespace with no refs")
  if (snapshots + broken > refs) throw retentionReportError("has snapshots plus broken above refs")
  if (typeof latest !== "string" || !RETENTION_LATEST_STATES.includes(latest)) throw retentionReportError("has a malformed latest")
  if (latest === "broken" && broken < 1) throw retentionReportError("has a broken latest with no broken ref")
  if (typeof digest !== "string" || !REFS_DIGEST.test(digest)) throw retentionReportError("has a malformed digest")
  if ((oldest !== undefined) !== snapshots > 0 || (newest !== undefined) !== snapshots > 0) {
    throw retentionReportError("must carry oldest and newest exactly when snapshots is above 0")
  }
  const first = oldest === undefined ? undefined : validateRetentionStamp(oldest, "oldest")
  const last = newest === undefined ? undefined : validateRetentionStamp(newest, "newest")
  if (first !== undefined && last !== undefined && first.id > last.id) throw retentionReportError("has oldest after newest")
  return { namespace, current, worktree, refs, snapshots, broken, oldest: first, newest: last, latest: latest as SnapRetentionLatest, digest }
}

function validateRetentionReport(result: unknown): SnapRetentionReport {
  if (!isRecord(result)) throw retentionReportError("must be an object")
  const { offset, next_offset, totals, namespaces } = result
  if (!isCount(offset) || (next_offset !== undefined && !isCount(next_offset))) throw retentionReportError("has a malformed offset")
  if (!isRecord(totals) || !isCount(totals.namespaces) || !isCount(totals.refs) || !isCount(totals.other)) {
    throw retentionReportError("has malformed totals")
  }
  if (!Array.isArray(namespaces) || namespaces.length > MAX_RETENTION_NAMESPACES) throw retentionReportError("has malformed namespaces")
  const checked = namespaces.map((entry) => validateRetentionNamespace(entry))
  if (checked.some((entry, i) => i > 0 && (checked[i - 1] as SnapRetentionNamespace).namespace >= entry.namespace)) {
    throw retentionReportError("namespaces must be strictly increasing")
  }
  if (checked.filter((entry) => entry.current).length > 1) throw retentionReportError("has two current namespaces")
  const end = offset + checked.length
  if (checked.length > 0 && end > totals.namespaces) throw retentionReportError("page extends past totals.namespaces")
  if (!followsPagingRule(next_offset, end, totals.namespaces)) {
    throw retentionReportError("next_offset must be offset plus the page length exactly when namespaces remain")
  }
  if (checked.reduce((sum, entry) => sum + entry.refs, 0) > totals.refs) throw retentionReportError("has a page whose refs exceed totals.refs")
  return {
    offset,
    next_offset,
    totals: { namespaces: totals.namespaces, refs: totals.refs, other: totals.other },
    namespaces: checked,
  }
}

function validateResult(method: string, result: unknown): unknown {
  switch (method) {
    case "ping": {
      if (!isRecord(result) || typeof result.status !== "string" || typeof result.version !== "string") {
        throw new SnapProtocolError("ping result must be {status, version}")
      }
      return { status: result.status, version: result.version } as PingResult
    }
    case "snapshot.create":
      return validateSnapshot(result, method)
    case "snapshot.list": {
      if (!isRecord(result) || !Array.isArray(result.snapshots)) {
        throw new SnapProtocolError("snapshot.list result must be {snapshots: [...]}")
      }
      const snapshots = result.snapshots.map((entry) => validateSnapshot(entry, method))
      return { snapshots } as SnapListResult
    }
    case "snapshot.get":
      return validateDetail(result)
    case "snapshot.diff":
      return validateDiff(result)
    case "snapshot.restore_plan":
      return validateRestorePlan(result)
    case "snapshot.retention_report":
      return validateRetentionReport(result)
    default:
      throw new SnapProtocolError(`response for "${method}" has a result this client cannot validate`)
  }
}

function validateError(error: unknown): Error {
  if (!isRecord(error) || typeof error.code !== "number" || typeof error.message !== "string") {
    return new SnapProtocolError("response has a malformed error object")
  }
  return new SnapRpcError(error.code, error.message)
}

export function abortError(): Error {
  return new DOMException("The operation was aborted", "AbortError")
}

const RESTORE_ENTRY = /^-*restore/

function assertNoRestoreEntry(args: readonly string[]): void {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (RESTORE_ENTRY.test(arg)) {
      throw new TypeError(`serveArgs must not select the restore entry: ${JSON.stringify(arg)}`)
    }
  }
}

function frozenServeArgs(args: unknown): readonly string[] {
  if (!Array.isArray(args)) throw new TypeError("serveArgs must be an array of strings")
  const length: number = args.length
  const copy: string[] = []
  for (let i = 0; i < length; i++) {
    const arg: unknown = args[i]
    if (typeof arg !== "string") throw new TypeError("serveArgs must hold only strings")
    copy.push(arg)
  }
  assertNoRestoreEntry(copy)
  return Object.freeze(copy)
}

export class SnapClient {
  readonly #bin: string
  readonly #serveArgs: readonly string[]
  readonly #env: NodeJS.ProcessEnv | undefined
  readonly #timeoutMs: number
  readonly #log: (message: string) => void
  #child: SnapChild | null = null
  #rl: Interface | null = null
  #reportRl: Interface | null = null
  #pending = new Map<number, Pending>()
  #nextId = 1
  // Every teardown starts immediately and runs concurrently; this array is
  // the aggregate barrier close() drains. A teardown never rejects here —
  // failures are latched per child in #failedChildren.
  #teardowns: Array<Promise<void>> = []
  // Latch: a child stays failed until a retry actually verifies emptiness.
  // Never consumed into a false success.
  #failedChildren = new Map<SnapChild, Error>()
  #killPromises = new WeakMap<SnapChild, Promise<void>>()
  #tearingDown = new WeakSet<SnapChild>()
  #closing = false
  #originDropLogged = false
  #restores = new Set<RestoreRun>()

  static {
    readClientTimeoutMs = (client) => client.#timeoutMs
    runRestoreSupportCheck = (client, cwd, signal, timeoutMs) => client.#checkRestoreSupport(cwd, signal, timeoutMs)
  }

  constructor(options: SnapClientOptions = {}) {
    this.#bin = options.bin ?? SnapClient.defaultBin()
    this.#serveArgs = frozenServeArgs(options.serveArgs ?? ["serve"])
    this.#env = options.env
    this.#timeoutMs = options.timeoutMs ?? 30_000
    this.#log = options.log ?? (() => {})
  }

  static defaultBin(env: NodeJS.ProcessEnv = process.env): string {
    const explicit = env.AGENT_SNAP_BIN?.trim()
    return explicit && explicit.length > 0 ? explicit : "agent-snap"
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env, options: SnapClientOptions = {}): SnapClient {
    return new SnapClient({ ...options, bin: options.bin ?? SnapClient.defaultBin(env) })
  }

  get bin(): string {
    return this.#bin
  }

  get pid(): number | undefined {
    return this.#child?.pid
  }

  async ping(signal?: AbortSignal): Promise<PingResult> {
    return this.#request<PingResult>("ping", undefined, { signal })
  }

  async create(cwd: string, reason?: string, signal?: AbortSignal, origin?: SnapOrigin): Promise<SnapSnapshot> {
    const params: Record<string, unknown> = { cwd }
    if (reason && reason.trim().length > 0) params.reason = reason
    if (origin?.source === undefined && origin?.host === undefined) {
      return this.#request<SnapSnapshot>("snapshot.create", params, { signal })
    }
    const withOrigin = { ...params }
    if (origin.source !== undefined) withOrigin.source = origin.source
    if (origin.host !== undefined) withOrigin.host = origin.host
    try {
      return await this.#request<SnapSnapshot>("snapshot.create", withOrigin, { signal })
    } catch (error) {
      if (!rejectsOrigin(error)) throw error
    }
    // A 0.1.0 binary stores any reason, so the retry must not send one that a
    // newer reader would take as origin.
    if (typeof params.reason === "string" && params.reason.includes("\n\nAgent-Snap-")) {
      throw new Error("agent-snap binary does not accept snapshot origin; refusing to send it a reason that ends like an origin paragraph")
    }
    if (!this.#originDropLogged) {
      this.#originDropLogged = true
      this.#log("agent-snap binary does not accept snapshot origin; creating snapshots without source and host. Upgrade agent-snap to record them.")
    }
    return this.#request<SnapSnapshot>("snapshot.create", params, { signal })
  }

  async list(cwd: string, limit?: number, signal?: AbortSignal): Promise<SnapSnapshot[]> {
    const params: Record<string, unknown> = { cwd }
    if (limit !== undefined && limit > 0) params.limit = limit
    const result = await this.#request<SnapListResult>("snapshot.list", params, { signal })
    return result.snapshots ?? []
  }

  async get(cwd: string, id: string, signal?: AbortSignal): Promise<SnapSnapshotDetail> {
    return this.#request<SnapSnapshotDetail>("snapshot.get", { cwd, id }, { signal })
  }

  async diff(cwd: string, from: string, to: string, page?: SnapDiffPage, signal?: AbortSignal): Promise<SnapDiff> {
    const params: Record<string, unknown> = { cwd, from, to }
    if (page?.offset !== undefined) params.offset = page.offset
    if (page?.maxPatchBytes !== undefined) params.max_patch_bytes = page.maxPatchBytes
    return this.#request<SnapDiff>("snapshot.diff", params, { signal })
  }

  async restorePlan(cwd: string, id: string, options?: SnapRestorePlanOptions, signal?: AbortSignal): Promise<SnapRestorePlan> {
    const params: Record<string, unknown> = { cwd, id }
    if (options?.paths !== undefined) params.paths = options.paths
    if (options?.offset !== undefined) params.offset = options.offset
    if (options?.currentTree !== undefined) params.current_tree = options.currentTree
    try {
      return await this.#request<SnapRestorePlan>("snapshot.restore_plan", params, { signal })
    } catch (error) {
      if (error instanceof SnapRpcError && error.code === -32601) throw new SnapRestorePlanUnsupportedError()
      throw error
    }
  }

  async retentionReport(cwd: string, offset?: number, signal?: AbortSignal): Promise<SnapRetentionReport> {
    const params: Record<string, unknown> = { cwd }
    if (offset !== undefined) params.offset = offset
    try {
      return await this.#request<SnapRetentionReport>("snapshot.retention_report", params, { signal })
    } catch (error) {
      if (error instanceof SnapRpcError && error.code === -32601) throw new SnapRetentionReportUnsupportedError()
      throw error
    }
  }

  async #checkRestoreSupport(cwd: string, signal: AbortSignal | undefined, timeoutMs: number): Promise<RestoreSupportCheck> {
    if (process.platform === "win32") {
      return { supported: false, reason: WINDOWS_RESTORE_UNSUPPORTED }
    }
    if (this.#closing) {
      throw new Error("agent-snap client is closing")
    }
    if (signal?.aborted) {
      throw abortError()
    }
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new RangeError(`agent-snap restore support check timeoutMs must be a positive finite number up to ${MAX_TIMEOUT_MS}`)
    }
    if (process.env.AGENT_SNAP_GUARDIAN !== undefined) {
      throw new Error("agent-snap supervisor cannot start: this host's executable ran its own entrypoint instead of the supervisor script")
    }

    const env = this.#env === undefined ? process.env : { ...process.env, ...this.#env }
    const guardianEnv: NodeJS.ProcessEnv = { ...env, AGENT_SNAP_GUARDIAN: "restore" }
    if (process.versions.bun !== undefined) guardianEnv.BUN_BE_BUN = "1"
    const child = spawn(process.execPath, ["--eval", GUARDIAN_SCRIPT, this.#bin, "serve", "--restore"], {
      stdio: ["pipe", "pipe", "inherit", "pipe", "pipe"],
      env: guardianEnv,
      detached: true,
    }) as SnapChild
    const control = child.stdio[3] as Writable
    control.on("error", (err) => this.#log(`agent-snap control pipe error: ${err.message}`))
    child.stdin.on("error", (err) => this.#log(`agent-snap restore support stdin error: ${err.message}`))
    const rl = createInterface({ input: child.stdout })
    const reportRl = createInterface({ input: child.stdio[4] as Readable })

    let failure: Error | undefined
    let startFailure: string | undefined
    let coreExited = false
    let teardownStarted = false

    const stopCheck = (error: Error): void => {
      if (failure !== undefined) return
      failure = error
      teardownStarted = true
      child.stdin.end()
      this.#startTeardown(child, error.message)
      rl.close()
      reportRl.close()
    }

    const run: RestoreRun = {
      cwd,
      sent: false,
      settled: Promise.resolve(),
      stop: stopCheck,
    }
    this.#restores.add(run)

    const timer = setTimeout(() => {
      stopCheck(new Error(`agent-snap restore support check timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    const onAbort = (): void => {
      stopCheck(abortError())
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    child.on("error", (err) => {
      this.#log(`agent-snap supervisor error: ${err.message}`)
      stopCheck(new Error(`agent-snap supervisor failed to start: ${err.message}`))
    })

    const reports = (async () => {
      for await (const line of reportRl) {
        if (line.startsWith("spawn-error ")) {
          startFailure = line.slice("spawn-error ".length)
        } else if (line.startsWith("child-exit ")) {
          coreExited = true
          this.#log(`agent-snap restore support check exited (${line.slice("child-exit ".length).trim()})`)
        }
      }
    })()

    try {
      try {
        child.stdin.write(JSON.stringify({ id: PING_ID, method: "ping", params: { cwd } }) + "\n")
        child.stdin.end()
      } catch (err) {
        stopCheck(new Error(`agent-snap restore ping write failed: ${err instanceof Error ? err.message : String(err)}`))
      }

      for await (const line of rl) {
        const text = line.trim()
        if (text.length === 0) continue
        let message: unknown
        try {
          message = JSON.parse(text)
        } catch {
          message = undefined
        }
        if (!isRecord(message) || message.id !== PING_ID) {
          throw new SnapProtocolError("agent-snap serve --restore sent an unexpected line before its ping response")
        }
        if ("error" in message && "result" in message) {
          throw new SnapProtocolError("agent-snap serve --restore sent a ping response with both result and error")
        }
        if ("error" in message) {
          throw validateError(message.error)
        }
        validateResult("ping", message.result)
        if (failure !== undefined) {
          throw failure
        }
        if (signal?.aborted) {
          throw abortError()
        }
        const restore = (message.result as Record<string, unknown>).restore
        if (restore === "supported") {
          return { supported: true }
        }
        if (restore === undefined) {
          return { supported: false, reason: RESTORE_UNSUPPORTED_MESSAGE }
        }
        if (typeof restore === "string" && restore.length > 0) {
          return { supported: false, reason: restore }
        }
        throw new SnapProtocolError("ping result has a malformed restore field")
      }

      if (failure !== undefined) throw failure
      await reports
      if (failure !== undefined) throw failure
      if (coreExited) {
        return { supported: false, reason: RESTORE_UNSUPPORTED_MESSAGE }
      }
      if (startFailure === undefined) {
        throw new Error("agent-snap supervisor exited before the restore process answered")
      }
      if (startFailure.includes("ENOENT")) {
        throw new Error(`agent-snap binary not found at "${this.#bin}" — install it (go install ./cmd/agent-snap) or set AGENT_SNAP_BIN`)
      }
      throw new Error(`agent-snap failed to start: ${startFailure}`)
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      this.#restores.delete(run)
      rl.close()
      reportRl.close()
      if (!teardownStarted) {
        this.#startTeardown(child, "agent-snap restore support check finished")
      }
      await reports.catch(() => {})
    }
  }
  /**
   * Applies one confirmed restore through its own `serve --restore` process.
   * It is not on SnapLike, so lifecycle code and agent tools cannot call it.
   * Resolves for `applied` and `already_applied`. Rejects with
   * SnapRestoreIncompleteError for `stopped` and `unknown`, and with
   * SnapRestoreOutcomeUnknownError when no valid response says what the write
   * did. Every other rejection means that nothing was written.
   */
  async restore(confirmation: RestoreConfirmation, options: SnapRestoreOptions = {}): Promise<SnapRestoreResult> {
    if (!spendRestoreConfirmation(confirmation)) {
      throw new TypeError("agent-snap restore needs an unused confirmation from confirmRestore")
    }
    if (process.platform === "win32") {
      throw new SnapRestoreUnsupportedError(WINDOWS_RESTORE_UNSUPPORTED)
    }
    if (this.#closing) {
      throw new Error("agent-snap client is closing")
    }
    if (options.signal?.aborted) {
      throw abortError()
    }
    const timeoutMs = options.timeoutMs ?? this.#timeoutMs
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new RangeError(`agent-snap restore timeoutMs must be a positive finite number up to ${MAX_TIMEOUT_MS}`)
    }
    if (process.env.AGENT_SNAP_GUARDIAN !== undefined) {
      throw new Error("agent-snap supervisor cannot start: this host's executable ran its own entrypoint instead of the supervisor script")
    }
    return this.#awaitRestorePing(confirmation, options.signal, timeoutMs)
  }

  #awaitRestorePing(confirmation: RestoreConfirmation, signal: AbortSignal | undefined, timeoutMs: number): Promise<SnapRestoreResult> {
    const env = this.#env === undefined ? process.env : { ...process.env, ...this.#env }
    const guardianEnv: NodeJS.ProcessEnv = { ...env, AGENT_SNAP_GUARDIAN: "restore" }
    if (process.versions.bun !== undefined) guardianEnv.BUN_BE_BUN = "1"
    const child = spawn(process.execPath, ["--eval", GUARDIAN_SCRIPT, this.#bin, "serve", "--restore"], {
      stdio: ["pipe", "pipe", "inherit", "pipe", "pipe"],
      env: guardianEnv,
      detached: true,
    }) as SnapChild
    const control = child.stdio[3] as Writable
    control.on("error", (err) => this.#log(`agent-snap control pipe error: ${err.message}`))
    child.stdin.on("error", (err) => this.#log(`agent-snap restore stdin error: ${err.message}`))
    child.on("error", (err) => this.#log(`agent-snap supervisor error: ${err.message}`))
    const rl = createInterface({ input: child.stdout })
    const reportRl = createInterface({ input: child.stdio[4] as Readable })
    const started = Date.now()
    let closed = false
    child.once("close", () => {
      closed = true
    })

    return new Promise<SnapRestoreResult>((resolve, reject) => {
      let done = false
      let startFailure: string | undefined
      let coreExited = false
      let markSettled = () => {}
      const run: RestoreRun = {
        cwd: confirmation.cwd,
        sent: false,
        settled: new Promise<void>((settled) => {
          markSettled = settled
        }),
        stop: (error) => stopUnsent(error),
      }
      this.#restores.add(run)

      const timeoutError = () => new Error(`agent-snap restore timed out after ${timeoutMs}ms`)
      const detachPreSend = () => {
        clearTimeout(preTimer)
        signal?.removeEventListener("abort", onPreAbort)
        rl.off("line", onPreLine)
        child.off("error", onSpawnError)
        child.off("close", onPreClose)
      }

      const stopUnsent = (error: Error) => {
        if (done) return
        done = true
        detachPreSend()
        child.stdin.end()
        this.#startTeardown(child, error.message)
        rl.close()
        reportRl.close()
        this.#restores.delete(run)
        markSettled()
        reject(error)
      }

      const preTimer = setTimeout(() => stopUnsent(timeoutError()), timeoutMs)
      const onPreAbort = () => stopUnsent(abortError())
      signal?.addEventListener("abort", onPreAbort, { once: true })

      const handoff = (remainingMs: number) => {
        done = true
        detachPreSend()
        this.#sendAndAwaitRestore({
          child,
          control,
          rl,
          reportRl,
          run,
          confirmation,
          signal,
          timeoutMs,
          remainingMs,
          isClosed: () => closed,
          markSettled,
          resolve,
          reject,
        })
      }

      const onPingResponse = (message: unknown) => {
        if (!isRecord(message) || message.id !== PING_ID) {
          stopUnsent(new SnapProtocolError("agent-snap serve --restore sent an unexpected line before its ping response"))
          return
        }
        if ("error" in message && "result" in message) {
          stopUnsent(new SnapProtocolError("agent-snap serve --restore sent a ping response with both result and error"))
          return
        }
        if ("error" in message) {
          stopUnsent(validateError(message.error))
          return
        }
        try {
          validateResult("ping", message.result)
        } catch (err) {
          stopUnsent(err instanceof Error ? err : new SnapProtocolError(String(err)))
          return
        }
        if (signal?.aborted) {
          stopUnsent(abortError())
          return
        }
        const elapsed = Date.now() - started
        if (elapsed >= timeoutMs) {
          stopUnsent(timeoutError())
          return
        }
        handoff(timeoutMs - elapsed)
      }

      const onPreLine = (line: string) => {
        const text = line.trim()
        if (text.length === 0 || done) return
        let message: unknown
        try {
          message = JSON.parse(text)
        } catch {
          message = undefined
        }
        onPingResponse(message)
      }

      const onSpawnError = (err: Error) => {
        stopUnsent(new Error(`agent-snap supervisor failed to start: ${err.message}`))
      }

      const onPreClose = () => {
        if (coreExited) {
          stopUnsent(new SnapRestoreUnsupportedError())
        } else if (startFailure === undefined) {
          stopUnsent(new Error("agent-snap supervisor exited before the restore process answered"))
        } else if (startFailure.includes("ENOENT")) {
          stopUnsent(new Error(`agent-snap binary not found at "${this.#bin}" — install it (go install ./cmd/agent-snap) or set AGENT_SNAP_BIN`))
        } else {
          stopUnsent(new Error(`agent-snap failed to start: ${startFailure}`))
        }
      }

      rl.on("line", onPreLine)
      reportRl.on("line", (line) => {
        if (line.startsWith("spawn-error ")) {
          startFailure = line.slice("spawn-error ".length)
        } else if (line.startsWith("child-exit ")) {
          coreExited = true
          this.#log(`agent-snap restore process exited (${line.slice("child-exit ".length).trim()})`)
        }
      })
      child.once("error", onSpawnError)
      child.once("close", onPreClose)

      try {
        child.stdin.write(JSON.stringify({ id: PING_ID, method: "ping" }) + "\n")
      } catch (err) {
        stopUnsent(new Error(`agent-snap restore ping write failed: ${err instanceof Error ? err.message : String(err)}`))
      }
    })
  }

  #sendAndAwaitRestore(session: RestoreSession): void {
    const { child, control, rl, reportRl, run, confirmation, signal, timeoutMs, remainingMs, isClosed, markSettled, resolve, reject } = session
    run.sent = true
    run.stop = () => {}

    let done = false
    let interrupted: "abort" | "timeout" | undefined

    const outcomeUnknown = (reason: string) => new SnapRestoreOutcomeUnknownError(confirmation, reason)
    const cancel = (kind: "abort" | "timeout") => {
      if (done || interrupted !== undefined) return
      interrupted = kind
      try {
        control.write("cancel\n")
      } catch (err) {
        this.#log(`agent-snap control pipe write failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    const timer = setTimeout(() => cancel("timeout"), remainingMs)
    const onAbort = () => cancel("abort")
    signal?.addEventListener("abort", onAbort, { once: true })

    const settle = (action: () => void) => {
      rl.close()
      reportRl.close()
      this.#restores.delete(run)
      markSettled()
      action()
    }

    const whenGone = (then: () => void) => {
      const pid = child.pid
      const observe = () => {
        if (pid === undefined) {
          then()
          return
        }
        this.#awaitGroupEmpty(pid, then, (err) => {
          this.#log(`agent-snap restore: ${err.message}`)
          then()
        })
      }
      if (isClosed()) {
        observe()
        return
      }
      const onChildClose = () => {
        clearTimeout(bound)
        observe()
      }
      const bound = setTimeout(() => {
        child.off("close", onChildClose)
        this.#log(`agent-snap restore supervisor (pid ${pid}) did not exit within ${GUARDIAN_WAIT_MS}ms of the response`)
        then()
      }, GUARDIAN_WAIT_MS)
      child.once("close", onChildClose)
    }

    const finish = (action: () => void) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      rl.off("line", onLine)
      child.off("close", onClose)
      child.stdin.end()
      whenGone(() => settle(action))
    }

    const onResponse = (message: unknown) => {
      if (!isRecord(message) || message.id !== RESTORE_ID) {
        finish(() => reject(outcomeUnknown("agent-snap sent a line that is not a response to the restore")))
        return
      }
      if ("error" in message && "result" in message) {
        finish(() => reject(outcomeUnknown("agent-snap sent a response with both result and error")))
        return
      }
      if ("error" in message) {
        const error = validateError(message.error)
        if (!(error instanceof SnapRpcError)) {
          finish(() => reject(outcomeUnknown("agent-snap sent a malformed error object")))
        } else if (interrupted === "abort") {
          finish(() => reject(new DOMException("The restore was aborted before the write, and nothing was written", "AbortError")))
        } else if (interrupted === "timeout") {
          finish(() => reject(new Error(`agent-snap restore timed out after ${timeoutMs}ms before the write, and nothing was written`)))
        } else {
          finish(() => reject(error))
        }
        return
      }
      let result: SnapRestoreResult
      try {
        result = validateRestoreResult(message.result)
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        finish(() => reject(outcomeUnknown(`agent-snap sent a result that fails validation (${detail})`)))
        return
      }
      if (result.outcome === "applied" || result.outcome === "already_applied") {
        finish(() => resolve(result))
      } else {
        finish(() => reject(new SnapRestoreIncompleteError(result)))
      }
    }

    const onLine = (line: string) => {
      const text = line.trim()
      if (text.length === 0 || done) return
      let message: unknown
      try {
        message = JSON.parse(text)
      } catch {
        message = undefined
      }
      onResponse(message)
    }

    const onClose = () => {
      finish(() => reject(outcomeUnknown("agent-snap exited without a response")))
    }

    rl.on("line", onLine)
    child.once("close", onClose)

    const params: Record<string, unknown> = {
      cwd: confirmation.cwd,
      snapshot: confirmation.snapshot,
      current_tree: confirmation.currentTree,
      result_tree: confirmation.resultTree,
      backup: confirmation.backup,
    }
    if (confirmation.paths !== undefined) params.paths = [...confirmation.paths]
    if (isClosed()) {
      onClose()
      return
    }
    try {
      child.stdin.write(JSON.stringify({ id: RESTORE_ID, method: "snapshot.restore", params }) + "\n", (err) => {
        if (err !== null && err !== undefined) this.#log(`agent-snap restore request write reported: ${err.message}`)
      })
    } catch (err) {
      this.#log(`agent-snap restore request write threw: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /**
   * Sends one JSON-RPC request. Requests made while close() is in progress
   * reject with "agent-snap client is closing" — close() must exclusively
   * cover the children that existed when it started, so no untracked
   * replacement can be spawned mid-close. Once close() has resolved the
   * client may be reused (it respawns lazily).
   */
  async request<T>(method: string, params?: Record<string, unknown>, options: { signal?: AbortSignal } = {}): Promise<T> {
    if (typeof method !== "string") {
      throw new TypeError("agent-snap request method must be a primitive string")
    }
    if (method === "snapshot.restore") {
      throw new TypeError('agent-snap request "snapshot.restore" is not available through SnapClient.request')
    }
    return this.#request<T>(method, params, options)
  }

  async #request<T>(method: string, params?: Record<string, unknown>, options: InternalRequestOptions = {}): Promise<T> {
    const signal = options.signal
    if (signal?.aborted) {
      throw abortError()
    }
    const budget = signal !== undefined ? requestDeadlines.get(signal) : undefined
    let timeoutMs = options.timeoutMs ?? this.#timeoutMs
    let reportTimeoutMs = timeoutMs
    if (budget !== undefined) {
      reportTimeoutMs = budget.totalMs
      const remaining = budget.deadline - Date.now()
      if (remaining <= 0) {
        throw new Error(`agent-snap request "${method}" timed out after ${reportTimeoutMs}ms`)
      }
      timeoutMs = options.timeoutMs === undefined ? remaining : Math.min(options.timeoutMs, remaining)
    } else if (timeoutMs <= 0) {
      throw new Error(`agent-snap request "${method}" timed out after ${reportTimeoutMs}ms`)
    }
    this.#ensureStarted()
    const child = this.#child
    if (child === null) {
      throw new Error("agent-snap process is not running")
    }
    const id = this.#nextId++
    const payload = JSON.stringify(params === undefined ? { id, method } : { id, method, params })
    return await new Promise<T>((resolve, reject) => {
      let settled = false
      const onAbort = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.#pending.delete(id)
        this.#startTeardown(child, `agent-snap request "${method}" aborted`)
        reject(abortError())
      }
      const timer = setTimeout(() => {
        settled = true
        signal?.removeEventListener("abort", onAbort)
        this.#pending.delete(id)
        this.#startTeardown(child, `agent-snap request "${method}" timed out after ${reportTimeoutMs}ms`)
        reject(new Error(`agent-snap request "${method}" timed out after ${reportTimeoutMs}ms`))
      }, timeoutMs)
      signal?.addEventListener("abort", onAbort, { once: true })
      this.#pending.set(id, {
        child,
        method,
        resolve: (value: unknown) => {
          settled = true
          clearTimeout(timer)
          signal?.removeEventListener("abort", onAbort)
          resolve(value as T)
        },
        reject: (error: Error) => {
          settled = true
          clearTimeout(timer)
          signal?.removeEventListener("abort", onAbort)
          reject(error)
        },
        timer,
      })
      child.stdin.write(payload + "\n", (err) => {
        if (err === null || err === undefined) return
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener("abort", onAbort)
        this.#pending.delete(id)
        this.#startTeardown(child, `failed to write to agent-snap stdin: ${err.message}`)
        reject(new Error(`failed to write to agent-snap stdin: ${err.message}`))
      })
    })
  }

  /**
   * Terminates the current child and awaits every teardown — the one just
   * started and any earlier ones (timeouts/aborts/unexpected exits) that
   * are still reaping their process trees. Rejects if any teardown failed
   * to verify the tree is gone; a failure stays latched across close()
   * calls until a retry actually verifies emptiness. Never resolves while
   * descendants may be alive. A restore whose request was sent is never torn
   * down: close() waits for it, and rejects when it is still running.
   */
  async close(): Promise<void> {
    this.#closing = true
    try {
      const sent: RestoreRun[] = []
      for (const run of [...this.#restores]) {
        if (run.sent) sent.push(run)
        else run.stop(new Error("agent-snap client closed"))
      }
      const stillRunning = this.#restoreStillRunning(sent)
      const child = this.#child
      this.#child = null
      this.#rl?.close()
      this.#rl = null
      this.#reportRl?.close()
      this.#reportRl = null
      if (child !== null) {
        this.#startTeardown(child, "agent-snap client closed")
      }
      await this.#drainTeardowns()
      for (const child of [...this.#failedChildren.keys()]) {
        try {
          await this.#killAndWait(child)
          this.#failedChildren.delete(child)
        } catch (err) {
          this.#failedChildren.set(child, err instanceof Error ? err : new Error(String(err)))
        }
      }
      const cwd = await stillRunning
      if (cwd !== undefined) {
        throw new Error(restoreStillRunningMessage(cwd))
      }
      if (this.#failedChildren.size > 0) {
        throw [...this.#failedChildren.values()][0]
      }
    } finally {
      this.#closing = false
    }
  }

  async #restoreStillRunning(runs: RestoreRun[]): Promise<string | undefined> {
    if (runs.length === 0) return undefined
    let timer: NodeJS.Timeout | undefined
    const expired = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), GUARDIAN_WAIT_MS)
    })
    const late = await Promise.race([Promise.all(runs.map((run) => run.settled)).then(() => false), expired])
    clearTimeout(timer)
    return late ? runs.find((run) => this.#restores.has(run))?.cwd : undefined
  }

  async #drainTeardowns(): Promise<void> {
    for (;;) {
      const batch = this.#teardowns
      if (batch.length === 0) return
      this.#teardowns = []
      await Promise.all(batch)
    }
  }

  #ensureStarted(): void {
    if (this.#closing) {
      throw new Error("agent-snap client is closing")
    }
    if (this.#child !== null && this.#child.exitCode === null && this.#child.signalCode === null) return
    assertNoRestoreEntry(this.#serveArgs)
    const env = this.#env === undefined ? process.env : { ...process.env, ...this.#env }
    if (process.platform === "win32") {
      const child = spawn(this.#bin, this.#serveArgs, {
        stdio: ["pipe", "pipe", "inherit"],
        env,
      })
      this.#child = child
      const rl = createInterface({ input: child.stdout })
      this.#rl = rl
      rl.on("line", (line) => this.#onLine(line))
      child.on("error", (err: NodeJS.ErrnoException) => {
        const message =
          err.code === "ENOENT"
            ? `agent-snap binary not found at "${this.#bin}" — install it (go install ./cmd/agent-snap) or set AGENT_SNAP_BIN`
            : `agent-snap failed to start: ${err.message}`
        this.#log(message)
        this.#failAll(new Error(message), child)
        if (this.#child === child) this.#child = null
        rl.close()
      })
      child.on("exit", (code, signal) => {
        this.#log(`agent-snap exited (code=${code}, signal=${signal ?? "none"})`)
        const message = `agent-snap exited unexpectedly (code=${code}, signal=${signal ?? "none"})`
        this.#failAll(new Error(message), child)
        if (this.#child === child) this.#child = null
        rl.close()
        if (!this.#tearingDown.has(child)) {
          this.#startTeardown(child, message)
        }
      })
      return
    }
    // POSIX: spawn the guardian supervisor, which owns the process group
    // and spawns agent-snap inside it. In a compiled Bun host such as
    // OpenCode, process.execPath is the host's own CLI, which rejects
    // --eval; BUN_BE_BUN makes it act as the bun CLI. An executable that
    // ignores both runs its own entrypoint instead, and that copy would
    // spawn another: AGENT_SNAP_GUARDIAN marks the copy so it refuses. The
    // guardian deletes both so agent-snap's tree never inherits them.
    if (process.env.AGENT_SNAP_GUARDIAN !== undefined) {
      throw new Error("agent-snap supervisor cannot start: this host's executable ran its own entrypoint instead of the supervisor script")
    }
    const guardianEnv: NodeJS.ProcessEnv = { ...env, AGENT_SNAP_GUARDIAN: "1" }
    if (process.versions.bun !== undefined) guardianEnv.BUN_BE_BUN = "1"
    const child = spawn(process.execPath, ["--eval", GUARDIAN_SCRIPT, this.#bin, ...this.#serveArgs], {
      stdio: ["pipe", "pipe", "inherit", "pipe", "pipe"],
      env: guardianEnv,
      detached: true,
    }) as SnapChild
    this.#child = child
    const rl = createInterface({ input: child.stdout })
    this.#rl = rl
    rl.on("line", (line) => this.#onLine(line))
    const reportRl = createInterface({ input: child.stdio[4] as Readable })
    this.#reportRl = reportRl
    reportRl.on("line", (line) => this.#onReport(child, line))
    // Extra stdio fds are duplex sockets on Linux: when the guardian dies with
    // an unread control command, the client's side resets with ECONNRESET.
    // The exit handler below owns that failure, so the reset is only logged
    // instead of escaping as an uncaught exception that crashes the host.
    const control = child.stdio[3] as Writable
    control.on("error", (err) => this.#log(`agent-snap control pipe error: ${err.message}`))
    child.on("error", (err: NodeJS.ErrnoException) => {
      const message = `agent-snap supervisor failed to start: ${err.message}`
      this.#log(message)
      this.#failAll(new Error(message), child)
      if (this.#child === child) this.#child = null
      rl.close()
      reportRl.close()
    })
    child.on("exit", (code, signal) => {
      this.#log(`agent-snap supervisor exited (code=${code}, signal=${signal ?? "none"})`)
      const message = `agent-snap supervisor exited (code=${code}, signal=${signal ?? "none"})`
      this.#failAll(new Error(message), child)
      if (this.#child === child) this.#child = null
      reportRl.close()
      if (!this.#tearingDown.has(child)) {
        this.#startTeardown(child, message)
      }
    })
  }

  #onReport(child: SnapChild, line: string): void {
    if (line.startsWith("child-exit ")) {
      const parts = line.slice("child-exit ".length).trim().split(/\s+/)
      const code = parts[0] ?? "null"
      const signal = parts[1] ?? "none"
      this.#log(`agent-snap exited (code=${code}, signal=${signal === "none" ? "none" : signal})`)
      const message = `agent-snap exited unexpectedly (code=${code}, signal=${signal})`
      this.#failAll(new Error(message), child)
      if (this.#child === child) this.#child = null
      this.#startTeardown(child, message)
      return
    }
    if (line.startsWith("spawn-error ")) {
      const detail = line.slice("spawn-error ".length)
      const message = detail.includes("ENOENT")
        ? `agent-snap binary not found at "${this.#bin}" — install it (go install ./cmd/agent-snap) or set AGENT_SNAP_BIN`
        : `agent-snap failed to start: ${detail}`
      this.#log(message)
      this.#failAll(new Error(message), child)
      if (this.#child === child) this.#child = null
      this.#startTeardown(child, message)
      return
    }
  }

  /**
   * Starts a teardown for a child. Each teardown begins immediately (its
   * first signal is never delayed behind another tree's grace period) and
   * runs concurrently; failures latch on the child until verified away.
   */
  #startTeardown(child: SnapChild, message: string): void {
    this.#tearingDown.add(child)
    if (this.#child === child) this.#child = null
    this.#failAll(new Error(message), child)
    const teardown = this.#killAndWait(child).catch((err: unknown) => {
      this.#failedChildren.set(child, err instanceof Error ? err : new Error(String(err)))
    })
    this.#teardowns.push(teardown)
  }

  #killAndWait(child: SnapChild): Promise<void> {
    const existing = this.#killPromises.get(child)
    if (existing !== undefined) return existing
    const promise = new Promise<void>((resolve, reject) => {
      const pid = child.pid
      if (pid === undefined) {
        resolve()
        return
      }
      if (process.platform === "win32") {
        this.#killTreeWindows(child, pid, resolve, reject)
        return
      }
      this.#killGuardianPosix(child, pid, resolve, reject)
    }).finally(() => this.#killPromises.delete(child))
    this.#killPromises.set(child, promise)
    return promise
  }

  /**
   * POSIX teardown with the guardian supervisor.
   *
   * Invariant (no probe-then-signal): the client never signals a process
   * group by number. All group signals (TERM now, KILL after the grace
   * period) are issued by the guardian itself, which is a live member of
   * the group at the instant of the syscall — a member-executed group
   * signal cannot observe a recycled PGID. While the guardian lives, the
   * PGID cannot recycle at all. Once the guardian exits, the client only
   * observes (kill(-pgid, 0) until ESRCH) and fails closed if members
   * remain. The only client-issued signal is a last-resort SIGKILL to the
   * guardian's own pid, gated on it still being unreaped (an unreaped
   * child's pid cannot have been recycled).
   */
  #killGuardianPosix(child: SnapChild, pid: number, resolve: () => void, reject: (error: Error) => void): void {
    if (child.exitCode !== null || child.signalCode !== null) {
      this.#awaitGroupEmpty(pid, resolve, reject)
      return
    }
    let finished = false
    const done = () => {
      if (finished) return
      finished = true
      clearTimeout(hard)
      resolve()
    }
    const fail = (err: Error) => {
      if (finished) return
      finished = true
      clearTimeout(hard)
      reject(err)
    }
    const verify = () => this.#awaitGroupEmpty(pid, done, fail)
    child.once("exit", verify)
    const hard = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL")
        } catch {
          // already gone
        }
        setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            fail(new Error(`agent-snap supervisor (pid ${pid}) did not exit after being killed`))
          } else {
            verify()
          }
        }, 2_000)
        return
      }
      verify()
    }, GUARDIAN_WAIT_MS)
    const control = child.stdio[3] as Writable | undefined
    if (control === undefined || control === null) {
      fail(new Error(`agent-snap supervisor (pid ${pid}) has no control channel`))
      return
    }
    if (!control.writable) {
      // The supervisor already closed fd 3 while exiting; let the exit
      // listener (or the hard deadline) settle by observation only.
      return
    }
    control.write("shutdown\n", (err) => {
      if (err === null || err === undefined) return
      // The supervisor died before we could command it: settle by
      // observation only, never by signalling a bare group.
      verify()
    })
  }

  /**
   * Observation-only emptiness verification: wait for kill(-pgid, 0) to
   * report ESRCH, fail closed on observation errors (EPERM etc.) or when
   * the window expires with members remaining.
   */
  #awaitGroupEmpty(pid: number, resolve: () => void, reject: (error: Error) => void): void {
    let finished = false
    const started = Date.now()
    const done = () => {
      if (finished) return
      finished = true
      clearInterval(timer)
      resolve()
    }
    const fail = (err: Error) => {
      if (finished) return
      finished = true
      clearInterval(timer)
      reject(err)
    }
    const timer = setInterval(() => {
      let state: GroupState
      try {
        state = observeGroup(pid)
      } catch (err) {
        fail(groupSignalError(pid, err))
        return
      }
      const action = groupEmptyDecision({ state, elapsedMs: Date.now() - started })
      if (action === "done") {
        done()
      } else if (action === "fail") {
        fail(new Error(`agent-snap process group ${pid} did not terminate within the verification window`))
      }
    }, GROUP_POLL_MS)
  }

  /**
   * Windows tree teardown. Cleanup succeeds only when BOTH conditions hold:
   * taskkill /T /F reported success AND the root exited — within a bounded
   * window. A taskkill failure always fails closed, even if the root has
   * exited (its tree survives the root on Windows).
   */
  #killTreeWindows(child: SnapChild, pid: number, resolve: () => void, reject: (error: Error) => void): void {
    if (child.exitCode !== null || child.signalCode !== null) {
      reject(
        new Error(
          `agent-snap (pid ${pid}) exited before its process tree could be terminated on Windows; descendants may still be running`,
        ),
      )
      return
    }
    let finished = false
    let taskkillDone = false
    let taskkillFailed = false
    let rootExited = false
    const started = Date.now()
    const settle = () => {
      if (finished) return
      const action = windowsTreeCompletionDecision({
        taskkillDone,
        taskkillFailed,
        rootExited,
        elapsedMs: Date.now() - started,
      })
      if (action === "wait") return
      finished = true
      clearTimeout(bound)
      if (action === "done") {
        resolve()
        return
      }
      reject(
        taskkillFailed
          ? new Error(`taskkill failed for agent-snap (pid ${pid}): the process tree may still be running`)
          : new Error(`agent-snap (pid ${pid}) did not terminate within the Windows tree-cleanup window`),
      )
    }
    const bound = setTimeout(settle, WINDOWS_TREE_WAIT_MS)
    child.once("exit", () => {
      rootExited = true
      settle()
    })
    execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, (err) => {
      if (err !== null) {
        taskkillFailed = true
        try {
          child.kill("SIGKILL")
        } catch {
          // already gone
        }
      } else {
        taskkillDone = true
      }
      settle()
    })
  }

  #onLine(line: string): void {
    const trimmed = line.trim()
    if (trimmed.length === 0) return
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      this.#log(`ignoring non-JSON line from agent-snap: ${trimmed.slice(0, 200)}`)
      return
    }
    if (!isRecord(parsed)) {
      this.#log(`ignoring non-object line from agent-snap: ${trimmed.slice(0, 200)}`)
      return
    }
    if (typeof parsed.id !== "number") return
    const pending = this.#pending.get(parsed.id)
    if (pending === undefined) return
    this.#pending.delete(parsed.id)
    clearTimeout(pending.timer)
    try {
      if ("error" in parsed) {
        pending.reject(validateError(parsed.error))
        return
      }
      if (!("result" in parsed)) {
        pending.reject(new SnapProtocolError(`response for "${pending.method}" has neither result nor error`))
        return
      }
      pending.resolve(validateResult(pending.method, parsed.result))
    } catch (err) {
      pending.reject(err instanceof Error ? err : new SnapProtocolError(String(err)))
    }
  }

  #failAll(error: Error, child: SnapChild | null): void {
    for (const [id, pending] of this.#pending) {
      if (child !== null && pending.child !== child) continue
      clearTimeout(pending.timer)
      pending.reject(error)
      this.#pending.delete(id)
    }
  }
}
