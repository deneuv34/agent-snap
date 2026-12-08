import { appendFileSync } from "node:fs"
import { spawn } from "node:child_process"

const mode = process.env.FAKE_RESTORE_MODE ?? "reply"
const logFile = process.env.FAKE_RESTORE_LOG
const reply = process.env.FAKE_RESTORE_REPLY ?? ""
const holdMs = Number(process.env.FAKE_RESTORE_HOLD_MS ?? "0")

const record = (obj) => {
  if (logFile) appendFileSync(logFile, JSON.stringify(obj) + "\n")
}

record({ event: "argv", args: process.argv.slice(2) })

if (mode === "old") {
  process.stderr.write("usage: agent-snap serve\n")
  process.exit(2)
}

let request = null

function answer() {
  const line = mode === "raw" ? reply : JSON.stringify({ id: request.id, ...JSON.parse(reply) })
  process.stdout.write(line + "\n", () => process.exit(0))
}

// A cancel can overtake the request line, as it can in the real core, so the
// held modes act once both the request and the signal have arrived.
let terminated = false

function onBoth() {
  if (request === null || !terminated) return
  if (mode === "hold") answer()
  if (mode === "hold-result") setTimeout(answer, holdMs)
}

process.on("SIGTERM", () => {
  record({ event: "sigterm" })
  if (mode === "ping-hold") process.exit(0)
  terminated = true
  onBoth()
})

function onLine(line) {
  const req = JSON.parse(line)
  record({ event: "request", method: req.method, params: req.params ?? null })
  if (req.method === "ping") {
    if (mode === "ping-hold") return
    process.stdout.write(JSON.stringify({ id: req.id, result: { status: "ok", version: "fake", restore: "supported" } }) + "\n")
    return
  }
  request = req
  if (mode === "silent-exit") process.exit(0)
  if (mode === "linger") {
    const sleeper = spawn("sleep", ["30"], { stdio: "ignore" })
    record({ event: "sleeper", pid: sleeper.pid })
    sleeper.unref()
  }
  if (mode === "reply" || mode === "raw" || mode === "linger") answer()
  onBoth()
}

let unread = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  unread += chunk
  for (let end = unread.indexOf("\n"); end !== -1; end = unread.indexOf("\n")) {
    const line = unread.slice(0, end)
    unread = unread.slice(end + 1)
    if (line.trim().length > 0) onLine(line)
  }
})
setInterval(() => {}, 10_000)
