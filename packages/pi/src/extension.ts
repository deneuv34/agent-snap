import { Type } from "@earendil-works/pi-ai"
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent"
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
  SnapClient,
  type SnapLike,
} from "@agent-snap/core"
import { formatPiRestorePlanLastLine, registerRestoreCommand } from "./restore.js"

const IDLE_COALESCE_MS = 1500
const HOST = "pi"
const OMP_HOST = "omp"

type OmpRuntimeAPI = ExtensionAPI & {
  readonly typebox?: unknown
  readonly arktype?: unknown
  setLabel?: (label: string) => void
}

function isOmpRuntime(pi: ExtensionAPI): pi is OmpRuntimeAPI {
  const candidate = pi as OmpRuntimeAPI
  return (
    typeof candidate.typebox === "object" &&
    candidate.typebox !== null &&
    typeof candidate.arktype === "object" &&
    candidate.arktype !== null
  )
}

export interface AgentSnapExtensionDeps {
  client: SnapLike
  restoreClient?: SnapClient
  coalesceDelayMs?: number
  log?: (message: string) => void
}

export function createAgentSnapExtension(deps: AgentSnapExtensionDeps): (pi: ExtensionAPI) => void {
  const client = deps.client
  const restoreClient = deps.restoreClient
  const log = deps.log ?? (() => {})
  const scheduler = createCoalescedScheduler(deps.coalesceDelayMs ?? IDLE_COALESCE_MS)
  const baselines = new Set<Promise<void>>()
  let host = HOST

  const trackBaseline = (promise: Promise<void>) => {
    baselines.add(promise)
    void promise.finally(() => baselines.delete(promise))
  }

  const baseline = async (cwd: string) => {
    try {
      const snap = await client.create(cwd, "session-start", undefined, { source: "session-start", host })
      log(`agent-snap: baseline snapshot ${snap.id}`)
    } catch (err) {
      log(`agent-snap: baseline snapshot failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const createTool = defineTool({
    name: "agent_snap_create",
    label: "Agent Snap: Create snapshot",
    description:
      "Create a snapshot of the current git working tree, stored in hidden refs (refs/agent-snapshots/...). HEAD and the index are never touched. Unchanged trees reuse the previous snapshot.",
    promptSnippet: "agent_snap_create(reason?, cwd?) - snapshot the git working tree without touching HEAD or the index",
    parameters: Type.Object({
      reason: Type.Optional(Type.String({ description: "Why the snapshot is being taken" })),
      cwd: Type.Optional(Type.String({ description: "Repository directory; defaults to the session directory" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const cwd = params.cwd ?? ctx.cwd
      const snap = await client.create(cwd, params.reason ?? "manual", undefined, { source: "tool", host })
      return {
        content: [{ type: "text", text: formatCreated(snap) }],
        details: { snapshot: snap },
      }
    },
  })

  const listTool = defineTool({
    name: "agent_snap_list",
    label: "Agent Snap: List snapshots",
    description: "List agent-snap snapshots for a repository, newest first.",
    promptSnippet: "agent_snap_list(cwd?, limit?) - list agent-snap snapshots for the git working tree",
    parameters: Type.Object({
      cwd: Type.Optional(Type.String({ description: "Repository directory; defaults to the session directory" })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: "Maximum number of snapshots to return" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const cwd = params.cwd ?? ctx.cwd
      const snapshots = await client.list(cwd, params.limit ?? 20)
      return {
        content: [{ type: "text", text: formatList(snapshots) }],
        details: { snapshots },
      }
    },
  })

  const getTool = defineTool({
    name: "agent_snap_get",
    label: "Agent Snap: Describe snapshot",
    description:
      "Describe one agent-snap snapshot by id: its commit, tree, parent, and the files changed since its parent. Read-only. Snapshot ids come from agent_snap_list or agent_snap_create.",
    promptSnippet: "agent_snap_get(id, cwd?) - describe one agent-snap snapshot: commit, tree, parent, changed files",
    parameters: Type.Object({
      id: Type.String({ description: "Snapshot id from agent_snap_list or agent_snap_create" }),
      cwd: Type.Optional(Type.String({ description: "Repository directory; defaults to the session directory" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const cwd = params.cwd ?? ctx.cwd
      const snapshot = await client.get(cwd, params.id, signal)
      return {
        content: [{ type: "text", text: formatDetail(snapshot) }],
        details: { snapshot },
      }
    },
  })

  const diffTool = defineTool({
    name: "agent_snap_diff",
    label: "Agent Snap: Diff snapshots",
    description:
      "Show what changed between two agent-snap snapshots as Git hunks. Read-only. Snapshot ids come from agent_snap_list. Large diffs are paged: pass the offset the output names. Cite findings by path and hunk header.",
    promptSnippet: "agent_snap_diff(from, to, offset?, max_patch_bytes?, cwd?) - show what changed between two agent-snap snapshots as Git hunks",
    parameters: Type.Object({
      from: Type.String({ description: "Snapshot id from agent_snap_list to diff from" }),
      to: Type.String({ description: "Snapshot id from agent_snap_list to diff to" }),
      offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 2147483647, description: "Index of the first file to show; use the offset the previous page named" })),
      max_patch_bytes: Type.Optional(Type.Integer({ minimum: 1024, maximum: 1048576, description: "Patch byte budget for this page, 1024 to 1048576" })),
      cwd: Type.Optional(Type.String({ description: "Repository directory; defaults to the session directory" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const cwd = params.cwd ?? ctx.cwd
      const diff = await client.diff(cwd, params.from, params.to, diffPage(params.offset, params.max_patch_bytes), signal)
      return {
        content: [{ type: "text", text: formatDiff(diff) }],
        details: { diff },
      }
    },
  })

  const restorePlanTool = defineTool({
    name: "agent_snap_restore_plan",
    label: "Agent Snap: Plan restore",
    description:
      "Show what restoring a snapshot would change in the working tree, and what would block it. Read-only: it changes nothing; a person applies a restore in Pi with /agent-snap-restore. Snapshot ids come from agent_snap_list. Large plans are paged: pass the offset and current_tree the output names.",
    promptSnippet: "agent_snap_restore_plan(id, paths?, offset?, current_tree?, cwd?) - show what restoring an agent-snap snapshot would change and what would block it",
    parameters: Type.Object({
      id: Type.String({ description: "Snapshot id from agent_snap_list or agent_snap_create" }),
      paths: Type.Optional(
        Type.Array(Type.String(), { minItems: 1, maxItems: 100, description: "Repository paths to plan, 1 to 100; omit to plan the whole tree" }),
      ),
      offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 2147483647, description: "Index of the first entry to show; use the offset the previous page named" })),
      current_tree: Type.Optional(Type.String({ description: "The current_tree the previous page named; required when offset is above 0" })),
      cwd: Type.Optional(Type.String({ description: "Repository directory; defaults to the session directory" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const cwd = params.cwd ?? ctx.cwd
      const plan = await client.restorePlan(cwd, params.id, restorePlanOptions(params.paths, params.offset, params.current_tree), signal)
      return {
        content: [{ type: "text", text: formatRestorePlan(plan, formatPiRestorePlanLastLine(plan)) }],
        details: { plan },
      }
    },
  })

  const retentionReportTool = defineTool({
    name: "agent_snap_retention_report",
    label: "Agent Snap: Retention report",
    description:
      "List every snapshot namespace in the repository with its worktree, ref counts, oldest and newest snapshot, the state of latest, and a digest. Read-only: it changes nothing. Large reports are paged: pass the offset the output names.",
    promptSnippet: "agent_snap_retention_report(offset?, cwd?) - list every agent-snap snapshot namespace in the repository with its worktree and ref counts",
    parameters: Type.Object({
      offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 2147483647, description: "Index of the first namespace to show; use the offset the previous page named" })),
      cwd: Type.Optional(Type.String({ description: "Repository directory; defaults to the session directory" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const cwd = params.cwd ?? ctx.cwd
      const report = await client.retentionReport(cwd, params.offset, signal)
      return {
        content: [{ type: "text", text: formatRetentionReport(report) }],
        details: { report },
      }
    },
  })

  return function agentSnapExtension(pi: ExtensionAPI): void {
    const omp = isOmpRuntime(pi)
    host = omp ? OMP_HOST : HOST

    pi.on("session_start", async (_event, ctx) => {
      // Barrier: the session does not proceed until the baseline snapshot
      // has completed (failures are logged, never thrown). The promise is
      // also tracked so session_shutdown waits for any in-flight baseline.
      const promise = baseline(ctx.cwd)
      trackBaseline(promise)
      await promise
    })

    if (omp) {
      pi.setLabel?.("Blink (agent-snap)")
      pi.on("agent_end", async (event, ctx) => {
        if ((event as { willContinue?: boolean } | undefined)?.willContinue === true) {
          return
        }
        scheduler.trigger(ctx.cwd, async () => {
          try {
            const snap = await client.create(ctx.cwd, "agent-end", undefined, { source: "agent-end", host })
            log(`agent-snap: agent-end snapshot ${snap.id}`)
          } catch (err) {
            log(`agent-snap: agent-end snapshot failed: ${err instanceof Error ? err.message : String(err)}`)
          }
        })
      })
    } else {
      pi.on("agent_settled", async (_event, ctx) => {
        scheduler.trigger(ctx.cwd, async () => {
          try {
            const snap = await client.create(ctx.cwd, "agent-settled", undefined, { source: "agent-settled", host })
            log(`agent-snap: settled snapshot ${snap.id}`)
          } catch (err) {
            log(`agent-snap: settled snapshot failed: ${err instanceof Error ? err.message : String(err)}`)
          }
        })
      })
    }

    pi.on("session_shutdown", async () => {
      await scheduler.flush()
      scheduler.dispose()
      await Promise.allSettled([...baselines])
      try {
        await client.close()
      } catch (err) {
        log(`agent-snap: shutdown cleanup failed: ${err instanceof Error ? err.message : String(err)}`)
      }
      if (restoreClient !== undefined && restoreClient !== client) {
        try {
          await restoreClient.close()
        } catch (err) {
          log(`agent-snap: restore client shutdown cleanup failed: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
    })

    pi.registerTool(createTool)
    pi.registerTool(listTool)
    pi.registerTool(getTool)
    pi.registerTool(diffTool)
    pi.registerTool(restorePlanTool)
    pi.registerTool(retentionReportTool)

    pi.registerCommand("agent-snap-create", {
      description: "Create an agent-snap snapshot of the working tree (optional reason as argument)",
      handler: async (args, ctx) => {
        const reason = args.trim() || "manual"
        const snap = await client.create(ctx.cwd, reason, undefined, { source: "command", host })
        ctx.ui.notify(`agent-snap: snapshot ${snap.id} created${snap.reused === true ? " (reused)" : ""}`, "info")
      },
    })

    pi.registerCommand("agent-snap-list", {
      description: "List agent-snap snapshots for the working tree",
      handler: async (_args, ctx) => {
        const snapshots = await client.list(ctx.cwd, 20)
        ctx.ui.notify(formatList(snapshots).split("\n").slice(0, 5).join("\n"), "info")
      },
    })

    pi.registerCommand("agent-snap-get", {
      description: "Describe one agent-snap snapshot by id (id as argument)",
      handler: async (args, ctx) => {
        const snapshot = await client.get(ctx.cwd, args.trim())
        ctx.ui.notify(formatDetail(snapshot).split("\n").slice(0, 12).join("\n"), "info")
      },
    })

    pi.registerCommand("agent-snap-diff", {
      description: "Show what changed between two agent-snap snapshots (from and to ids as arguments)",
      handler: async (args, ctx) => {
        const [from, to, ...extra] = args.trim().split(/\s+/)
        if (from === undefined || from === "" || to === undefined || extra.length > 0) {
          ctx.ui.notify("Usage: agent-snap-diff <from> <to>", "warning")
          return
        }
        const diff = await client.diff(ctx.cwd, from, to)
        ctx.ui.notify(formatDiff(diff).split("\n").slice(0, 12).join("\n"), "info")
      },
    })

    registerRestoreCommand(pi, { restoreClient, scheduler, host })
  }
}

/**
 * Default extension factory. Pi loads this as the module default export
 * (see pi.extensions in package.json). The clients are resolved here, at load
 * time, so each load honours the current AGENT_SNAP_BIN environment; restore
 * uses its own SnapClient instance, separate from the SnapLike given to tools
 * and hooks.
 */
export default function agentSnapExtension(pi: ExtensionAPI): void {
  const client = SnapClient.fromEnv()
  const restoreClient = SnapClient.fromEnv()
  return createAgentSnapExtension({
    client,
    restoreClient,
    log: (message) => console.log(message),
  })(pi)
}
