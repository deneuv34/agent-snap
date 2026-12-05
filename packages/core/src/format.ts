import type {
  SnapDiff,
  SnapDiffFile,
  SnapDiffPage,
  SnapOrigin,
  SnapRestoreEntry,
  SnapRestorePlan,
  SnapRestorePlanOptions,
  SnapRetentionNamespace,
  SnapRetentionReport,
  SnapSnapshot,
  SnapSnapshotDetail,
} from "./types.js"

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

export function formatCreated(snap: SnapSnapshot): string {
  const reused = snap.reused === true ? " (working tree unchanged — reused previous snapshot)" : ""
  const changed = snap.changed_files && snap.changed_files.length > 0 ? `\nchanged files:\n${snap.changed_files.map((f) => `  ${quoteName(f)}`).join("\n")}` : ""
  return `Snapshot ${snap.id} created${reused}\ncommit: ${snap.commit}\nreason: ${quoteName(snap.reason)}${changed}`
}

export function formatList(items: SnapSnapshot[]): string {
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

export function formatDetail(snap: SnapSnapshotDetail): string {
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

export function formatDiff(diff: SnapDiff): string {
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

export function formatRestorePlan(plan: SnapRestorePlan, lastLine = "This plan changed nothing. This release cannot apply a restore."): string {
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
  return `${out}\n${lastLine}`
}

function formatRetentionNamespace(entry: SnapRetentionNamespace): string {
  const worktree = entry.worktree === undefined ? "none" : quoteName(entry.worktree)
  const stamps = [entry.oldest === undefined ? "" : `  oldest: ${entry.oldest.id} ${entry.oldest.created_at}\n`, entry.newest === undefined ? "" : `  newest: ${entry.newest.id} ${entry.newest.created_at}\n`].join("")
  return `namespace ${entry.namespace}${entry.current ? " (current)" : ""}\n  worktree: ${worktree}\n  refs: ${entry.refs}, snapshots: ${entry.snapshots}, broken: ${entry.broken}\n${stamps}  latest: ${entry.latest}\n  digest: ${entry.digest}\n`
}

export function formatRetentionReport(report: SnapRetentionReport): string {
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

export function restorePlanOptions(paths: string[] | undefined, offset: number | undefined, currentTree: string | undefined): SnapRestorePlanOptions {
  const options: SnapRestorePlanOptions = {}
  if (paths !== undefined) options.paths = paths
  if (offset !== undefined) options.offset = offset
  if (currentTree !== undefined) options.currentTree = currentTree
  return options
}

export function diffPage(offset: number | undefined, maxPatchBytes: number | undefined): SnapDiffPage {
  const page: SnapDiffPage = {}
  if (offset !== undefined) page.offset = offset
  if (maxPatchBytes !== undefined) page.maxPatchBytes = maxPatchBytes
  return page
}
