import type { SnapLike } from "@agent-snap/core"
import { HOST } from "./tools.js"

export type HookReason = "session-start" | "agent-stop"

export type HookPlan =
  | { kind: "create"; cwd: string; reason: HookReason }
  | { kind: "ignore" }
  | { kind: "reject"; detail: string }

export interface HookDeps {
  client: SnapLike
  log: (message: string) => void
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err))

export function planHook(raw: string): HookPlan {
  let input: unknown
  try {
    input = JSON.parse(raw)
  } catch {
    return { kind: "reject", detail: "hook input is not valid JSON" }
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { kind: "reject", detail: "hook input is not a JSON object" }
  }
  const { hook_event_name: event, cwd, source } = input as Record<string, unknown>
  if (typeof event !== "string") return { kind: "reject", detail: "hook input is missing hook_event_name" }
  if (typeof cwd !== "string" || cwd.trim() === "") return { kind: "reject", detail: "hook input is missing cwd" }
  if (event === "SessionStart") {
    return source === "compact" ? { kind: "ignore" } : { kind: "create", cwd, reason: "session-start" }
  }
  if (event === "Stop") return { kind: "create", cwd, reason: "agent-stop" }
  return { kind: "ignore" }
}

export async function runHook(raw: string, deps: HookDeps): Promise<void> {
  const plan = planHook(raw)
  if (plan.kind === "reject") {
    deps.log(`agent-snap: ${plan.detail}`)
    return
  }
  if (plan.kind === "ignore") return
  try {
    const snap = await deps.client.create(plan.cwd, plan.reason, undefined, { source: plan.reason, host: HOST })
    deps.log(`agent-snap: ${plan.reason} snapshot ${snap.id}${snap.reused === true ? " (reused)" : ""}`)
  } catch (err) {
    deps.log(`agent-snap: ${plan.reason} snapshot failed: ${errorMessage(err)}`)
  } finally {
    try {
      await deps.client.close()
    } catch (err) {
      deps.log(`agent-snap: cleanup failed: ${errorMessage(err)}`)
    }
  }
}
