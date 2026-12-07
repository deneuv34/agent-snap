import {
  diffPage,
  formatCreated,
  formatDetail,
  formatDiff,
  formatList,
  formatRestorePlan,
  formatRetentionReport,
  restorePlanOptions,
  type SnapLike,
} from "@agent-snap/core"

export const HOST = "agy"

const OFFSET_MAX = 2147483647

type Property =
  | { type: "string"; description: string }
  | { type: "integer"; minimum: number; maximum: number; description: string }
  | { type: "array"; items: { type: "string" }; minItems: number; maxItems: number; description: string }

export interface InputSchema {
  type: "object"
  properties: Record<string, Property>
  required?: string[]
  additionalProperties: false
}

export interface Tool<Args = Record<string, unknown>> {
  name: string
  description: string
  inputSchema: InputSchema
  run(client: SnapLike, cwd: string, args: Args, signal: AbortSignal): Promise<string>
}

const cwdProperty = { type: "string", description: "Repository directory; defaults to the workspace root" } as const
const idProperty = { type: "string", description: "Snapshot id from agent_snap_list or agent_snap_create" } as const

const createTool: Tool<{ reason?: string }> = {
  name: "agent_snap_create",
  description:
    "Create a snapshot of the current git working tree, stored in hidden refs (refs/agent-snapshots/...). HEAD and the index are never touched. Unchanged trees reuse the previous snapshot.",
  inputSchema: {
    type: "object",
    properties: { reason: { type: "string", description: "Why the snapshot is being taken" }, cwd: cwdProperty },
    additionalProperties: false,
  },
  run: async (client, cwd, args, signal) => formatCreated(await client.create(cwd, args.reason ?? "manual", signal, { source: "tool", host: HOST })),
}

const listTool: Tool<{ limit?: number }> = {
  name: "agent_snap_list",
  description: "List agent-snap snapshots for a repository, newest first.",
  inputSchema: {
    type: "object",
    properties: { cwd: cwdProperty, limit: { type: "integer", minimum: 1, maximum: 100, description: "Maximum number of snapshots to return" } },
    additionalProperties: false,
  },
  run: async (client, cwd, args, signal) => formatList(await client.list(cwd, args.limit ?? 20, signal)),
}

const getTool: Tool<{ id: string }> = {
  name: "agent_snap_get",
  description:
    "Describe one agent-snap snapshot by id: its commit, tree, parent, and the files changed since its parent. Read-only. Snapshot ids come from agent_snap_list or agent_snap_create.",
  inputSchema: { type: "object", properties: { id: idProperty, cwd: cwdProperty }, required: ["id"], additionalProperties: false },
  run: async (client, cwd, args, signal) => formatDetail(await client.get(cwd, args.id, signal)),
}

const diffTool: Tool<{ from: string; to: string; offset?: number; max_patch_bytes?: number }> = {
  name: "agent_snap_diff",
  description:
    "Show what changed between two agent-snap snapshots as Git hunks. Read-only. Snapshot ids come from agent_snap_list. Large diffs are paged: pass the offset the output names. Cite findings by path and hunk header.",
  inputSchema: {
    type: "object",
    properties: {
      from: { type: "string", description: "Snapshot id from agent_snap_list to diff from" },
      to: { type: "string", description: "Snapshot id from agent_snap_list to diff to" },
      offset: { type: "integer", minimum: 0, maximum: OFFSET_MAX, description: "Index of the first file to show; use the offset the previous page named" },
      max_patch_bytes: { type: "integer", minimum: 1024, maximum: 1048576, description: "Patch byte budget for this page, 1024 to 1048576" },
      cwd: cwdProperty,
    },
    required: ["from", "to"],
    additionalProperties: false,
  },
  run: async (client, cwd, args, signal) => formatDiff(await client.diff(cwd, args.from, args.to, diffPage(args.offset, args.max_patch_bytes), signal)),
}

const restorePlanTool: Tool<{ id: string; paths?: string[]; offset?: number; current_tree?: string }> = {
  name: "agent_snap_restore_plan",
  description:
    "Show what restoring a snapshot would change in the working tree, and what would block it. Read-only: it changes nothing, and this release cannot apply a restore. Snapshot ids come from agent_snap_list. Large plans are paged: pass the offset and current_tree the output names.",
  inputSchema: {
    type: "object",
    properties: {
      id: idProperty,
      paths: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 100, description: "Repository paths to plan, 1 to 100; omit to plan the whole tree" },
      offset: { type: "integer", minimum: 0, maximum: OFFSET_MAX, description: "Index of the first entry to show; use the offset the previous page named" },
      current_tree: { type: "string", description: "The current_tree the previous page named; required when offset is above 0" },
      cwd: cwdProperty,
    },
    required: ["id"],
    additionalProperties: false,
  },
  run: async (client, cwd, args, signal) =>
    formatRestorePlan(await client.restorePlan(cwd, args.id, restorePlanOptions(args.paths, args.offset, args.current_tree), signal)),
}

const retentionReportTool: Tool<{ offset?: number }> = {
  name: "agent_snap_retention_report",
  description:
    "List every snapshot namespace in the repository with its worktree, ref counts, oldest and newest snapshot, the state of latest, and a digest. Read-only: it changes nothing. Large reports are paged: pass the offset the output names.",
  inputSchema: {
    type: "object",
    properties: {
      offset: { type: "integer", minimum: 0, maximum: OFFSET_MAX, description: "Index of the first namespace to show; use the offset the previous page named" },
      cwd: cwdProperty,
    },
    additionalProperties: false,
  },
  run: async (client, cwd, args, signal) => formatRetentionReport(await client.retentionReport(cwd, args.offset, signal)),
}

export const TOOLS: Tool[] = [createTool, listTool, getTool, diffTool, restorePlanTool, retentionReportTool]

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export function checkArguments(schema: InputSchema, raw: unknown): { args: Record<string, unknown> } | { error: string } {
  if (raw !== undefined && !isObject(raw)) return { error: "arguments must be an object" }
  const args = raw ?? {}
  for (const [key, value] of Object.entries(args)) {
    const property = Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined
    if (property === undefined) return { error: `unknown argument: ${key}` }
    if (property.type === "string" && typeof value !== "string") return { error: `argument must be a string: ${key}` }
    if (
      property.type === "integer" &&
      !(typeof value === "number" && Number.isInteger(value) && value >= property.minimum && value <= property.maximum)
    ) {
      return { error: `argument must be an integer between ${property.minimum} and ${property.maximum}: ${key}` }
    }
    if (
      property.type === "array" &&
      !(Array.isArray(value) && value.length >= property.minItems && value.length <= property.maxItems && value.every((item) => typeof item === "string"))
    ) {
      return { error: `argument must be an array of ${property.minItems} to ${property.maxItems} strings: ${key}` }
    }
  }
  const missing = schema.required?.find((key) => !Object.hasOwn(args, key))
  return missing === undefined ? { args } : { error: `missing argument: ${missing}` }
}
