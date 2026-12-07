import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath, pathToFileURL } from "node:url"

const bin = process.env.AGENT_SNAP_BIN?.trim()
const skip = bin === undefined ? "AGENT_SNAP_BIN not set" : false
const entry = fileURLToPath(new URL("../dist/main.js", import.meta.url))

function git(dir: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Agy Integration Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Agy Integration Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim()
}

function dirtyRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "agent-snap-agy-it-"))
  git(repo, ["init", "-b", "main"])
  writeFileSync(join(repo, "file.txt"), "initial\n")
  git(repo, ["add", "file.txt"])
  git(repo, ["commit", "-m", "initial"])
  writeFileSync(join(repo, "file.txt"), "changed\n")
  writeFileSync(join(repo, "untracked.txt"), "new\n")
  return repo
}

function repoState(repo: string) {
  return {
    head: git(repo, ["rev-parse", "HEAD"]),
    index: git(repo, ["ls-files", "--stage"]),
    status: git(repo, ["status", "--porcelain"]),
    refs: git(repo, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags"]),
  }
}

function listed(repo: string): Array<{ id: string; reason: string; source?: string; host?: string }> {
  const out = execFileSync(bin as string, ["list", "--cwd", repo], { encoding: "utf8" })
  return (JSON.parse(out) as { snapshots: Array<{ id: string; reason: string; source?: string; host?: string }> }).snapshots
}

function runHookProcess(processCwd: string, input: Record<string, unknown>) {
  return new Promise<{ code: number | null; stdout: string; stderr: string; ms: number }>((resolve) => {
    const started = Date.now()
    const child = spawn(process.execPath, [entry, "hook"], { cwd: processCwd, env: { ...process.env, AGENT_SNAP_BIN: bin } })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (d) => (stdout += d))
    child.stderr.on("data", (d) => (stderr += d))
    child.on("exit", (code) => resolve({ code, stdout, stderr, ms: Date.now() - started }))
    child.stdin.end(JSON.stringify({ conversationId: "it", ...input }))
  })
}

test("SessionStart and Stop hook processes snapshot a dirty repo from a non-repo plugin dir without touching git state", { skip }, async () => {
  const pluginDir = mkdtempSync(join(tmpdir(), "agent-snap-agy-plugin-cwd-"))
  const repo = dirtyRepo()
  try {
    const before = repoState(repo)

    const start = await runHookProcess(pluginDir, { hookEventName: "SessionStart", cwd: repo, workspacePaths: [repo] })
    assert.equal(start.code, 0, start.stderr)
    assert.deepEqual(JSON.parse(start.stdout), {})
    assert.match(start.stderr, /agent-snap: session-start snapshot \S+/)

    writeFileSync(join(repo, "file.txt"), "edited by the agent\n")
    const afterEdit = repoState(repo)
    const stop = await runHookProcess(pluginDir, { hookEventName: "Stop", workspacePaths: [repo], terminationReason: "NO_TOOL_CALL" })
    assert.equal(stop.code, 0, stop.stderr)
    assert.deepEqual(JSON.parse(stop.stdout), { decision: "allow" })
    assert.ok(stop.ms < 15_000, `Stop hook took ${stop.ms}ms`)

    const ignored = await runHookProcess(pluginDir, { hookEventName: "PreToolUse", cwd: repo })
    assert.equal(ignored.code, 0)
    assert.deepEqual(JSON.parse(ignored.stdout), {})
    assert.equal(ignored.stderr, "")

    assert.deepEqual(
      listed(repo).map(({ reason, source, host }) => ({ reason, source, host })),
      [
        { reason: "agent-stop", source: "agent-stop", host: "agy" },
        { reason: "session-start", source: "session-start", host: "agy" },
      ],
    )
    assert.deepEqual(repoState(repo), afterEdit)
    assert.equal(before.head, afterEdit.head)
    assert.equal(before.index, afterEdit.index)
    assert.equal(before.refs, afterEdit.refs)
  } finally {
    rmSync(pluginDir, { recursive: true, force: true })
    rmSync(repo, { recursive: true, force: true })
  }
})

test("a hook outside a git repository logs the failure, prints valid stdout JSON, and exits 0", { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-snap-agy-it-nogit-"))
  try {
    const stop = await runHookProcess(dir, { hookEventName: "Stop", cwd: dir })
    assert.equal(stop.code, 0)
    assert.deepEqual(JSON.parse(stop.stdout), { decision: "allow" })
    assert.match(stop.stderr, /agent-snap: agent-stop snapshot failed: /)

    const start = await runHookProcess(dir, { hookEventName: "SessionStart", cwd: dir })
    assert.equal(start.code, 0)
    assert.deepEqual(JSON.parse(start.stdout), {})
    assert.match(start.stderr, /agent-snap: session-start snapshot failed: /)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the MCP server resolves workspace via roots/list from a non-repo cwd and answers every tool over stdio", { skip }, async () => {
  const pluginDir = mkdtempSync(join(tmpdir(), "agent-snap-agy-mcp-cwd-"))
  const repo = dirtyRepo()
  const repoTwo = dirtyRepo()
  try {
    const before = repoState(repo)
    let activeRoot = repo
    const child = spawn(process.execPath, [entry, "mcp"], { cwd: pluginDir, env: { ...process.env, AGENT_SNAP_BIN: bin } })
    const waiters = new Map<number, (message: Record<string, unknown>) => void>()
    let rootsRequests = 0
    createInterface({ input: child.stdout }).on("line", (line) => {
      const message = JSON.parse(line) as { id?: number | string; method?: string }
      if (message.method === "roots/list" && message.id !== undefined) {
        rootsRequests += 1
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { roots: [{ uri: pathToFileURL(activeRoot).href }] } })}\n`)
        return
      }
      if (typeof message.id === "number") waiters.get(message.id)?.(message as Record<string, unknown>)
    })
    const request = (id: number, method: string, params?: unknown) =>
      new Promise<Record<string, unknown>>((resolve) => {
        waiters.set(id, resolve)
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
      })
    const exited = new Promise<number | null>((resolve) => child.on("exit", resolve))

    const init = (await request(1, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: { roots: { listChanged: true } },
    })) as { result: { protocolVersion: string } }
    assert.equal(init.result.protocolVersion, "2025-11-25")
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`)

    let next = 2
    const tool = async (name: string, args: Record<string, unknown>) => {
      const reply = (await request(next++, "tools/call", { name, arguments: args })) as {
        result: { isError?: boolean; content: Array<{ text: string }> }
      }
      assert.notEqual(reply.result.isError, true, `${name}: ${reply.result.content[0].text}`)
      return reply.result.content[0].text
    }

    assert.match(await tool("agent_snap_create", { reason: "mcp it" }), /^Snapshot \S+ created\ncommit: [0-9a-f]+\nreason: mcp it\nchanged files:/)
    writeFileSync(join(repo, "file.txt"), "edited over mcp\n")
    await tool("agent_snap_create", { reason: "mcp it 2" })
    assert.match(await tool("agent_snap_list", { limit: 5 }), /^1\. \S+ — mcp it 2 — \S+ — tool via agy\n2\. \S+ — mcp it — /)
    const [newest, oldest] = listed(repo)

    assert.match(
      await tool("agent_snap_get", { id: newest.id }),
      new RegExp(`^Snapshot ${newest.id}\ncommit: [0-9a-f]+\ntree: [0-9a-f]+\nreason: mcp it 2\norigin: tool via agy\n`),
    )
    assert.match(await tool("agent_snap_diff", { from: oldest.id, to: newest.id }), /\n1  modified  file\.txt  \+1 -1\n[\s\S]*\n\+edited over mcp\n/)
    assert.match(
      await tool("agent_snap_restore_plan", { id: oldest.id }),
      /\napplicable: yes\n[\s\S]*\n1  modify  file\.txt  flags: unstaged\n\nThis plan changed nothing\. This release cannot apply a restore\.$/,
    )
    assert.match(
      await tool("agent_snap_retention_report", {}),
      /^Git evidence: retention report \(read-only\)\n1 namespaces, \d+ refs, 0 other refs outside any namespace\.\n[\s\S]*\(current\)\n/,
    )

    activeRoot = repoTwo
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/roots/list_changed" })}\n`)
    assert.equal(await tool("agent_snap_list", {}), "No snapshots yet")
    await tool("agent_snap_create", { reason: "second repo" })
    assert.equal(listed(repoTwo).length, 1)
    assert.equal(rootsRequests, 2)

    child.stdin.end()
    assert.equal(await exited, 0)
    assert.deepEqual(repoState(repo), before)
    assert.equal(readFileSync(join(repo, "file.txt"), "utf8"), "edited over mcp\n")
  } finally {
    rmSync(pluginDir, { recursive: true, force: true })
    rmSync(repo, { recursive: true, force: true })
    rmSync(repoTwo, { recursive: true, force: true })
  }
})

test("the MCP server refuses a request line over 4 MiB without holding it and keeps serving", async () => {
  const child = spawn(process.execPath, [entry, "mcp"], { cwd: tmpdir(), env: { ...process.env, AGENT_SNAP_BIN: "agent-snap-not-used" } })
  const replies: string[] = []
  const pinged = new Promise<void>((resolve) =>
    createInterface({ input: child.stdout }).on("line", (line) => {
      replies.push(line)
      if (replies.length === 2) resolve()
    }),
  )
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve))
  const chunk = Buffer.alloc(1024 * 1024, 0x20)
  for (let i = 0; i < 5; i++) child.stdin.write(chunk)
  child.stdin.write(`\n${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" })}\n`)
  await pinged
  assert.deepEqual(
    replies.map((line) => JSON.parse(line)),
    [
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "request line exceeds 4194304 bytes" } },
      { jsonrpc: "2.0", id: 7, result: {} },
    ],
  )
  child.stdin.end()
  assert.equal(await exited, 0)
})

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(
    `the MCP server closes its live transport and exits 0 on ${signal}`,
    { skip: skip || (process.platform === "win32" ? "POSIX signals" : false) },
    async () => {
      const repo = dirtyRepo()
      try {
        const child = spawn(process.execPath, [entry, "mcp"], { cwd: repo, env: { ...process.env, AGENT_SNAP_BIN: bin } })
        const exited = new Promise<number | null>((resolve) => child.on("exit", resolve))
        const created = new Promise<string>((resolve) =>
          createInterface({ input: child.stdout }).once("line", (line) => resolve(line)),
        )
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agent_snap_create" } })}\n`)
        assert.match(await created, /Snapshot \S+ created/)
        child.kill(signal)
        assert.equal(await exited, 0)
      } finally {
        rmSync(repo, { recursive: true, force: true })
      }
    },
  )
}
