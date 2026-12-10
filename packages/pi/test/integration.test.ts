import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { discoverAndLoadExtensions, type LoadExtensionsResult } from "@earendil-works/pi-coding-agent"

const bin = process.env.AGENT_SNAP_BIN?.trim()

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function git(dir: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Pi Integration Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Pi Integration Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim()
}

test(
  "session_start baselines a real repo through the real binary via the official loader",
  { skip: bin === undefined ? "AGENT_SNAP_BIN not set" : false },
  async () => {
    const repo = mkdtempSync(join(tmpdir(), "agent-snap-pi-it-"))
    git(repo, ["init", "-b", "main"])
    writeFileSync(join(repo, "file.txt"), "initial\n")
    git(repo, ["add", "file.txt"])
    git(repo, ["commit", "-m", "initial"])
    const headBefore = git(repo, ["rev-parse", "HEAD"])

    const previous = process.env.AGENT_SNAP_BIN
    process.env.AGENT_SNAP_BIN = bin
    try {
      const distEntry = fileURLToPath(new URL("../dist/extension.js", import.meta.url))
      const result: LoadExtensionsResult = await discoverAndLoadExtensions([distEntry], repo)
      assert.equal(result.errors.length, 0, JSON.stringify(result.errors))
      const mine = (result.extensions as unknown as Array<{ path: string; handlers: Map<string, Array<(event: unknown, ctx: unknown) => unknown>> }>).filter(
        (extension) => extension.path === distEntry,
      )
      assert.equal(mine.length, 1, "expected the agent-snap extension to load")
      const extension = mine[0] as {
        handlers: Map<string, Array<(event: unknown, ctx: unknown) => unknown>>
      }
      const sessionStart = extension.handlers.get("session_start")?.[0]
      const sessionShutdown = extension.handlers.get("session_shutdown")?.[0]
      assert.ok(sessionStart && sessionShutdown)

      const ctx = { cwd: repo, ui: { notify: () => {} } }
      await sessionStart({ type: "session_start", reason: "startup" }, ctx)

      let refs = ""
      for (let attempt = 0; attempt < 80; attempt += 1) {
        refs = git(repo, ["for-each-ref", "refs/agent-snapshots"])
        if (refs.trim().length > 0) break
        await sleep(50)
      }
      assert.ok(refs.trim().length > 0, "expected hidden snapshot refs after session_start")

      assert.equal(git(repo, ["rev-parse", "HEAD"]), headBefore, "HEAD must not move")

      await sessionShutdown({ type: "session_shutdown", reason: "quit" }, ctx)
    } finally {
      if (previous === undefined) delete process.env.AGENT_SNAP_BIN
      else process.env.AGENT_SNAP_BIN = previous
    }
  },
)

interface LoadedPiToolReply {
  content: Array<{ text: string }>
  details: unknown
}

interface LoadedPiToolDefinition {
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<LoadedPiToolReply>
}

interface LoadedPiTool {
  definition: LoadedPiToolDefinition
}

interface ListedSnapshotEntry {
  id: string
  reason?: string
  source?: string
  host?: string
}

interface ListedSnapshotDetails {
  snapshots: ListedSnapshotEntry[]
}

interface LoadedPiCommand {
  handler: (args: string, ctx: unknown) => Promise<void>
}

interface LoadedPiExtension {
  path: string
  handlers: Map<string, Array<(event: unknown, ctx: unknown) => Promise<void>>>
  tools: Map<string, LoadedPiTool>
  commands: Map<string, LoadedPiCommand>
}

interface PiNotice {
  message: string
  type?: string
}

test(
  "/agent-snap-restore restores a real repo end-to-end through the official loader and real binary",
  { skip: bin === undefined ? "AGENT_SNAP_BIN not set" : process.platform === "win32" ? "restore is refused on Windows" : false },
  async () => {
    const repo = mkdtempSync(join(tmpdir(), "agent-snap-pi-restore-it-"))
    const previous = process.env.AGENT_SNAP_BIN
    process.env.AGENT_SNAP_BIN = bin
    try {
      git(repo, ["init", "-b", "main"])
      writeFileSync(join(repo, "file.txt"), "initial\n")
      git(repo, ["add", "file.txt"])
      git(repo, ["commit", "-m", "initial"])
      const headBefore = git(repo, ["rev-parse", "HEAD"])

      const distEntry = fileURLToPath(new URL("../dist/extension.js", import.meta.url))
      const result: LoadExtensionsResult = await discoverAndLoadExtensions([distEntry], repo)
      assert.equal(result.errors.length, 0, JSON.stringify(result.errors))
      const mine = (result.extensions as unknown as LoadedPiExtension[]).filter((extension) => extension.path === distEntry)
      assert.equal(mine.length, 1, "expected the agent-snap extension to load")
      const extension = mine[0]!

      const sessionStart = extension.handlers.get("session_start")?.[0]
      const sessionShutdown = extension.handlers.get("session_shutdown")?.[0]
      const listTool = extension.tools.get("agent_snap_list")
      const planTool = extension.tools.get("agent_snap_restore_plan")
      const restoreCommand = extension.commands.get("agent-snap-restore")
      assert.ok(sessionStart && sessionShutdown && listTool && planTool && restoreCommand)

      const notices: PiNotice[] = []
      let confirmCode: string | undefined
      let backupFromPrompt: string | undefined
      const ctx = {
        cwd: repo,
        mode: "tui",
        hasUI: true,
        isIdle: () => true,
        ui: {
          notify(message: string, type?: string) {
            notices.push({ message, type })
          },
          async confirm(_title: string, message: string) {
            confirmCode = /^Code: ([0-9a-f]{6})$/m.exec(message)?.[1]
            backupFromPrompt = /^Backup: (\S+)$/m.exec(message)?.[1]
            return true
          },
          async input() {
            return confirmCode
          },
        },
      }

      try {
        await sessionStart({ type: "session_start", reason: "startup" }, ctx)

        const initialList = (await listTool.definition.execute("call-1", {}, undefined, undefined, ctx)).details as ListedSnapshotDetails
        assert.equal(initialList.snapshots.length, 1)
        const baselineId = initialList.snapshots[0]!.id

        writeFileSync(join(repo, "file.txt"), "dirty edit\n")
        writeFileSync(join(repo, "extra.txt"), "untracked\n")

        const planReply = await planTool.definition.execute("call-2", { id: baselineId }, undefined, undefined, ctx)
        assert.equal(
          planReply.content[0]?.text.split("\n").at(-1),
          `This plan changed nothing. A person can apply it in Pi with \`/agent-snap-restore ${baselineId} --all\`.`,
        )

        await restoreCommand.handler(`${baselineId} --all`, ctx)

        assert.ok(confirmCode, "expected 6-hex confirmation code in prompt")
        assert.ok(backupFromPrompt, "expected backup id in prompt")
        assert.equal(notices.length, 1, JSON.stringify(notices))
        assert.equal(notices[0]!.type, "info")
        assert.match(notices[0]!.message, /restore applied/)
        assert.ok(notices[0]!.message.includes(baselineId))
        assert.ok(notices[0]!.message.includes(backupFromPrompt))

        assert.equal(readFileSync(join(repo, "file.txt"), "utf8"), "initial\n")
        assert.equal(existsSync(join(repo, "extra.txt")), false, "untracked file should be removed by whole-tree restore")
        assert.equal(git(repo, ["rev-parse", "HEAD"]), headBefore, "HEAD must not move")

        const afterList = (await listTool.definition.execute("call-3", {}, undefined, undefined, ctx)).details as ListedSnapshotDetails
        const backupSnap = afterList.snapshots.find((snap) => snap.id === backupFromPrompt)
        assert.ok(backupSnap, "expected safety backup in snapshot timeline")
        assert.equal(backupSnap.reason, "restore backup")
        assert.equal(backupSnap.source, "restore-backup")
        assert.equal(backupSnap.host, "pi")
      } finally {
        await sessionShutdown({ type: "session_shutdown", reason: "quit" }, ctx)
      }
    } finally {
      if (previous === undefined) delete process.env.AGENT_SNAP_BIN
      else process.env.AGENT_SNAP_BIN = previous
      rmSync(repo, { recursive: true, force: true })
    }
  },
)
