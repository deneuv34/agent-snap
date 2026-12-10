import { randomBytes } from "node:crypto"
import {
  MAX_TIMEOUT_MS,
  SnapClient,
  SnapProtocolError,
  SnapRpcError,
  abortError,
  checkRestoreSupport,
  clientTimeoutMs,
  setRequestDeadline,
} from "./client.js"
import { mintRestoreConfirmation } from "./confirmation.js"
import { quoteName } from "./quote.js"
import type {
  ConfirmRestoreAsk,
  ConfirmRestoreOptions,
  ConfirmRestoreRequest,
  ConfirmRestoreResult,
  SnapOrigin,
  SnapRestoreEntry,
  SnapRestorePlan,
  SnapRestorePlanOptions,
  SnapSnapshotDetail,
} from "./types.js"

// Copy the transport methods at load so subclass overrides, own properties, and
// post-load prototype mutations cannot supply a forged plan, backup, or tree.
const capturedRestorePlan = SnapClient.prototype.restorePlan
const capturedCreate = SnapClient.prototype.create
const capturedGet = SnapClient.prototype.get

const MAX_SCOPE_PATHS = 100
const MAX_PROMPT_GROUP = 20
const MAX_PLAN_PAGES = 5
const SHELL_SAFE_PATH = /^[A-Za-z0-9._/@+][A-Za-z0-9._/@+-]*$/

interface PromptData {
  readonly plan: SnapRestorePlan
  readonly snapshot: SnapSnapshotDetail
  readonly backup: SnapSnapshotDetail
  readonly scopePaths: readonly string[] | undefined
  readonly flagged: readonly SnapRestoreEntry[]
  readonly other: readonly SnapRestoreEntry[]
  readonly totalFlagged: number
  readonly totalOther: number
  readonly stoppedAtPageCap: boolean
  readonly readEntries: number
  readonly code: string
}

function parseScope(scope: unknown): string[] | undefined {
  if (typeof scope !== "object" || scope === null || Array.isArray(scope)) {
    throw new TypeError("confirmRestore scope must be { all: true } or { paths: [...] }")
  }
  const record = scope as Record<string, unknown>
  const hasAll = record.all !== undefined
  const hasPaths = record.paths !== undefined
  if (hasAll && hasPaths) {
    throw new TypeError("confirmRestore scope cannot set both all and paths")
  }
  if (hasAll) {
    if (record.all !== true) {
      throw new TypeError("confirmRestore scope.all must be true")
    }
    return undefined
  }
  if (hasPaths) {
    if (!Array.isArray(record.paths) || !record.paths.every((entry): entry is string => typeof entry === "string")) {
      throw new TypeError("confirmRestore scope.paths must be an array of strings")
    }
    if (record.paths.length < 1 || record.paths.length > MAX_SCOPE_PATHS) {
      throw new RangeError(`confirmRestore scope.paths must hold 1 to ${MAX_SCOPE_PATHS} paths`)
    }
    return [...record.paths]
  }
  throw new TypeError("confirmRestore scope must be { all: true } or { paths: [...] }")
}

function formatEntryLine(entry: SnapRestoreEntry): string {
  const flags = [
    entry.staged === true ? "staged" : "",
    entry.unstaged === true ? "unstaged" : "",
    entry.untracked === true ? "untracked" : "",
  ].filter((flag) => flag !== "")
  const flagText = flags.length === 0 ? "" : `  flags: ${flags.join(", ")}`
  return `  ${entry.action}  ${quoteName(entry.path)}${flagText}`
}

function formatGroup(heading: string, entries: readonly SnapRestoreEntry[], total: number, omittedLabel: string): string {
  if (total === 0) return `${heading} (0): none`
  const lines = [`${heading} (${total}):`, ...entries.map(formatEntryLine)]
  const omitted = total - entries.length
  if (omitted > 0) {
    lines.push(`  ... and ${omitted} more ${omittedLabel}`)
  }
  return lines.join("\n")
}

function formatPlanCommand(snapshotId: string, scopePaths: readonly string[] | undefined): string {
  if (scopePaths === undefined) return `agent-snap restore-plan ${snapshotId}`
  if (scopePaths.every((path) => SHELL_SAFE_PATH.test(path))) {
    return `agent-snap restore-plan ${snapshotId} ${scopePaths.map((path) => `--path ${path}`).join(" ")}`
  }
  return `agent-snap restore-plan ${snapshotId} (add one --path for each scope path listed above)`
}

function buildConfirmationPrompt(data: PromptData): string {
  const { plan, snapshot, backup, scopePaths, flagged, other, totalFlagged, totalOther, stoppedAtPageCap, readEntries, code } = data
  const { totals } = plan
  const scopeText =
    scopePaths === undefined
      ? "  scope: whole tree"
      : `  scope: paths\n${scopePaths.map((path) => `    ${quoteName(path)}`).join("\n")}`
  const sections = [
    [
      `Restore working tree to snapshot ${plan.snapshot.id}`,
      `  created: ${snapshot.created_at}`,
      `  reason: ${quoteName(snapshot.reason)}`,
      scopeText,
    ].join("\n"),
    `Totals: ${totals.entries} entries (${totals.create} create, ${totals.modify} modify, ${totals.type_change} type_change, ${totals.delete} delete; ${totals.staged} staged, ${totals.unstaged} unstaged, ${totals.untracked} untracked, ${totals.blocked} blocked)`,
    formatGroup("Unstaged or untracked entries", flagged, totalFlagged, "unstaged/untracked entries"),
    formatGroup("Other entries", other, totalOther, "other entries"),
  ]
  if (stoppedAtPageCap) {
    sections.push(
      `Note: read the first ${readEntries.toLocaleString("en-US")} entries of ${totals.entries}; other entries may be incomplete.`,
    )
  }
  sections.push(
    [
      `Backup: ${backup.id}`,
      `List every entry: ${formatPlanCommand(plan.snapshot.id, scopePaths)}`,
      `Show content diff: agent-snap diff ${backup.id} ${plan.snapshot.id}`,
    ].join("\n"),
    [
      `Code: ${code}`,
      `Type the code to confirm this restore. Anything else declines; backup ${backup.id} stays in the timeline.`,
    ].join("\n"),
  )
  return sections.join("\n\n")
}

/**
 * Guides a human through confirming one restore and mints a single-use
 * RestoreConfirmation only when the typed answer matches a fresh random code.
 * Never calls methods through `client` directly; all transport calls go
 * through `#`-private access on the captured SnapClient prototype methods.
 */
export async function confirmRestore(
  client: SnapClient,
  request: ConfirmRestoreRequest,
  ask: ConfirmRestoreAsk,
  options: ConfirmRestoreOptions = {},
): Promise<ConfirmRestoreResult> {
  const defaultTimeoutMs = clientTimeoutMs(client)
  if (typeof request !== "object" || request === null || Array.isArray(request)) {
    throw new TypeError("confirmRestore request must be an object")
  }
  if (typeof request.cwd !== "string" || request.cwd.trim().length === 0) {
    throw new TypeError("confirmRestore request.cwd must be a non-empty string")
  }
  if (typeof request.snapshot !== "string" || request.snapshot.trim().length === 0) {
    throw new TypeError("confirmRestore request.snapshot must be a non-empty string")
  }
  if (request.host !== undefined && typeof request.host !== "string") {
    throw new TypeError("confirmRestore request.host must be a string")
  }
  const scopePaths = parseScope(request.scope)
  if (typeof ask !== "function") {
    throw new TypeError("confirmRestore ask must be a function")
  }
  const signal = options.signal
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError(`confirmRestore timeoutMs must be a positive finite number up to ${MAX_TIMEOUT_MS}`)
  }
  if (signal?.aborted) {
    throw abortError()
  }

  const deadline = Date.now() + timeoutMs
  const callController = new AbortController()
  const forwardAbort = (): void => {
    callController.abort()
  }
  signal?.addEventListener("abort", forwardAbort, { once: true })
  setRequestDeadline(callController.signal, deadline, timeoutMs)

  let firstPage: SnapRestorePlan
  let snapshotDetail: SnapSnapshotDetail
  let backupDetail: SnapSnapshotDetail
  const flagged: SnapRestoreEntry[] = []
  const other: SnapRestoreEntry[] = []
  let totalFlagged = 0
  let totalOther = 0
  let stoppedAtPageCap = false
  let readEntries = 0

  try {
    const supportRemaining = deadline - Date.now()
    if (supportRemaining <= 0) {
      throw new Error(`agent-snap confirmRestore timed out after ${timeoutMs}ms`)
    }
    const support = await checkRestoreSupport(client, request.cwd, callController.signal, supportRemaining)
    if (!support.supported) {
      return { status: "unsupported", reason: support.reason }
    }

    if (signal?.aborted) throw abortError()
    const firstPlanOptions: SnapRestorePlanOptions = scopePaths === undefined ? {} : { paths: scopePaths }
    firstPage = await capturedRestorePlan.call(client, request.cwd, request.snapshot, firstPlanOptions, callController.signal)
    if (!firstPage.applicable) {
      return { status: "blocked", plan: firstPage }
    }
    if (firstPage.result_tree === undefined) {
      throw new SnapProtocolError("snapshot.restore_plan applicable plan must carry a result_tree")
    }

    totalFlagged = firstPage.totals.unstaged + firstPage.totals.untracked
    totalOther = Math.max(0, firstPage.totals.entries - totalFlagged)
    const neededFlagged = Math.min(MAX_PROMPT_GROUP, totalFlagged)
    const neededOther = Math.min(MAX_PROMPT_GROUP, totalOther)

    const collectEntries = (entries: readonly SnapRestoreEntry[]): void => {
      for (const entry of entries) {
        if (entry.unstaged === true || entry.untracked === true) {
          if (flagged.length < MAX_PROMPT_GROUP) flagged.push(entry)
        } else if (other.length < MAX_PROMPT_GROUP) {
          other.push(entry)
        }
      }
    }
    collectEntries(firstPage.entries)

    let lastPage = firstPage
    let pagesRead = 1
    while (
      lastPage.next_offset !== undefined &&
      pagesRead < MAX_PLAN_PAGES &&
      (flagged.length < neededFlagged || other.length < neededOther)
    ) {
      if (signal?.aborted) throw abortError()
      const nextOptions: SnapRestorePlanOptions =
        scopePaths === undefined
          ? { offset: lastPage.next_offset, currentTree: firstPage.current_tree }
          : { paths: scopePaths, offset: lastPage.next_offset, currentTree: firstPage.current_tree }
      try {
        lastPage = await capturedRestorePlan.call(client, request.cwd, request.snapshot, nextOptions, callController.signal)
      } catch (error) {
        if (error instanceof SnapRpcError && error.code === -32002) {
          return { status: "changed" }
        }
        throw error
      }
      if (lastPage.current_tree !== firstPage.current_tree) {
        return { status: "changed" }
      }
      pagesRead += 1
      collectEntries(lastPage.entries)
    }

    stoppedAtPageCap = pagesRead === MAX_PLAN_PAGES && lastPage.next_offset !== undefined
    readEntries = lastPage.next_offset ?? firstPage.totals.entries
    if (stoppedAtPageCap && flagged.length < neededFlagged) {
      return { status: "too_large_to_review", totals: firstPage.totals, plan: firstPage }
    }

    if (signal?.aborted) throw abortError()
    snapshotDetail = await capturedGet.call(client, request.cwd, firstPage.snapshot.id, callController.signal)

    if (signal?.aborted) throw abortError()
    const backupOrigin: SnapOrigin =
      request.host === undefined ? { source: "restore-backup" } : { source: "restore-backup", host: request.host }
    const backup = await capturedCreate.call(client, request.cwd, "restore backup", callController.signal, backupOrigin)

    if (signal?.aborted) throw abortError()
    backupDetail = await capturedGet.call(client, request.cwd, backup.id, callController.signal)
    if (backupDetail.tree !== firstPage.current_tree) {
      return { status: "changed", backup: backupDetail }
    }
  } finally {
    signal?.removeEventListener("abort", forwardAbort)
  }

  if (signal?.aborted) {
    throw abortError()
  }
  const code = randomBytes(3).toString("hex")
  const prompt = buildConfirmationPrompt({
    plan: firstPage,
    snapshot: snapshotDetail,
    backup: backupDetail,
    scopePaths,
    flagged,
    other,
    totalFlagged,
    totalOther,
    stoppedAtPageCap,
    readEntries,
    code,
  })
  const typed = await ask(prompt)
  if (signal?.aborted) {
    throw abortError()
  }
  if (typed !== code) {
    return { status: "declined", backup: backupDetail }
  }
  const confirmation = mintRestoreConfirmation({
    cwd: request.cwd,
    snapshot: firstPage.snapshot.id,
    ...(scopePaths === undefined ? {} : { paths: scopePaths }),
    currentTree: firstPage.current_tree,
    resultTree: firstPage.result_tree,
    backup: backupDetail.id,
  })
  return {
    status: "confirmed",
    confirmation,
    backup: backupDetail,
    plan: firstPage,
  }
}
