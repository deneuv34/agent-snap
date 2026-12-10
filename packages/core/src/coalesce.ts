export interface CoalescedScheduler {
  trigger(key: string, run: () => Promise<void>): void
  cancel(key: string): void
  pause(): Promise<void>
  resume(): void
  flush(): Promise<void>
  dispose(): void
}

interface Entry {
  timer: NodeJS.Timeout
  run: () => Promise<void>
}

/**
 * Keyed trailing-edge debouncer. Bursts of triggers for the same key collapse
 * into a single run once the key has been quiet for `delayMs`. `cancel`
 * drops a pending or held trigger without running it. `pause` synchronously
 * holds pending timers, queued runs, and subsequent triggers (nested calls are
 * counted), and resolves once any already-started run settles; matching
 * `resume` calls schedule one coalesced run per held key. `flush` runs every
 * pending or held trigger immediately (used before shutdown) and waits for
 * in-flight runs. After `dispose`, the scheduler is terminal: triggers are
 * ignored and pending or held timers are cancelled.
 */
export function createCoalescedScheduler(delayMs: number): CoalescedScheduler {
  const entries = new Map<string, Entry>()
  const held = new Map<string, () => Promise<void>>()
  const inflight = new Map<string, Promise<void>>()
  let pauseDepth = 0
  let disposed = false

  function exec(key: string, run: () => Promise<void>, force = false): void {
    if (disposed) return
    const previous = inflight.get(key) ?? Promise.resolve()
    const next = previous
      .catch(() => { })
      .then(() => {
        if (disposed) return
        if (!force && pauseDepth > 0) {
          if (!held.has(key)) held.set(key, run)
          return
        }
        return run()
      })
      .catch(() => { })
    inflight.set(key, next)
    void next.finally(() => {
      if (inflight.get(key) === next) inflight.delete(key)
    })
  }

  function schedule(key: string, run: () => Promise<void>): void {
    const existing = entries.get(key)
    if (existing !== undefined) clearTimeout(existing.timer)
    entries.set(key, {
      timer: setTimeout(() => {
        entries.delete(key)
        exec(key, run)
      }, delayMs),
      run,
    })
  }

  return {
    trigger(key, run) {
      if (disposed) return
      if (pauseDepth > 0) {
        held.set(key, run)
        return
      }
      schedule(key, run)
    },
    cancel(key) {
      held.delete(key)
      const existing = entries.get(key)
      if (existing === undefined) return
      clearTimeout(existing.timer)
      entries.delete(key)
    },
    pause() {
      if (disposed) return Promise.resolve()
      pauseDepth += 1
      if (pauseDepth === 1) {
        for (const [key, entry] of [...entries]) {
          clearTimeout(entry.timer)
          entries.delete(key)
          held.set(key, entry.run)
        }
      }
      const active = [...inflight.values()]
      return active.length === 0 ? Promise.resolve() : Promise.allSettled(active).then(() => { })
    },
    resume() {
      if (pauseDepth === 0) return
      pauseDepth -= 1
      if (pauseDepth > 0 || disposed) return
      const pending = [...held]
      held.clear()
      for (const [key, run] of pending) {
        schedule(key, run)
      }
    },
    async flush() {
      for (const [key, entry] of [...entries]) {
        clearTimeout(entry.timer)
        entries.delete(key)
        exec(key, entry.run, true)
      }
      for (const [key, run] of [...held]) {
        held.delete(key)
        exec(key, run, true)
      }
      await Promise.allSettled([...inflight.values()])
    },
    dispose() {
      disposed = true
      for (const entry of entries.values()) clearTimeout(entry.timer)
      entries.clear()
      held.clear()
    },
  }
}
