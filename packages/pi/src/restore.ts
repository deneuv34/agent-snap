import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent"
import {
  confirmRestore,
  quoteName,
  SnapClient,
  SnapRestoreIncompleteError,
  SnapRestoreOutcomeUnknownError,
  type CoalescedScheduler,
  type ConfirmRestoreScope,
  type SnapRestorePlan,
  type SnapRestoreResult,
  type SnapRestoreResultTotals,
  type SnapRestoreTotals,
} from "@agent-snap/core"

const HOST = "pi"
const SHELL_SAFE_PATH = /^[A-Za-z0-9._/@+][A-Za-z0-9._/@+-]*$/
const MAX_SUMMARY_LIST_LINES = 10

export const RESTORE_TIMEOUT_MS = 10 * 60 * 1000
export const RESTORE_USAGE =
  "Usage: /agent-snap-restore <id> --all | /agent-snap-restore <id> <path>...\n" +
  "Paths containing spaces or tabs cannot be named here; use `agent-snap restore` in a terminal for them."

export interface ParsedRestoreCommandArgs {
  id: string
  scope: ConfirmRestoreScope
}

export interface RestoreCommandDeps {
  restoreClient?: SnapClient
  scheduler: CoalescedScheduler
  host?: string
}

export function formatPiRestorePlanLastLine(plan: SnapRestorePlan): string {
  if (plan.paths === undefined) {
    return `This plan changed nothing. A person can apply it in Pi with \`/agent-snap-restore ${plan.snapshot.id} --all\`.`
  }
  if (plan.paths.length > 0 && plan.paths.every((path) => SHELL_SAFE_PATH.test(path))) {
    return `This plan changed nothing. A person can apply it in Pi with \`/agent-snap-restore ${plan.snapshot.id} ${plan.paths.join(" ")}\`.`
  }
  return `This plan changed nothing. A person can apply it in Pi with \`/agent-snap-restore ${plan.snapshot.id}\` and each scope path listed above (use \`agent-snap restore\` in a terminal for paths with spaces or tabs).`
}

export function parseRestoreCommandArgs(args: string): ParsedRestoreCommandArgs | undefined {
  const trimmed = args.replace(/^[ \t]+|[ \t]+$/g, "")
  if (trimmed.length === 0) return undefined
  const tokens = trimmed.split(/[ \t]+/)
  const id = tokens[0]
  const rest = tokens.slice(1)
  if (id === undefined || id.length === 0 || id.startsWith("-") || rest.length === 0) {
    return undefined
  }
  if (rest.length === 1 && rest[0] === "--all") {
    return { id, scope: { all: true } }
  }
  if (rest.some((token) => token.startsWith("-"))) {
    return undefined
  }
  return { id, scope: { paths: rest } }
}

function formatPlanTotals(totals: SnapRestoreTotals): string {
  return (
    `${totals.entries} entries: ${totals.create} create, ${totals.modify} modify, ` +
    `${totals.type_change} type_change, ${totals.delete} delete. ` +
    `${totals.staged} staged, ${totals.unstaged} unstaged, ${totals.untracked} untracked, ${totals.blocked} blocked.`
  )
}

function formatResultTotals(totals: SnapRestoreResultTotals): string {
  return (
    `${totals.planned} planned: ${totals.at_target} at target, ${totals.at_current} at current, ` +
    `${totals.at_neither} at neither, ${totals.unplanned} unplanned.`
  )
}

function formatPathList(label: string, paths: readonly string[], total: number): string[] {
  if (paths.length === 0 && total === 0) return []
  const shown = paths.slice(0, MAX_SUMMARY_LIST_LINES)
  const lines = [`${label} (${total}):`]
  for (const path of shown) {
    lines.push(`  ${quoteName(path)}`)
  }
  const remaining = total - shown.length
  if (remaining > 0) {
    lines.push(`  ... and ${remaining} more`)
  }
  return lines
}

function formatBlockedNotice(plan: SnapRestorePlan): string {
  const lines = [`agent-snap: restore blocked for snapshot ${plan.snapshot.id}.`]
  if (plan.blockers.length > 0) {
    lines.push(`repository blockers: ${plan.blockers.join(", ")}`)
  }
  if (plan.unmatched.length > 0) {
    lines.push(`unmatched paths: ${plan.unmatched.map(quoteName).join(", ")}`)
  }
  lines.push(formatPlanTotals(plan.totals))
  const blockedEntries = plan.entries.filter((entry) => entry.blocker !== undefined)
  if (blockedEntries.length > 0) {
    const shown = blockedEntries.slice(0, MAX_SUMMARY_LIST_LINES)
    for (const entry of shown) {
      lines.push(`  ${entry.action}  ${quoteName(entry.path)}  blocker: ${entry.blocker}`)
    }
    const remaining = plan.totals.blocked - shown.length
    if (remaining > 0) {
      lines.push(`  ... and ${remaining} more blocked`)
    }
  }
  return lines.join("\n")
}

function formatTooLargeNotice(totals: SnapRestoreTotals): string {
  return [
    "agent-snap: restore plan is too large to review in Pi.",
    formatPlanTotals(totals),
    "Narrow the paths or run `agent-snap restore` in a terminal to review and apply it.",
  ].join("\n")
}

function formatSuccessNotice(result: SnapRestoreResult): string {
  return [
    `agent-snap: restore ${result.outcome} (snapshot ${result.snapshot.id}, backup ${result.backup.id}).`,
    formatResultTotals(result.totals),
    ...formatPathList("at_target", result.at_target, result.totals.at_target),
    ...formatPathList("at_current", result.at_current, result.totals.at_current),
    ...formatPathList("at_neither", result.at_neither, result.totals.at_neither),
    ...formatPathList("unplanned", result.unplanned, result.totals.unplanned),
  ].join("\n")
}

function formatRecoveryNextSteps(result: SnapRestoreResult): string[] {
  if (result.paths === undefined) {
    return [
      `1. Plan toward snapshot ${result.snapshot.id} (--all) with agent_snap_restore_plan or \`agent-snap restore-plan ${result.snapshot.id}\` to finish the move.`,
      `2. Run \`/agent-snap-restore ${result.backup.id} --all\` to restore backup ${result.backup.id} (records its own backup first).`,
    ]
  }
  if (result.paths.length > 0 && result.paths.every((path) => SHELL_SAFE_PATH.test(path))) {
    const piPaths = result.paths.join(" ")
    const cliPaths = result.paths.map((path) => `--path ${path}`).join(" ")
    return [
      `1. Plan toward snapshot ${result.snapshot.id} (${piPaths}) with agent_snap_restore_plan or \`agent-snap restore-plan ${result.snapshot.id} ${cliPaths}\` to finish the move.`,
      `2. Run \`/agent-snap-restore ${result.backup.id} ${piPaths}\` to restore backup ${result.backup.id} (records its own backup first).`,
    ]
  }
  const quotedScope = result.paths.map(quoteName).join(", ")
  return [
    `1. Plan toward snapshot ${result.snapshot.id} with agent_snap_restore_plan or \`agent-snap restore-plan ${result.snapshot.id}\` (scope: ${quotedScope}) to finish the move.`,
    `2. Run \`/agent-snap-restore ${result.backup.id}\` with the same scope paths (or \`agent-snap restore ${result.backup.id}\` in a terminal for paths with spaces or tabs) to restore backup ${result.backup.id} (records its own backup first).`,
  ]
}

function formatIncompleteNotice(result: SnapRestoreResult): string {
  const lines = [
    `agent-snap: restore ${result.outcome} (snapshot ${result.snapshot.id}, backup ${result.backup.id}); files may have changed.`,
    formatResultTotals(result.totals),
    ...formatPathList("at_target", result.at_target, result.totals.at_target),
    ...formatPathList("at_current", result.at_current, result.totals.at_current),
    ...formatPathList("at_neither", result.at_neither, result.totals.at_neither),
    ...formatPathList("unplanned", result.unplanned, result.totals.unplanned),
  ]
  if (result.error !== undefined) {
    // result.error can hold filter output or control bytes; show it only to the
    // person who confirmed, quoted so bytes cannot inject terminal escapes.
    lines.push(`error: ${quoteName(result.error)}`)
  }
  if (result.outcome === "unknown") {
    lines.push(
      "A line-ending rule can cause an unknown outcome when HEAD changed since the snapshot; restore-plan toward the snapshot names any paths that differ.",
    )
  }
  lines.push("Next steps:", ...formatRecoveryNextSteps(result))
  return lines.join("\n")
}

export function createRestoreCommandHandler(
  deps: RestoreCommandDeps,
): (args: string, ctx: ExtensionCommandContext) => Promise<void> {
  const { restoreClient, scheduler } = deps
  const host = deps.host ?? HOST

  return async (args, ctx) => {
    const parsed = parseRestoreCommandArgs(args)
    if (parsed === undefined) {
      ctx.ui.notify(RESTORE_USAGE, "warning")
      return
    }
    if (ctx.mode !== "tui" || ctx.hasUI !== true) {
      ctx.ui.notify("agent-snap: /agent-snap-restore runs only in Pi's interactive terminal UI (tui).", "warning")
      return
    }
    if (typeof ctx.isIdle !== "function" || !ctx.isIdle()) {
      ctx.ui.notify("agent-snap: wait for the agent to finish before running /agent-snap-restore.", "warning")
      return
    }
    if (restoreClient === undefined) {
      ctx.ui.notify("agent-snap: restore is not available in this extension instance.", "warning")
      return
    }

    const paused = scheduler.pause()
    try {
      await paused
      const confirmation = await confirmRestore(
        restoreClient,
        { cwd: ctx.cwd, snapshot: parsed.id, scope: parsed.scope, host },
        async (prompt) => {
          const ok = await ctx.ui.confirm("Confirm restore", prompt)
          if (!ok) return undefined
          return ctx.ui.input("Confirm restore", "Type the 6-character confirmation code")
        },
        { timeoutMs: RESTORE_TIMEOUT_MS },
      )

      switch (confirmation.status) {
        case "unsupported":
          ctx.ui.notify(`agent-snap: restore is not supported: ${confirmation.reason}`, "warning")
          return
        case "too_large_to_review":
          ctx.ui.notify(formatTooLargeNotice(confirmation.totals), "warning")
          return
        case "blocked":
          ctx.ui.notify(formatBlockedNotice(confirmation.plan), "warning")
          return
        case "changed": {
          const backupNote =
            confirmation.backup === undefined ? "" : ` Backup ${confirmation.backup.id} stays in the timeline.`
          ctx.ui.notify(
            `agent-snap: working tree changed before confirmation; nothing was written.${backupNote} Run the command again to review a fresh plan.`,
            "warning",
          )
          return
        }
        case "declined":
          ctx.ui.notify(
            `agent-snap: restore declined; nothing was written. Backup ${confirmation.backup.id} stays in the timeline.`,
            "info",
          )
          return
        case "confirmed": {
          const result = await restoreClient.restore(confirmation.confirmation, { timeoutMs: RESTORE_TIMEOUT_MS })
          ctx.ui.notify(formatSuccessNotice(result), "info")
          return
        }
      }
    } catch (err) {
      if (err instanceof SnapRestoreIncompleteError) {
        ctx.ui.notify(formatIncompleteNotice(err.result), "error")
        return
      }
      if (err instanceof SnapRestoreOutcomeUnknownError) {
        ctx.ui.notify(`agent-snap: ${err.message}`, "error")
        return
      }
      const message = err instanceof Error ? err.message : String(err)
      ctx.ui.notify(`agent-snap: restore failed: ${message}`, "error")
    } finally {
      scheduler.resume()
    }
  }
}

export function registerRestoreCommand(pi: ExtensionAPI, deps: RestoreCommandDeps): void {
  pi.registerCommand("agent-snap-restore", {
    description: "Restore the working tree to a snapshot after confirmation (<id> --all | <id> <path>...)",
    handler: createRestoreCommandHandler(deps),
  })
}
