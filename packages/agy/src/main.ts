import { SnapClient } from "@agent-snap/core"
import { runHook } from "./hook.js"
import { createMcpServer, MAX_LINE_BYTES, splitLines } from "./mcp.js"

const log = (message: string) => process.stderr.write(`${message}\n`)
const write = (line: string) => process.stdout.write(`${line}\n`)

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
  }
  return Buffer.concat(chunks).toString("utf8")
}

function serveMcp(): void {
  const server = createMcpServer({
    client: SnapClient.fromEnv(),
    cwd: process.cwd(),
    write,
  })
  const shutdown = () => {
    server
      .close()
      .catch((err: unknown) => log(`agent-snap: cleanup failed: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => process.exit(0))
  }
  const lines = splitLines(MAX_LINE_BYTES, (line) => server.receive(line), () => server.refuseLongLine())
  process.stdin.on("data", (chunk: Buffer) => lines.push(chunk)).on("end", () => {
    lines.end()
    shutdown()
  })
  process.stdout.on("error", shutdown)
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)
}

const mode = process.argv[2]
if (mode === "hook") {
  await runHook(await readStdin(), { client: SnapClient.fromEnv(), log, write })
} else if (mode === "mcp") {
  serveMcp()
} else {
  log("usage: agent-snap-agy hook|mcp")
  process.exitCode = 1
}
