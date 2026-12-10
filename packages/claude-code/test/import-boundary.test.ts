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

test("no module in packages/claude-code/src imports confirmRestore or calls .restore(", () => {
  assert.match('import { confirmRestore } from "@agent-snap/core"', FORBIDDEN_CONFIRM_IMPORT)
  assert.match("client.restore(confirmation)", FORBIDDEN_RESTORE_CALL)
  assert.match('client["restore"](confirmation)', FORBIDDEN_RESTORE_CALL)

  const files = collectTsFiles(srcRoot)
  assert.ok(files.length > 0, `expected source files in ${srcRoot}`)
  for (const file of files) {
    const rel = relative(srcRoot, file).replace(/\\/g, "/")
    const source = readFileSync(file, "utf8")
    assert.doesNotMatch(source, FORBIDDEN_CONFIRM_IMPORT, `${rel} must not import or reference confirmRestore`)
    assert.doesNotMatch(source, FORBIDDEN_RESTORE_CALL, `${rel} must not call .restore(`)
  }
})
