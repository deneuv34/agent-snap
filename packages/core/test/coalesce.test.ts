import { test } from "node:test"
import assert from "node:assert/strict"
import { createCoalescedScheduler } from "../src/index.js"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test("bursts for the same key collapse into one run", async () => {
  const scheduler = createCoalescedScheduler(30)
  let runs = 0
  scheduler.trigger("repo", () => {
    runs += 1
    return Promise.resolve()
  })
  scheduler.trigger("repo", () => {
    runs += 1
    return Promise.resolve()
  })
  scheduler.trigger("repo", () => {
    runs += 1
    return Promise.resolve()
  })
  await sleep(80)
  assert.equal(runs, 1)
  scheduler.dispose()
})

test("different keys run independently", async () => {
  const scheduler = createCoalescedScheduler(30)
  const seen: string[] = []
  scheduler.trigger("a", () => {
    seen.push("a")
    return Promise.resolve()
  })
  scheduler.trigger("b", () => {
    seen.push("b")
    return Promise.resolve()
  })
  await sleep(80)
  assert.deepEqual(seen.sort(), ["a", "b"])
  scheduler.dispose()
})

test("flush runs pending triggers immediately and waits for in-flight work", async () => {
  const scheduler = createCoalescedScheduler(10_000)
  let runs = 0
  scheduler.trigger("repo", async () => {
    await sleep(20)
    runs += 1
  })
  await scheduler.flush()
  assert.equal(runs, 1)
  scheduler.dispose()
})

test("dispose cancels pending triggers", async () => {
  const scheduler = createCoalescedScheduler(30)
  let runs = 0
  scheduler.trigger("repo", () => {
    runs += 1
    return Promise.resolve()
  })
  scheduler.dispose()
  await sleep(80)
  assert.equal(runs, 0)
})

test("cancel drops a pending trigger without running it", async () => {
  const scheduler = createCoalescedScheduler(30)
  let runs = 0
  scheduler.trigger("repo", () => {
    runs += 1
    return Promise.resolve()
  })
  scheduler.cancel("repo")
  await sleep(80)
  assert.equal(runs, 0)
  scheduler.dispose()
})

test("cancel of a non-pending key is a no-op", async () => {
  const scheduler = createCoalescedScheduler(30)
  let runs = 0
  scheduler.trigger("repo", () => {
    runs += 1
    return Promise.resolve()
  })
  scheduler.cancel("other")
  await sleep(80)
  assert.equal(runs, 1)
  scheduler.dispose()
})

test("scheduler is terminal after dispose", async () => {
  const scheduler = createCoalescedScheduler(30)
  scheduler.dispose()
  let runs = 0
  scheduler.trigger("repo", () => {
    runs += 1
    return Promise.resolve()
  })
  await scheduler.flush()
  assert.equal(runs, 0)
})

test("pause holds pending timers and coalesces bursty triggers until resume", async () => {
  const scheduler = createCoalescedScheduler(30)
  const seen: string[] = []
  scheduler.trigger("repo", () => {
    seen.push("before")
    return Promise.resolve()
  })
  scheduler.pause()
  await sleep(70)
  assert.deepEqual(seen, [], "pending timer must not fire while paused")

  scheduler.trigger("repo", () => {
    seen.push("during-1")
    return Promise.resolve()
  })
  scheduler.trigger("repo", () => {
    seen.push("during-2")
    return Promise.resolve()
  })
  await sleep(70)
  assert.deepEqual(seen, [], "triggers during pause must stay held")

  scheduler.resume()
  assert.deepEqual(seen, [], "resume schedules a trailing timer rather than firing synchronously")
  await sleep(80)
  assert.deepEqual(seen, ["during-2"])
  scheduler.dispose()
})

test("nested pause and resume stay balanced and resume clamps at zero", async () => {
  const scheduler = createCoalescedScheduler(30)
  let runs = 0
  scheduler.resume()
  scheduler.resume()

  scheduler.pause()
  scheduler.pause()
  scheduler.trigger("repo", () => {
    runs += 1
    return Promise.resolve()
  })
  scheduler.resume()
  await sleep(70)
  assert.equal(runs, 0, "still paused until outer resume")

  scheduler.resume()
  await sleep(80)
  assert.equal(runs, 1)
  scheduler.dispose()
})

test("cancel drops a held trigger while paused", async () => {
  const scheduler = createCoalescedScheduler(30)
  let runs = 0
  scheduler.pause()
  scheduler.trigger("repo", () => {
    runs += 1
    return Promise.resolve()
  })
  scheduler.cancel("repo")
  scheduler.resume()
  await sleep(80)
  assert.equal(runs, 0)
  scheduler.dispose()
})

test("flush executes held triggers while paused and resume does not re-run them", async () => {
  const scheduler = createCoalescedScheduler(10_000)
  let runs = 0
  scheduler.pause()
  scheduler.trigger("repo", async () => {
    await sleep(15)
    runs += 1
  })
  await scheduler.flush()
  assert.equal(runs, 1)

  scheduler.resume()
  await sleep(60)
  assert.equal(runs, 1)
  scheduler.dispose()
})

test("dispose clears held triggers while paused", async () => {
  const scheduler = createCoalescedScheduler(30)
  let runs = 0
  scheduler.pause()
  scheduler.trigger("repo", () => {
    runs += 1
    return Promise.resolve()
  })
  scheduler.dispose()
  scheduler.resume()
  await sleep(80)
  assert.equal(runs, 0)
})

test("pause drains in-flight work and defers queued chained runs until resume", async () => {
  const scheduler = createCoalescedScheduler(10)
  const firstGate = Promise.withResolvers<void>()
  const enteredFirst = Promise.withResolvers<void>()
  const started: string[] = []

  scheduler.trigger("repo", async () => {
    started.push("first")
    enteredFirst.resolve()
    await firstGate.promise
  })
  await enteredFirst.promise

  scheduler.trigger("repo", async () => {
    started.push("queued-second")
  })
  await sleep(30)

  let pauseSettled = false
  const pausing = scheduler.pause().then(() => {
    pauseSettled = true
  })
  await sleep(20)
  assert.equal(pauseSettled, false, "pause must wait for already-running callback")

  firstGate.resolve()
  await pausing
  assert.equal(pauseSettled, true)
  assert.deepEqual(started, ["first"], "queued second callback must not start while paused")

  scheduler.resume()
  await sleep(50)
  assert.deepEqual(started, ["first", "queued-second"], "deferred queued callback runs once after resume")
  scheduler.dispose()
})
