import { fileURLToPath } from "node:url"
import type { SnapLike } from "@agent-snap/core"
import { checkArguments, TOOLS } from "./tools.js"

export const PLUGIN_VERSION = "0.1.0"

export const MAX_LINE_BYTES = 4 * 1024 * 1024

const DEFAULT_ROOTS_TIMEOUT_MS = 5000

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]

const TOOL_LIST = TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))

type RequestId = string | number

type RootsState =
  | { kind: "unsupported" }
  | { kind: "idle"; dir: string | undefined }
  | {
      kind: "pending"
      requestId: string
      dir: string | undefined
      promise: Promise<string | undefined>
      resolve: (dir: string | undefined) => void
      timer: ReturnType<typeof setTimeout>
    }

export interface McpServerDeps {
  client: SnapLike
  cwd: string
  write: (line: string) => void
  rootsTimeoutMs?: number
}

export interface McpServer {
  receive(line: string): void
  refuseLongLine(): void
  close(): Promise<void>
}

export interface LineSplitter {
  push(chunk: Uint8Array): void
  end(): void
}

export function splitLines(maxBytes: number, onLine: (line: string) => void, onLongLine: () => void): LineSplitter {
  let held: Buffer[] = []
  let heldBytes = 0
  let skipping = false
  const take = (piece: Uint8Array, ended: boolean) => {
    if (skipping) {
      skipping = !ended
      return
    }
    if (heldBytes + piece.length > maxBytes) {
      held = []
      heldBytes = 0
      skipping = !ended
      return onLongLine()
    }
    if (!ended) {
      held.push(Buffer.from(piece))
      heldBytes += piece.length
      return
    }
    const line = Buffer.concat([...held, piece]).toString("utf8")
    held = []
    heldBytes = 0
    onLine(line)
  }
  return {
    push(chunk) {
      let start = 0
      for (let end = chunk.indexOf(0x0a, start); end !== -1; end = chunk.indexOf(0x0a, start)) {
        take(chunk.subarray(start, end), true)
        start = end + 1
      }
      if (start < chunk.length) take(chunk.subarray(start), false)
    },
    end() {
      if (heldBytes > 0) take(new Uint8Array(0), true)
    },
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err))

function extractFirstFileRoot(result: unknown): string | undefined {
  if (!isObject(result) || !Array.isArray(result.roots)) return undefined
  for (const entry of result.roots) {
    if (!isObject(entry) || typeof entry.uri !== "string") continue
    try {
      const url = new URL(entry.uri)
      if (url.protocol !== "file:") continue
      const path = fileURLToPath(url)
      if (path.trim() !== "") return path
    } catch {
      continue
    }
  }
  return undefined
}

export function createMcpServer(deps: McpServerDeps): McpServer {
  const inflight = new Map<RequestId, AbortController>()
  const rootsTimeoutMs = deps.rootsTimeoutMs ?? DEFAULT_ROOTS_TIMEOUT_MS
  let roots: RootsState = { kind: "unsupported" }
  let rootsSeq = 0
  let closing: Promise<void> | null = null

  const send = (message: Record<string, unknown>) => deps.write(JSON.stringify({ jsonrpc: "2.0", ...message }))
  const reply = (id: RequestId, result: unknown) => send({ id, result })
  const fail = (id: RequestId | null, code: number, message: string) => send({ id, error: { code, message } })
  const toolResult = (id: RequestId, text: string, isError: boolean) =>
    reply(id, isError ? { isError: true, content: [{ type: "text", text }] } : { content: [{ type: "text", text }] })

  const refreshRoots = () => {
    if (roots.kind === "unsupported" || closing !== null) return
    const prev = roots
    if (prev.kind === "pending") clearTimeout(prev.timer)
    const requestId = `agent-snap-roots-${++rootsSeq}`
    let resolve!: (dir: string | undefined) => void
    const promise = new Promise<string | undefined>((res) => {
      resolve = res
    })
    if (prev.kind === "pending") void promise.then(prev.resolve)
    const timer = setTimeout(() => {
      if (roots.kind !== "pending" || roots.requestId !== requestId) return
      const fallback = roots.dir
      const finish = roots.resolve
      roots = { kind: "idle", dir: fallback }
      finish(fallback)
    }, rootsTimeoutMs)
    timer.unref()
    roots = { kind: "pending", requestId, dir: prev.dir, promise, resolve, timer }
    send({ id: requestId, method: "roots/list", params: {} })
  }

  const handleRootsResponse = (message: Record<string, unknown>) => {
    if (roots.kind !== "pending") return
    clearTimeout(roots.timer)
    const dir = "error" in message ? roots.dir : extractFirstFileRoot(message.result)
    const finish = roots.resolve
    roots = { kind: "idle", dir }
    finish(dir)
  }

  const waitForRoots = (pending: Promise<string | undefined>, signal: AbortSignal): Promise<string> => {
    if (signal.aborted) return Promise.resolve(deps.cwd)
    return new Promise<string>((resolve) => {
      const onAbort = () => resolve(deps.cwd)
      signal.addEventListener("abort", onAbort, { once: true })
      pending.then((dir) => {
        signal.removeEventListener("abort", onAbort)
        resolve(dir ?? deps.cwd)
      })
    })
  }

  const callTool = async (id: RequestId, params: unknown): Promise<void> => {
    const { name, arguments: raw } = isObject(params) ? params : {}
    const tool = TOOLS.find((candidate) => candidate.name === name)
    if (tool === undefined) return fail(id, -32602, `unknown tool: ${String(name)}`)
    if (closing !== null) return toolResult(id, "agent-snap MCP server is closing", true)
    const checked = checkArguments(tool.inputSchema, raw)
    if ("error" in checked) return toolResult(id, checked.error, true)
    const { cwd, ...args } = checked.args
    const controller = new AbortController()
    inflight.set(id, controller)
    try {
      let targetCwd: string
      if (typeof cwd === "string") {
        targetCwd = cwd
      } else {
        switch (roots.kind) {
          case "unsupported":
            targetCwd = deps.cwd
            break
          case "idle":
            targetCwd = roots.dir ?? deps.cwd
            break
          case "pending":
            targetCwd = await waitForRoots(roots.promise, controller.signal)
            break
          default: {
            const _exhaustive: never = roots
            targetCwd = _exhaustive
          }
        }
      }
      if (controller.signal.aborted || closing !== null) return
      const text = await tool.run(deps.client, targetCwd, args, controller.signal)
      if (!controller.signal.aborted) toolResult(id, text, false)
    } catch (err) {
      if (!controller.signal.aborted) toolResult(id, errorMessage(err), true)
    } finally {
      if (inflight.get(id) === controller) inflight.delete(id)
    }
  }

  const initialize = (params: unknown) => {
    if (isObject(params) && isObject(params.capabilities) && isObject(params.capabilities.roots) && roots.kind === "unsupported") {
      roots = { kind: "idle", dir: undefined }
    }
    const requested = isObject(params) ? params.protocolVersion : undefined
    const protocolVersion = typeof requested === "string" && PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0]
    return { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "agent-snap", version: PLUGIN_VERSION } }
  }

  return {
    receive(line) {
      if (line.trim() === "") return
      let message: unknown
      try {
        message = JSON.parse(line)
      } catch {
        return fail(null, -32700, "parse error")
      }
      if (!isObject(message)) return fail(null, -32600, "invalid request")
      const { id, method, params } = message
      const requestId = typeof id === "string" || typeof id === "number" ? id : undefined
      if (typeof method !== "string") {
        if ("result" in message || "error" in message) {
          if (roots.kind === "pending" && requestId === roots.requestId) handleRootsResponse(message)
          return
        }
        if (requestId !== undefined) fail(requestId, -32600, "invalid request")
        return
      }
      if (requestId === undefined) {
        if (method === "notifications/cancelled" && isObject(params)) {
          const target = params.requestId
          if (typeof target === "string" || typeof target === "number") inflight.get(target)?.abort()
        } else if (method === "notifications/initialized" || method === "notifications/roots/list_changed") {
          refreshRoots()
        }
        return
      }
      if (method === "initialize") return reply(requestId, initialize(params))
      if (method === "ping") return reply(requestId, {})
      if (method === "tools/list") return reply(requestId, { tools: TOOL_LIST })
      if (method === "tools/call") return void callTool(requestId, params)
      fail(requestId, -32601, `method not found: ${method}`)
    },
    refuseLongLine() {
      fail(null, -32600, `request line exceeds ${MAX_LINE_BYTES} bytes`)
    },
    close() {
      closing ??= (async () => {
        for (const controller of inflight.values()) controller.abort()
        if (roots.kind === "pending") {
          clearTimeout(roots.timer)
          const finish = roots.resolve
          roots = { kind: "idle", dir: roots.dir }
          finish(undefined)
        }
        await deps.client.close()
      })()
      return closing
    },
  }
}
