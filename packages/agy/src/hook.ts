import type { SnapLike } from "@agent-snap/core"
import { HOST } from "./tools.js"

export type HookReason = "session-start" | "agent-stop"

export type HookPlan =
  | { kind: "create"; cwd: string; reason: HookReason; stdout: string }
  | { kind: "ignore"; stdout: string }
  | { kind: "reject"; detail: string; stdout: string }

export interface HookDeps {
  client: SnapLike
  log: (message: string) => void
  write: (line: string) => void
}

const DEFAULT_STDOUT = "{}"
const STOP_STDOUT = '{"decision":"allow"}'

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err))

function resolveCwd(input: Record<string, unknown>): string | undefined {
  if (typeof input.cwd === "string" && input.cwd.trim() !== "") return input.cwd
  if (Array.isArray(input.workspacePaths)) {
    for (const path of input.workspacePaths) {
      if (typeof path === "string" && path.trim() !== "") return path
    }
  }
  return undefined
}

export function planHook(raw: string): HookPlan {
  let input: unknown
  try {
    input = JSON.parse(raw)
  } catch {
    return { kind: "reject", detail: "hook input is not valid JSON", stdout: DEFAULT_STDOUT }
  }
  if (!isObject(input)) {
    return { kind: "reject", detail: "hook input is not a JSON object", stdout: DEFAULT_STDOUT }
  }
  const event = input.hookEventName
  if (typeof event !== "string") {
    return { kind: "reject", detail: "hook input is missing hookEventName", stdout: DEFAULT_STDOUT }
  }
  const stdout = event === "Stop" ? STOP_STDOUT : DEFAULT_STDOUT
  if (event !== "SessionStart" && event !== "Stop") {
    return { kind: "ignore", stdout }
  }
  const cwd = resolveCwd(input)
  if (cwd === undefined) {
    return { kind: "reject", detail: "hook input is missing cwd", stdout }
  }
  return { kind: "create", cwd, reason: event === "SessionStart" ? "session-start" : "agent-stop", stdout }
}

export async function runHook(raw: string, deps: HookDeps): Promise<void> {
  const plan = planHook(raw)
  switch (plan.kind) {
    case "create":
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
      break
    case "reject":
      deps.log(`agent-snap: ${plan.detail}`)
      break
    case "ignore":
      break
    default: {
      const _exhaustive: never = plan
      void _exhaustive
    }
  }
  deps.write(plan.stdout)
}
