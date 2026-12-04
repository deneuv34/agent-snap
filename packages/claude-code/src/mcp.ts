import type { SnapLike } from "@agent-snap/core"
import { checkArguments, TOOLS } from "./tools.js"

export const PLUGIN_VERSION = "0.1.0"

export const MAX_LINE_BYTES = 4 * 1024 * 1024

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]

const TOOL_LIST = TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))

type RequestId = string | number

export interface McpServerDeps {
  client: SnapLike
  cwd: string
  write: (line: string) => void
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

/** Holds at most maxBytes of a line, so a line without an end cannot grow the server's memory. */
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

export function createMcpServer(deps: McpServerDeps): McpServer {
  const inflight = new Map<RequestId, AbortController>()
  let closing: Promise<void> | null = null

  const send = (message: Record<string, unknown>) => deps.write(JSON.stringify({ jsonrpc: "2.0", ...message }))
  const reply = (id: RequestId, result: unknown) => send({ id, result })
  const fail = (id: RequestId | null, code: number, message: string) => send({ id, error: { code, message } })
  const toolResult = (id: RequestId, text: string, isError: boolean) =>
    reply(id, isError ? { isError: true, content: [{ type: "text", text }] } : { content: [{ type: "text", text }] })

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
      const text = await tool.run(deps.client, typeof cwd === "string" ? cwd : deps.cwd, args, controller.signal)
      if (!controller.signal.aborted) toolResult(id, text, false)
    } catch (err) {
      if (!controller.signal.aborted) toolResult(id, errorMessage(err), true)
    } finally {
      if (inflight.get(id) === controller) inflight.delete(id)
    }
  }

  const initialize = (params: unknown) => {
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
        if (requestId !== undefined && !("result" in message) && !("error" in message)) fail(requestId, -32600, "invalid request")
        return
      }
      if (requestId === undefined) {
        if (method === "notifications/cancelled" && isObject(params)) {
          const target = params.requestId
          if (typeof target === "string" || typeof target === "number") inflight.get(target)?.abort()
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
        await deps.client.close()
      })()
      return closing
    },
  }
}
