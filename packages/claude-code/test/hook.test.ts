import { test } from "node:test"
import assert from "node:assert/strict"
import type { SnapLike, SnapOrigin, SnapSnapshot } from "@agent-snap/core"
import { planHook, runHook } from "../src/hook.js"

const input = (fields: Record<string, unknown>) => JSON.stringify({ session_id: "s1", ...fields })

function fakeClient(options: { createError?: Error; closeError?: Error } = {}) {
  const creates: Array<{ cwd: string; reason?: string; origin?: SnapOrigin }> = []
  let closes = 0
  const unexpected = (name: string) => async () => {
    throw new Error(`unexpected ${name}`)
  }
  const client: SnapLike = {
    async create(cwd, reason, _signal, origin) {
      creates.push({ cwd, reason, origin })
      if (options.createError) throw options.createError
      const snap: SnapSnapshot = {
        id: "20261028T120000.000000000Z-0123456789ab",
        commit: "0123456789ab",
        reason: reason ?? "manual",
        created_at: "2026-10-28T12:00:00Z",
        reused: false,
      }
      return snap
    },
    list: unexpected("list"),
    get: unexpected("get"),
    diff: unexpected("diff"),
    restorePlan: unexpected("restorePlan"),
    retentionReport: unexpected("retentionReport"),
    async close() {
      closes += 1
      if (options.closeError) throw options.closeError
    },
  }
  return { client, creates, closes: () => closes }
}

test("SessionStart plans a session-start baseline for every source except compact", () => {
  for (const source of ["startup", "resume", "clear", "fork", undefined]) {
    assert.deepEqual(planHook(input({ hook_event_name: "SessionStart", cwd: "/repo", source })), {
      kind: "create",
      cwd: "/repo",
      reason: "session-start",
    })
  }
  assert.deepEqual(planHook(input({ hook_event_name: "SessionStart", cwd: "/repo", source: "compact" })), { kind: "ignore" })
})

test("Stop plans an agent-stop snapshot whether or not a stop hook is active", () => {
  for (const stop_hook_active of [false, true]) {
    assert.deepEqual(planHook(input({ hook_event_name: "Stop", cwd: "/repo", stop_hook_active })), {
      kind: "create",
      cwd: "/repo",
      reason: "agent-stop",
    })
  }
})

test("unregistered events are ignored", () => {
  for (const event of ["SubagentStop", "UserPromptSubmit", "SessionEnd", "PreToolUse"]) {
    assert.deepEqual(planHook(input({ hook_event_name: event, cwd: "/repo" })), { kind: "ignore" })
  }
})

test("malformed hook input is rejected without echoing its contents", () => {
  const cases: Array<[string, string]> = [
    ["{not json", "hook input is not valid JSON"],
    ["[]", "hook input is not a JSON object"],
    ["null", "hook input is not a JSON object"],
    [input({ cwd: "/repo" }), "hook input is missing hook_event_name"],
    [input({ hook_event_name: "Stop" }), "hook input is missing cwd"],
    [input({ hook_event_name: "Stop", cwd: "   " }), "hook input is missing cwd"],
    [input({ hook_event_name: "Stop", cwd: 42 }), "hook input is missing cwd"],
  ]
  for (const [raw, detail] of cases) {
    assert.deepEqual(planHook(raw), { kind: "reject", detail }, raw)
  }
})

test("runHook creates one snapshot for the planned cwd and reason with the claude-code origin, then closes the client", async () => {
  const fake = fakeClient()
  const logs: string[] = []
  await runHook(input({ hook_event_name: "Stop", cwd: "/repo" }), { client: fake.client, log: (m) => logs.push(m) })
  await runHook(input({ hook_event_name: "SessionStart", cwd: "/repo", source: "resume" }), { client: fake.client, log: (m) => logs.push(m) })
  assert.deepEqual(fake.creates, [
    { cwd: "/repo", reason: "agent-stop", origin: { source: "agent-stop", host: "claude-code" } },
    { cwd: "/repo", reason: "session-start", origin: { source: "session-start", host: "claude-code" } },
  ])
  assert.equal(fake.closes(), 2)
  assert.deepEqual(logs, [
    "agent-snap: agent-stop snapshot 20261028T120000.000000000Z-0123456789ab",
    "agent-snap: session-start snapshot 20261028T120000.000000000Z-0123456789ab",
  ])
})

test("runHook logs a failed create and still closes the client", async () => {
  const fake = fakeClient({ createError: new Error("not a git repository") })
  const logs: string[] = []
  await runHook(input({ hook_event_name: "SessionStart", cwd: "/tmp", source: "startup" }), {
    client: fake.client,
    log: (m) => logs.push(m),
  })
  assert.equal(fake.closes(), 1)
  assert.deepEqual(logs, ["agent-snap: session-start snapshot failed: not a git repository"])
})

test("runHook logs a failed close instead of throwing", async () => {
  const fake = fakeClient({ closeError: new Error("process group survived") })
  const logs: string[] = []
  await runHook(input({ hook_event_name: "Stop", cwd: "/repo" }), { client: fake.client, log: (m) => logs.push(m) })
  assert.equal(logs.at(-1), "agent-snap: cleanup failed: process group survived")
})

test("runHook never touches the client for ignored or rejected input", async () => {
  for (const raw of [input({ hook_event_name: "SessionStart", cwd: "/repo", source: "compact" }), "{not json"]) {
    const fake = fakeClient()
    const logs: string[] = []
    await runHook(raw, { client: fake.client, log: (m) => logs.push(m) })
    assert.equal(fake.creates.length, 0)
    assert.equal(fake.closes(), 0)
  }
  const logs: string[] = []
  await runHook("{not json", { client: fakeClient().client, log: (m) => logs.push(m) })
  assert.deepEqual(logs, ["agent-snap: hook input is not valid JSON"])
})
