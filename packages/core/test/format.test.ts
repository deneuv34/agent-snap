import { test } from "node:test"
import assert from "node:assert/strict"
import { formatRestorePlan, type SnapRestorePlan } from "../src/index.js"

const emptyPlan: SnapRestorePlan = {
  snapshot: { id: "20261029T101500.123456789Z-1a2b3c4d5e6f", commit: "1a2b3c4d5e6f0000000000000000000000000000", tree: "7f3e9b2a00000000000000000000000000000000" },
  current_tree: "7f3e9b2a00000000000000000000000000000000",
  applicable: true,
  blockers: [],
  unmatched: [],
  offset: 0,
  totals: { entries: 0, create: 0, modify: 0, type_change: 0, delete: 0, staged: 0, unstaged: 0, untracked: 0, blocked: 0 },
  entries: [],
}

const body = [
  "Git evidence: restore plan (read-only)",
  "snapshot 20261029T101500.123456789Z-1a2b3c4d5e6f",
  "scope: whole tree",
  "current_tree 7f3e9b2a00000000000000000000000000000000",
  "applicable: yes",
  "0 entries: 0 create, 0 modify, 0 type_change, 0 delete. 0 staged, 0 unstaged, 0 untracked, 0 blocked.",
  "No entries.",
  "",
]

test("the restore plan text ends with the read-only line by default", () => {
  assert.equal(formatRestorePlan(emptyPlan), [...body, "This plan changed nothing. This release cannot apply a restore."].join("\n"))
})

test("a host's last line replaces the read-only line", () => {
  assert.equal(formatRestorePlan(emptyPlan, "Run agent-snap restore in a terminal."), [...body, "Run agent-snap restore in a terminal."].join("\n"))
})
