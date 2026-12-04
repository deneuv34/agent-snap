import type {
  SnapDiff,
  SnapDiffFile,
  SnapDiffPage,
  SnapLike,
  SnapOrigin,
  SnapRestoreEntry,
  SnapRestorePlan,
  SnapRestorePlanOptions,
  SnapRetentionNamespace,
  SnapRetentionReport,
  SnapSnapshot,
  SnapSnapshotDetail,
} from "@agent-snap/core"

export const HOST = "claude-code"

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

const ESCAPES: Record<string, string> = { "\x07": "\\a", "\b": "\\b", "\t": "\\t", "\n": "\\n", "\v": "\\v", "\f": "\\f", "\r": "\\r", '"': '\\"', "\\": "\\\\" }
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029"\\]/

/** Quotes as `git diff` does with core.quotePath=false, plus the Unicode line breaks, so a value cannot start a line of its own. */
function quoteName(name: string): string {
  if (!UNSAFE.test(name)) return name
  let out = '"'
  for (const char of name) {
    const escape = ESCAPES[char]
    if (escape !== undefined) out += escape
    else if (UNSAFE.test(char)) out += Array.from(new TextEncoder().encode(char), (byte) => `\\${byte.toString(8).padStart(3, "0")}`).join("")
    else out += char
  }
  return `${out}"`
}

function formatCreated(snap: SnapSnapshot): string {
  const reused = snap.reused === true ? " (working tree unchanged — reused previous snapshot)" : ""
  const changed = snap.changed_files && snap.changed_files.length > 0 ? `\nchanged files:\n${snap.changed_files.map((f) => `  ${quoteName(f)}`).join("\n")}` : ""
  return `Snapshot ${snap.id} created${reused}\ncommit: ${snap.commit}\nreason: ${quoteName(snap.reason)}${changed}`
}

function formatList(items: SnapSnapshot[]): string {
  if (items.length === 0) return "No snapshots yet"
  return items
    .map((item, index) => {
      const origin = formatOrigin(item)
      return `${index + 1}. ${item.id} — ${quoteName(item.reason)} — ${item.created_at}${origin === "" ? "" : ` — ${origin}`}${item.reused === true ? " (reused)" : ""}`
    })
    .join("\n")
}

function formatOrigin(snap: SnapOrigin): string {
  return [snap.source === undefined ? undefined : quoteName(snap.source), snap.host === undefined ? undefined : `via ${quoteName(snap.host)}`].filter((part) => part !== undefined).join(" ")
}

function formatDetail(snap: SnapSnapshotDetail): string {
  const parent = snap.parent === undefined ? "none" : `${snap.parent} (${snap.parent_id === undefined ? "commit" : `snapshot ${snap.parent_id}`})`
  const heading = snap.changed_files_truncated === true ? `changed files (first ${snap.changed_files.length})` : "changed files"
  const changed = snap.changed_files.length > 0 ? `${heading}:\n${snap.changed_files.map((f) => `  ${quoteName(f)}`).join("\n")}` : `${heading}: none`
  const origin = formatOrigin(snap)
  return `Snapshot ${snap.id}\ncommit: ${snap.commit}\ntree: ${snap.tree}\nreason: ${quoteName(snap.reason)}\n${origin === "" ? "" : `origin: ${origin}\n`}created: ${snap.created_at}\nparent: ${parent}\n${changed}`
}

function formatDiffCounts(file: SnapDiffFile): string {
  return file.patch === "binary" ? "binary" : `+${file.additions} -${file.deletions}`
}

function formatDiffIndexLine(file: SnapDiffFile, number: number): string {
  const rename = file.status === "renamed" ? ` <- ${quoteName(file.old_path ?? "")} (${file.similarity}%)` : ""
  return `${number}  ${file.status}  ${quoteName(file.path)}${rename}  ${formatDiffCounts(file)}\n`
}

function formatDiffPatch(file: SnapDiffFile, number: number): string {
  const lossy = file.lossy === true ? " (non-UTF-8 bytes shown as U+FFFD)" : ""
  let out = `== ${number} ${quoteName(file.path)}${lossy}\n`
  for (const hunk of file.hunks) {
    const section = hunk.section ? ` ${hunk.section}` : ""
    out += `@@ -${hunk.old_start},${hunk.old_lines} +${hunk.new_start},${hunk.new_lines} @@${section}\n${hunk.text}`
  }
  if (file.patch === "truncated") {
    out +=
      file.patch_bytes === undefined
        ? "Patch truncated. The rest of this file is over 1048576 bytes and cannot be shown.\n"
        : `Patch truncated. Call agent_snap_diff with offset ${number - 1} and max_patch_bytes ${file.patch_bytes} to see this file whole.\n`
  }
  return out
}

function formatDiff(diff: SnapDiff): string {
  const { from, to, offset, totals, files } = diff
  let out = `Git evidence: snapshot diff (read-only)\nfrom ${from.id}\nto   ${to.id}\n`
  if (totals.files === 0) {
    out += "No files changed.\n"
  } else {
    const window = files.length === 0 ? `No files at offset ${offset}.` : `Files ${offset + 1}-${offset + files.length} of ${totals.files}.`
    out += `${totals.files} files changed, +${totals.additions} -${totals.deletions}. ${window}\n`
    if (files.length > 0) out += `\n${files.map((file, index) => formatDiffIndexLine(file, offset + index + 1)).join("")}`
    const patches = files.flatMap((file, index) => (file.patch === "full" || file.patch === "truncated" ? [formatDiffPatch(file, offset + index + 1)] : []))
    if (patches.length > 0) out += `\n${patches.join("")}`
    if (diff.next_offset !== undefined) {
      out += `\nHunks from file ${diff.next_offset + 1} on are not shown. Call agent_snap_diff with offset ${diff.next_offset}.\n`
    }
  }
  return `${out}\nCite a finding as \`<path> @@ -a,b +c,d @@\` from this output. Lines not shown here are not evidence.`
}

function formatRestoreEntry(entry: SnapRestoreEntry, number: number): string {
  const flags = [entry.staged === true ? "staged" : "", entry.unstaged === true ? "unstaged" : "", entry.untracked === true ? "untracked" : ""].filter((flag) => flag !== "")
  const flagText = flags.length === 0 ? "" : `  flags: ${flags.join(", ")}`
  const blockerText = entry.blocker === undefined ? "" : `  blocker: ${entry.blocker}`
  return `${number}  ${entry.action}  ${quoteName(entry.path)}${flagText}${blockerText}\n`
}

function formatRestorePlan(plan: SnapRestorePlan): string {
  const { snapshot, paths, totals, entries, offset } = plan
  let out = `Git evidence: restore plan (read-only)\nsnapshot ${snapshot.id}\n`
  out += paths === undefined ? "scope: whole tree\n" : `scope: paths\n${paths.map((path) => `  ${quoteName(path)}\n`).join("")}`
  out += `current_tree ${plan.current_tree}\napplicable: ${plan.applicable ? "yes" : "no"}\n`
  if (plan.blockers.length > 0) out += `repository blockers:\n${plan.blockers.map((blocker) => `  ${blocker}\n`).join("")}`
  if (plan.unmatched.length > 0) out += `unmatched paths:\n${plan.unmatched.map((path) => `  ${quoteName(path)}\n`).join("")}`
  out += `${totals.entries} entries: ${totals.create} create, ${totals.modify} modify, ${totals.type_change} type_change, ${totals.delete} delete. `
  out += `${totals.staged} staged, ${totals.unstaged} unstaged, ${totals.untracked} untracked, ${totals.blocked} blocked.\n`
  if (totals.entries === 0) {
    out += "No entries.\n"
  } else {
    out += entries.length === 0 ? `No entries at offset ${offset}.\n` : `Entries ${offset + 1}-${offset + entries.length} of ${totals.entries}.\n`
    if (entries.length > 0) out += `\n${entries.map((entry, index) => formatRestoreEntry(entry, offset + index + 1)).join("")}`
  }
  if (plan.next_offset !== undefined) {
    const same = paths === undefined ? "the same id" : "the same id and paths"
    out += `\nEntries from ${plan.next_offset + 1} on are not shown. Call agent_snap_restore_plan with ${same}, offset ${plan.next_offset}, and current_tree ${plan.current_tree}.\n`
  }
  return `${out}\nThis plan changed nothing. This release cannot apply a restore.`
}

function formatRetentionNamespace(entry: SnapRetentionNamespace): string {
  const worktree = entry.worktree === undefined ? "none" : quoteName(entry.worktree)
  const stamps = [entry.oldest === undefined ? "" : `  oldest: ${entry.oldest.id} ${entry.oldest.created_at}\n`, entry.newest === undefined ? "" : `  newest: ${entry.newest.id} ${entry.newest.created_at}\n`].join("")
  return `namespace ${entry.namespace}${entry.current ? " (current)" : ""}\n  worktree: ${worktree}\n  refs: ${entry.refs}, snapshots: ${entry.snapshots}, broken: ${entry.broken}\n${stamps}  latest: ${entry.latest}\n  digest: ${entry.digest}\n`
}

function formatRetentionReport(report: SnapRetentionReport): string {
  const { totals, namespaces, offset } = report
  let out = `Git evidence: retention report (read-only)\n${totals.namespaces} namespaces, ${totals.refs} refs, ${totals.other} other refs outside any namespace.\n`
  if (totals.namespaces === 0) {
    out += "No snapshot namespaces.\n"
  } else {
    out += namespaces.length === 0 ? `No namespaces at offset ${offset}.\n` : `Namespaces ${offset + 1}-${offset + namespaces.length} of ${totals.namespaces}.\n`
    if (namespaces.length > 0) out += `\n${namespaces.map(formatRetentionNamespace).join("\n")}`
  }
  if (report.next_offset !== undefined) {
    out += `\nNamespaces from ${report.next_offset + 1} on are not shown. Call agent_snap_retention_report with offset ${report.next_offset}.\n`
  }
  return `${out}\nThis report changed nothing. A person can drop one namespace from their own terminal with \`agent-snap drop <namespace> --digest <digest>\`.`
}

function restorePlanOptions(paths: string[] | undefined, offset: number | undefined, currentTree: string | undefined): SnapRestorePlanOptions {
  const options: SnapRestorePlanOptions = {}
  if (paths !== undefined) options.paths = paths
  if (offset !== undefined) options.offset = offset
  if (currentTree !== undefined) options.currentTree = currentTree
  return options
}

function diffPage(offset: number | undefined, maxPatchBytes: number | undefined): SnapDiffPage {
  const page: SnapDiffPage = {}
  if (offset !== undefined) page.offset = offset
  if (maxPatchBytes !== undefined) page.maxPatchBytes = maxPatchBytes
  return page
}

const cwdProperty = { type: "string", description: "Repository directory; defaults to the project directory" } as const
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

export function checkArguments(schema: InputSchema, raw: unknown): { args: Record<string, unknown> } | { error: string } {
  if (raw !== undefined && (typeof raw !== "object" || raw === null || Array.isArray(raw))) return { error: "arguments must be an object" }
  const args = (raw ?? {}) as Record<string, unknown>
  for (const [key, value] of Object.entries(args)) {
    const property = Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined
    if (property === undefined) return { error: `unknown argument: ${key}` }
    if (property.type === "string" && typeof value !== "string") return { error: `argument must be a string: ${key}` }
    if (property.type === "integer" && !(Number.isInteger(value) && (value as number) >= property.minimum && (value as number) <= property.maximum)) {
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
