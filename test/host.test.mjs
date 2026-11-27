import assert from 'node:assert/strict'
import test from 'node:test'

import {
  apply,
  createFileApplicationCache,
  extensionOf,
  installFileApplicationCache,
  normalizeExtension,
} from '../index.js'

const APP = [{ id: 'elang.exe', name: '易语言', default: true }]
const HOST_LATENCY_MS = 120

function makeController(impl) {
  return {
    fileApplications: impl,
    canOpenPath() {
      return true
    },
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test('extension keys are case-insensitive and path-shape independent', () => {
  assert.equal(extensionOf('C:\\work\\A.E'), '.e')
  assert.equal(extensionOf('C:/work/a.E'), '.e')
  assert.equal(extensionOf('C:\\work\\README'), '*')
  assert.equal(extensionOf('C:\\work\\.env'), '.env')
})

test('cold Host probe answers inside the menu budget and warms the next call', async () => {
  let calls = 0
  const controller = makeController(async () => {
    calls += 1
    await delay(HOST_LATENCY_MS)
    return APP
  })
  const installed = installFileApplicationCache(controller, {
    budgetMs: 20,
    ttlMs: 10_000,
    emptyTtlMs: 20,
  })
  assert.equal(installed.installed, true)

  const started = Date.now()
  const cold = await controller.fileApplications('C:\\work\\a.e')
  const elapsed = Date.now() - started
  assert.deepEqual(cold, [])
  assert.ok(elapsed < 100, 'cold Host answer took ' + elapsed + ' ms')

  await delay(HOST_LATENCY_MS + 20)
  const warmStarted = Date.now()
  const warm = await controller.fileApplications('D:\\other\\b.E')
  const warmElapsed = Date.now() - warmStarted
  assert.deepEqual(warm, APP)
  assert.ok(warmElapsed < 20, 'warm Host answer took ' + warmElapsed + ' ms')
  assert.equal(calls, 1, 'one probe per extension')
  installed.dispose()
})

test('prewarm normalizes extension spelling and starts one probe', async () => {
  const seen = []
  const controller = makeController(async (filePath) => {
    seen.push(filePath)
    return APP
  })
  const installed = installFileApplicationCache(controller, { budgetMs: 50 })
  await installed.cache.prewarm(['.E', '.e', 'E', '*'])
  assert.equal(seen.length, 2, 'one .e probe plus one extension-less probe')
  assert.deepEqual(installed.cache.get('.E').apps, APP)
  assert.deepEqual(installed.cache.get('*').apps, APP)
  assert.equal(normalizeExtension('E'), '.e')
  installed.dispose()
})

test('a failed probe backs off and returns an empty menu instead of retrying', async () => {
  const failure = new Error('association helper failed')
  let calls = 0
  const controller = makeController(async () => {
    calls += 1
    throw failure
  })
  const installed = installFileApplicationCache(controller, {
    budgetMs: 50,
    errorBackoffMs: 1_000,
  })

  assert.deepEqual(await controller.fileApplications('C:\\a.e'), [])
  assert.equal(calls, 1)
  assert.equal(installed.cache.error('.E'), failure)

  // A different file with the same extension must not spawn another probe.
  assert.deepEqual(await controller.fileApplications('C:\\b.e'), [])
  assert.equal(calls, 1)
  assert.ok(installed.cache.retryAt('.e') > Date.now())

  installed.cache.clear()
  assert.deepEqual(await controller.fileApplications('C:\\c.e'), [])
  assert.equal(calls, 2, 'clear resets the backoff for diagnostics and recovery')
  installed.dispose()
})

test('a hung native probe is abandoned so prewarm can continue', async () => {
  let aborted = 0
  const controller = makeController((_filePath, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      aborted += 1
      reject(new Error('aborted'))
    }, { once: true })
  }))
  const installed = installFileApplicationCache(controller, {
    budgetMs: 5,
    probeTimeoutMs: 30,
    errorBackoffMs: 1_000,
  })

  const started = Date.now()
  await installed.cache.prewarm(['.e', '.txt'])
  const elapsed = Date.now() - started
  assert.ok(elapsed < 500, 'hung prewarm took ' + elapsed + ' ms')
  assert.equal(aborted, 2, 'both hung probes were aborted')
  assert.ok(installed.cache.retryAt('.e') > Date.now())
  assert.ok(installed.cache.error('.e') instanceof Error)
  installed.dispose()
})

test('concurrent callers share one extension probe', async () => {
  let calls = 0
  const controller = makeController(async () => {
    calls += 1
    await delay(HOST_LATENCY_MS)
    return APP
  })
  const installed = installFileApplicationCache(controller, {
    budgetMs: 5,
    emptyTtlMs: 20,
  })
  await Promise.all([
    controller.fileApplications('C:\\a.txt'),
    controller.fileApplications('C:\\b.TXT'),
  ])
  await delay(HOST_LATENCY_MS + 20)
  assert.equal(calls, 1)
  installed.dispose()
})

test('prewarm fills the .e bucket without a real file', async () => {
  const seen = []
  const controller = makeController(async (filePath) => {
    seen.push(filePath)
    await delay(10)
    return APP
  })
  const installed = installFileApplicationCache(controller, { budgetMs: 5 })
  await installed.cache.prewarm(['.e'])
  assert.equal(seen.length, 1)
  assert.match(seen[0], /\.e$/i)

  const result = await controller.fileApplications('C:\\project\\main.e')
  assert.deepEqual(result, APP)
  installed.dispose()
})

test('an abort after dispatch keeps the background probe warming the cache', async () => {
  let calls = 0
  const controller = makeController(async () => {
    calls += 1
    await delay(HOST_LATENCY_MS)
    return APP
  })
  const installed = installFileApplicationCache(controller, {
    budgetMs: 500,
    emptyTtlMs: 20,
  })
  const abort = new AbortController()
  const pending = controller.fileApplications('C:\\x.e', abort.signal)
  abort.abort()
  assert.deepEqual(await pending, [])
  assert.equal(calls, 1)
  await delay(HOST_LATENCY_MS + 20)
  assert.deepEqual(await controller.fileApplications('C:\\y.e'), APP)
  installed.dispose()
})

test('apply installs on the Host context and teardown restores it', async () => {
  const original = async () => APP
  const controller = {
    fileApplications: original,
    canOpenPath() {
      return false
    },
    workspacePathApplications(filePath) {
      return this.fileApplications(filePath)
    },
  }
  let dispose
  const ctx = {
    sessionController: controller,
    effect(factory) {
      dispose = factory()
    },
  }
  apply(ctx)
  assert.notEqual(controller.fileApplications, original)
  assert.deepEqual(await controller.workspacePathApplications('C:\\a.e'), APP)
  dispose()
  assert.equal(controller.fileApplications, original)
})

test('an aborted caller returns immediately without starting a probe', async () => {
  let calls = 0
  const controller = makeController(async () => {
    calls += 1
    return APP
  })
  const installed = installFileApplicationCache(controller, { budgetMs: 50 })
  const signal = AbortSignal.abort()
  const started = Date.now()
  const result = await controller.fileApplications('C:\\x.e', signal)
  assert.deepEqual(result, [])
  assert.ok(Date.now() - started < 20)
  assert.equal(calls, 0)
  installed.dispose()
})

test('dispose restores the shipped method and stops prewarming', async () => {
  const original = async () => APP
  const controller = makeController(original)
  const installed = installFileApplicationCache(controller)
  assert.notEqual(controller.fileApplications, original)
  installed.dispose()
  assert.equal(controller.fileApplications, original)
})

test('duplicate installations refcount teardown instead of unwrapping each other', () => {
  const original = async () => APP
  const controller = makeController(original)
  const first = installFileApplicationCache(controller)
  const second = installFileApplicationCache(controller)
  assert.equal(second, first, 'a second apply reuses the live wrapper')

  second.dispose()
  assert.notEqual(controller.fileApplications, original, 'one teardown must not expose the shipped method')
  first.dispose()
  assert.equal(controller.fileApplications, original)
})

test('the standalone cache can be built without touching a controller', async () => {
  const owner = {}
  const cache = createFileApplicationCache(async () => APP, owner, { budgetMs: 50 })
  assert.deepEqual(await cache.wrapped('C:\\x.ps1'), APP)
  assert.equal(cache.size(), 1)
  cache.clear()
  assert.equal(cache.size(), 0)
  cache.dispose()
})
