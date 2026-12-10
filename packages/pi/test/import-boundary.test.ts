import { test } from "node:test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

const srcRoot = fileURLToPath(new URL("../src", import.meta.url))
const FORBIDDEN_CONFIRM_IMPORT = /\bconfirmRestore\b/
const FORBIDDEN_RESTORE_CALL = /(?:\.\s*restore|\?\.\s*restore|\[\s*["'`]restore["'`]\s*\])\s*\(/

function collectTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(full))
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      out.push(full)
    }
  }
  return out.sort()
}

test("only packages/pi/src/restore.ts imports confirmRestore or calls SnapClient.restore", () => {
  const files = collectTsFiles(srcRoot)
  assert.ok(files.length >= 2, `expected source files in ${srcRoot}`)

  const byRel = new Map(files.map((file) => [relative(srcRoot, file).replace(/\\/g, "/"), readFileSync(file, "utf8")]))
  const restoreSource = byRel.get("restore.ts")
  assert.ok(restoreSource !== undefined, "packages/pi/src/restore.ts must exist")
  assert.match(restoreSource, FORBIDDEN_CONFIRM_IMPORT, "restore.ts must be the module that imports confirmRestore")
  assert.match(restoreSource, FORBIDDEN_RESTORE_CALL, "restore.ts must be the module that calls .restore(")

  for (const [rel, source] of byRel) {
    if (rel === "restore.ts") continue
    assert.doesNotMatch(source, FORBIDDEN_CONFIRM_IMPORT, `${rel} must not import or reference confirmRestore`)
    assert.doesNotMatch(source, FORBIDDEN_RESTORE_CALL, `${rel} must not call .restore(`)
  }
})
