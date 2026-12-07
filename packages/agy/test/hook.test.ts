import { test } from "node:test"
import assert from "node:assert/strict"
import type { SnapLike, SnapOrigin, SnapSnapshot } from "@agent-snap/core"
import { planHook, runHook } from "../src/hook.js"

const input = (fields: Record<string, unknown>) => JSON.stringify({ conversationId: "c1", ...fields })

function fakeClient(options: { createError?: Error; closeError?: Error; reused?: boolean } = {}) {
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
        reused: options.reused ?? false,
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

test("SessionStart plans a session-start baseline with empty object stdout", () => {
  assert.deepEqual(planHook(input({ hookEventName: "SessionStart", cwd: "/repo", workspacePaths: ["/other"] })), {
    kind: "create",
    cwd: "/repo",
    reason: "session-start",
    stdout: "{}",
  })
})

test("Stop plans an agent-stop snapshot with allow decision stdout", () => {
  assert.deepEqual(
    planHook(input({ hookEventName: "Stop", cwd: "/repo", terminationReason: "NO_TOOL_CALL", continuationActive: false })),
    {
      kind: "create",
      cwd: "/repo",
      reason: "agent-stop",
      stdout: '{"decision":"allow"}',
    },
  )
})

test("cwd falls back to the first non-blank string in workspacePaths", () => {
  assert.deepEqual(planHook(input({ hookEventName: "SessionStart", workspacePaths: ["/ws"] })), {
    kind: "create",
    cwd: "/ws",
    reason: "session-start",
    stdout: "{}",
  })
  assert.deepEqual(planHook(input({ hookEventName: "Stop", cwd: "   ", workspacePaths: [42, "  ", "/ws-two", "/ws-three"] })), {
    kind: "create",
    cwd: "/ws-two",
    reason: "agent-stop",
    stdout: '{"decision":"allow"}',
  })
  assert.deepEqual(planHook(input({ hookEventName: "SessionStart", cwd: 123, workspacePaths: ["/ws-fallback"] })), {
    kind: "create",
    cwd: "/ws-fallback",
    reason: "session-start",
    stdout: "{}",
  })
})

test("unregistered Antigravity events are ignored without requiring cwd", () => {
  for (const event of ["PreToolUse", "PostToolUse", "PreInvocation", "PostInvocation"]) {
    assert.deepEqual(planHook(input({ hookEventName: event, cwd: "/repo" })), { kind: "ignore", stdout: "{}" })
    assert.deepEqual(planHook(input({ hookEventName: event })), { kind: "ignore", stdout: "{}" })
  }
})

test("malformed hook input is rejected without echoing its contents and preserves Stop stdout", () => {
  const cases: Array<[string, string, string]> = [
    ["{not json", "hook input is not valid JSON", "{}"],
    ["[]", "hook input is not a JSON object", "{}"],
    ["null", "hook input is not a JSON object", "{}"],
    [input({ cwd: "/repo" }), "hook input is missing hookEventName", "{}"],
    [input({ hookEventName: 7, cwd: "/repo" }), "hook input is missing hookEventName", "{}"],
    [input({ hookEventName: "SessionStart" }), "hook input is missing cwd", "{}"],
    [input({ hookEventName: "SessionStart", cwd: "   ", workspacePaths: ["", "  ", 9] }), "hook input is missing cwd", "{}"],
    [input({ hookEventName: "Stop" }), "hook input is missing cwd", '{"decision":"allow"}'],
    [input({ hookEventName: "Stop", cwd: "   ", workspacePaths: [] }), "hook input is missing cwd", '{"decision":"allow"}'],
    [input({ hookEventName: "Stop", cwd: 42, workspacePaths: "not-an-array" }), "hook input is missing cwd", '{"decision":"allow"}'],
  ]
  for (const [raw, detail, stdout] of cases) {
    assert.deepEqual(planHook(raw), { kind: "reject", detail, stdout }, raw)
  }
})

test("runHook creates one snapshot with agy origin, writes stdout JSON, and closes the client", async () => {
  const fake = fakeClient()
  const logs: string[] = []
  const out: string[] = []
  await runHook(input({ hookEventName: "SessionStart", cwd: "/repo" }), {
    client: fake.client,
    log: (m) => logs.push(m),
    write: (line) => out.push(line),
  })
  await runHook(input({ hookEventName: "Stop", workspacePaths: ["/repo"] }), {
    client: fake.client,
    log: (m) => logs.push(m),
    write: (line) => out.push(line),
  })
  assert.deepEqual(fake.creates, [
    { cwd: "/repo", reason: "session-start", origin: { source: "session-start", host: "agy" } },
    { cwd: "/repo", reason: "agent-stop", origin: { source: "agent-stop", host: "agy" } },
  ])
  assert.equal(fake.closes(), 2)
  assert.deepEqual(logs, [
    "agent-snap: session-start snapshot 20261028T120000.000000000Z-0123456789ab",
    "agent-snap: agent-stop snapshot 20261028T120000.000000000Z-0123456789ab",
  ])
  assert.deepEqual(out, ["{}", '{"decision":"allow"}'])
})

test("runHook notes reused snapshots in the stderr log", async () => {
  const fake = fakeClient({ reused: true })
  const logs: string[] = []
  const out: string[] = []
  await runHook(input({ hookEventName: "Stop", cwd: "/repo" }), {
    client: fake.client,
    log: (m) => logs.push(m),
    write: (line) => out.push(line),
  })
  assert.deepEqual(logs, ["agent-snap: agent-stop snapshot 20261028T120000.000000000Z-0123456789ab (reused)"])
  assert.deepEqual(out, ['{"decision":"allow"}'])
})

test("runHook logs a failed create, closes the client, and still writes stdout JSON", async () => {
  const fake = fakeClient({ createError: new Error("not a git repository") })
  const logs: string[] = []
  const out: string[] = []
  await runHook(input({ hookEventName: "Stop", cwd: "/tmp" }), {
    client: fake.client,
    log: (m) => logs.push(m),
    write: (line) => out.push(line),
  })
  assert.equal(fake.closes(), 1)
  assert.deepEqual(logs, ["agent-snap: agent-stop snapshot failed: not a git repository"])
  assert.deepEqual(out, ['{"decision":"allow"}'])
})

test("runHook logs a failed close instead of throwing and still writes stdout JSON", async () => {
  const fake = fakeClient({ closeError: new Error("process group survived") })
  const logs: string[] = []
  const out: string[] = []
  await runHook(input({ hookEventName: "SessionStart", cwd: "/repo" }), {
    client: fake.client,
    log: (m) => logs.push(m),
    write: (line) => out.push(line),
  })
  assert.equal(logs.at(-1), "agent-snap: cleanup failed: process group survived")
  assert.deepEqual(out, ["{}"])
})

test("runHook never touches the client for ignored or rejected input and still writes stdout JSON", async () => {
  const cases: Array<[string, string[], string]> = [
    [input({ hookEventName: "PreToolUse", cwd: "/repo" }), [], "{}"],
    ["{not json", ["agent-snap: hook input is not valid JSON"], "{}"],
    [input({ hookEventName: "Stop" }), ["agent-snap: hook input is missing cwd"], '{"decision":"allow"}'],
  ]
  for (const [raw, expectedLogs, expectedOut] of cases) {
    const fake = fakeClient()
    const logs: string[] = []
    const out: string[] = []
    await runHook(raw, {
      client: fake.client,
      log: (m) => logs.push(m),
      write: (line) => out.push(line),
    })
    assert.equal(fake.creates.length, 0)
    assert.equal(fake.closes(), 0)
    assert.deepEqual(logs, expectedLogs)
    assert.deepEqual(out, [expectedOut])
  }
})
