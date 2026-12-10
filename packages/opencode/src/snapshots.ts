import {
  createCoalescedScheduler,
  diffPage,
  formatCreated,
  formatDetail,
  formatDiff,
  formatList,
  formatRestorePlan,
  formatRetentionReport,
  restorePlanOptions,
  type SnapLike,
  type SnapRestorePlan,
} from "@agent-snap/core"

const HOST = "opencode"
const SHELL_SAFE_PATH = /^[A-Za-z0-9._/@+][A-Za-z0-9._/@+-]*$/
const RESTORE_PLAN_PREFIX = "This plan changed nothing. A person can apply it from their own terminal with"

function restorePlanLastLine(plan: SnapRestorePlan): string {
  if (plan.paths === undefined) {
    return `${RESTORE_PLAN_PREFIX} \`agent-snap restore ${plan.snapshot.id} --all\`.`
  }
  if (plan.paths.length > 0 && plan.paths.every((path) => SHELL_SAFE_PATH.test(path))) {
    const flags = plan.paths.map((path) => `--path ${path}`).join(" ")
    return `${RESTORE_PLAN_PREFIX} \`agent-snap restore ${plan.snapshot.id} ${flags}\`.`
  }
  return `${RESTORE_PLAN_PREFIX} \`agent-snap restore ${plan.snapshot.id}\` and one \`--path\` for each scope path listed above.`
}

export const DESCRIPTIONS = {
  create:
    "Create a snapshot of the current git working tree, stored in hidden refs (refs/agent-snapshots/...). HEAD and the index are never touched. Unchanged trees reuse the previous snapshot.",
  list: "List agent-snap snapshots for a repository, newest first.",
  get: "Describe one agent-snap snapshot by id: its commit, tree, parent, and the files changed since its parent. Read-only. Snapshot ids come from agent_snap_list or agent_snap_create.",
  diff: "Show what changed between two agent-snap snapshots as Git hunks. Read-only. Snapshot ids come from agent_snap_list. Large diffs are paged: pass the offset the output names. Cite findings by path and hunk header.",
  restorePlan:
    "Show what restoring a snapshot would change in the working tree, and what would block it. Read-only: it changes nothing; a person applies a restore from their own terminal with agent-snap restore. Snapshot ids come from agent_snap_list. Large plans are paged: pass the offset and current_tree the output names.",
  retentionReport:
    "List every snapshot namespace in the repository with its worktree, ref counts, oldest and newest snapshot, the state of latest, and a digest. Read-only: it changes nothing. Large reports are paged: pass the offset the output names.",
  reason: "Why the snapshot is being taken",
  cwd: "Repository directory; defaults to the session directory",
  limit: "Maximum number of snapshots to return",
  id: "Snapshot id from agent_snap_list or agent_snap_create",
  from: "Snapshot id from agent_snap_list to diff from",
  to: "Snapshot id from agent_snap_list to diff to",
  offset: "Index of the first file to show; use the offset the previous page named",
  maxPatchBytes: "Patch byte budget for this page, 1024 to 1048576",
  restorePaths: "Repository paths to plan, 1 to 100; omit to plan the whole tree",
  restoreOffset: "Index of the first entry to show; use the offset the previous page named",
  currentTree: "The current_tree the previous page named; required when offset is above 0",
  retentionOffset: "Index of the first namespace to show; use the offset the previous page named",
} as const

export const DIFF_BOUNDS = {
  offset: { min: 0, max: 2147483647 },
  maxPatchBytes: { min: 1024, max: 1048576 },
} as const

export const RESTORE_PLAN_BOUNDS = {
  paths: { min: 1, max: 100 },
  offset: { min: 0, max: 2147483647 },
} as const

export const RETENTION_REPORT_BOUNDS = {
  offset: { min: 0, max: 2147483647 },
} as const

export interface AgentSnapDeps {
  client: SnapLike
  coalesceDelayMs?: number
  log?: (message: string) => void
}

export interface DiffArgs {
  from: string
  to: string
  offset?: number
  max_patch_bytes?: number
}

export interface RestorePlanArgs {
  id: string
  paths?: string[]
  offset?: number
  current_tree?: string
}

export interface RetentionReportArgs {
  offset?: number
}

/** Host-neutral session lifecycle and tool operations shared by the OpenCode 1.x and 2.x adapters. */
export interface AgentSnap {
  sessionCreated(sessionID: string, dir: string): void
  sessionIdle(sessionID: string): void
  sessionBusy(sessionID: string): void
  sessionDeleted(sessionID: string): void
  create(cwd: string, reason: string | undefined, signal: AbortSignal): Promise<string>
  list(cwd: string, limit: number | undefined, signal: AbortSignal): Promise<string>
  get(cwd: string, id: string, signal: AbortSignal): Promise<string>
  diff(cwd: string, args: DiffArgs, signal: AbortSignal): Promise<string>
  restorePlan(cwd: string, args: RestorePlanArgs, signal: AbortSignal): Promise<string>
  retentionReport(cwd: string, args: RetentionReportArgs, signal: AbortSignal): Promise<string>
  dispose(): Promise<void>
}

interface SessionState {
  dir: string
  baseline: { controller: AbortController } | null
  idle: { controller: AbortController } | null
}

export function createAgentSnap(deps: AgentSnapDeps): AgentSnap {
  const { client } = deps
  const log = deps.log ?? (() => {})
  const sessions = new Map<string, SessionState>()
  const baselines = new Map<string, Promise<void>>()
  const idle = createCoalescedScheduler(deps.coalesceDelayMs ?? 1500)
  let closing = false

  const baseline = async (dir: string, signal?: AbortSignal): Promise<void> => {
    try {
      const snap = await client.create(dir, "session-start", signal, { source: "session-start", host: HOST })
      log(`baseline snapshot ${snap.id} for ${dir}`)
    } catch (err) {
      if (signal?.aborted) return
      log(`baseline snapshot failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const trackBaseline = (sessionID: string, promise: Promise<void>) => {
    baselines.set(sessionID, promise)
    void promise.finally(() => {
      if (baselines.get(sessionID) === promise) baselines.delete(sessionID)
    })
  }

  const takeIdleSnapshot = async (sessionID: string, dir: string, signal: AbortSignal): Promise<void> => {
    try {
      const snap = await client.create(dir, "session-idle", signal, { source: "session-idle", host: HOST })
      log(`idle snapshot ${snap.id} for ${dir}`)
    } catch (err) {
      if (signal.aborted) {
        log(`idle snapshot cancelled for session ${sessionID}`)
        return
      }
      log(`idle snapshot failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const open = () => {
    if (closing) throw new Error("agent-snap plugin is closing")
  }

  return {
    sessionCreated(sessionID, dir) {
      if (closing) return
      const controller = new AbortController()
      sessions.set(sessionID, { dir, baseline: { controller }, idle: null })
      trackBaseline(sessionID, baseline(dir, controller.signal))
    },
    sessionIdle(sessionID) {
      if (closing) return
      const state = sessions.get(sessionID)
      if (state === undefined) {
        log(`ignoring session.idle for unknown session ${sessionID}`)
        return
      }
      const controller = new AbortController()
      state.idle = { controller }
      idle.trigger(sessionID, () => takeIdleSnapshot(sessionID, state.dir, controller.signal))
    },
    sessionBusy(sessionID) {
      if (closing) return
      const state = sessions.get(sessionID)
      if (state === undefined) return
      idle.cancel(sessionID)
      state.idle?.controller.abort()
    },
    sessionDeleted(sessionID) {
      if (closing) return
      const state = sessions.get(sessionID)
      if (state === undefined) return
      idle.cancel(sessionID)
      state.baseline?.controller.abort()
      state.idle?.controller.abort()
      sessions.delete(sessionID)
    },
    async create(cwd, reason, signal) {
      open()
      return formatCreated(await client.create(cwd, reason ?? "manual", signal, { source: "tool", host: HOST }))
    },
    async list(cwd, limit, signal) {
      open()
      return formatList(await client.list(cwd, limit ?? 20, signal))
    },
    async get(cwd, id, signal) {
      open()
      return formatDetail(await client.get(cwd, id, signal))
    },
    async diff(cwd, args, signal) {
      open()
      return formatDiff(await client.diff(cwd, args.from, args.to, diffPage(args.offset, args.max_patch_bytes), signal))
    },
    async restorePlan(cwd, args, signal) {
      open()
      const plan = await client.restorePlan(cwd, args.id, restorePlanOptions(args.paths, args.offset, args.current_tree), signal)
      return formatRestorePlan(plan, restorePlanLastLine(plan))
    },
    async retentionReport(cwd, args, signal) {
      open()
      return formatRetentionReport(await client.retentionReport(cwd, args.offset, signal))
    },
    async dispose() {
      closing = true
      await idle.flush()
      idle.dispose()
      for (const state of sessions.values()) {
        state.baseline?.controller.abort()
        state.idle?.controller.abort()
      }
      sessions.clear()
      await Promise.allSettled([...baselines.values()])
      await client.close()
    },
  }
}
