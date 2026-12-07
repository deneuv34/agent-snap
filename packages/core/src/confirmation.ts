/** The five values a restore is bound to, and the directory it runs in. */
export interface RestoreConfirmation {
  readonly cwd: string
  readonly snapshot: string
  readonly paths?: readonly string[]
  readonly currentTree: string
  readonly resultTree: string
  readonly backup: string
}

const minted = new WeakSet<object>()

export function mintRestoreConfirmation(values: RestoreConfirmation): RestoreConfirmation {
  const { cwd, snapshot, paths, currentTree, resultTree, backup } = values
  const confirmation: RestoreConfirmation =
    paths === undefined
      ? { cwd, snapshot, currentTree, resultTree, backup }
      : { cwd, snapshot, paths: Object.freeze([...paths]), currentTree, resultTree, backup }
  minted.add(Object.freeze(confirmation))
  return confirmation
}

export function spendRestoreConfirmation(value: unknown): value is RestoreConfirmation {
  return typeof value === "object" && value !== null && minted.delete(value)
}
