import assert from 'node:assert/strict'
import test from 'node:test'

const APP = [{ id: 'elang.exe', name: '易语言', default: true }]
const HOST_LATENCY_MS = 1700

let loaded

function loadModule() {
  if (loaded !== undefined) return loaded
  globalThis.window = {
    __ModuleLoader__: {
      load(definition) {
        loaded = definition.factory()
      },
    },
  }
  return import('../client.js').then(() => loaded)
}

function fakeContext(remote) {
  let disposer
  return {
    ctx: {
      remote,
      effect(factory) {
        disposer = factory()
      },
    },
    dispose() {
      if (typeof disposer === 'function') disposer()
    },
  }
}

function slowRemote() {
  const calls = []
  const session = {
    async workspacePathApplications(request) {
      calls.push(request)
      await new Promise((resolve) => setTimeout(resolve, HOST_LATENCY_MS))
      return { ok: true, value: APP }
    },
  }
  return { remote: { session }, calls, session }
}

test('cold call returns inside the 1000 ms menu budget and warms the cache', async () => {
  const mod = await loadModule()
  const { remote, calls } = slowRemote()
  const original = remote.session.workspacePathApplications
  const { ctx, dispose } = fakeContext(remote)
  mod.apply(ctx)
  assert.notEqual(remote.session.workspacePathApplications, original, 'method must be patched')

  const started = Date.now()
  const first = await remote.session.workspacePathApplications({ path: 'C:\\work\\a.e' })
  const elapsed = Date.now() - started
  assert.deepEqual(first, { ok: true, value: [] })
  assert.ok(elapsed < 700, 'cold path took ' + elapsed + ' ms')

  await new Promise((resolve) => setTimeout(resolve, HOST_LATENCY_MS))
  const warmStarted = Date.now()
  const second = await remote.session.workspacePathApplications({ path: 'D:\\other\\b.e' })
  const warmElapsed = Date.now() - warmStarted
  assert.deepEqual(second, { ok: true, value: APP })
  assert.ok(warmElapsed < 50, 'warm path took ' + warmElapsed + ' ms')
  assert.equal(calls.length, 1, 'one Host query per extension')

  dispose()
  assert.equal(remote.session.workspacePathApplications, original, 'dispose restores the shipped method')
})

test('browser cache expires after ten minutes', async () => {
  const mod = await loadModule()
  let calls = 0
  const session = {
    async workspacePathApplications() {
      calls += 1
      return { ok: true, value: APP }
    },
  }
  const { ctx, dispose } = fakeContext({ session })
  mod.apply(ctx)
  assert.deepEqual(await session.workspacePathApplications({ path: 'C:\\a.ttl' }), { ok: true, value: APP })
  assert.deepEqual(await session.workspacePathApplications({ path: 'C:\\b.ttl' }), { ok: true, value: APP })
  assert.equal(calls, 1, 'fresh entry must be reused')

  const realNow = Date.now
  Date.now = () => realNow() + 10 * 60 * 1000 + 1
  try {
    assert.deepEqual(await session.workspacePathApplications({ path: 'C:\\c.ttl' }), { ok: true, value: APP })
    assert.equal(calls, 2, 'expired entry must be queried again')
  } finally {
    Date.now = realNow
    dispose()
  }
})

test('a never-settling Host reply cannot block the menu', async () => {
  const mod = await loadModule()
  const session = {
    workspacePathApplications() {
      return new Promise(() => {})
    },
  }
  const { ctx, dispose } = fakeContext({ session })
  mod.apply(ctx)

  const started = Date.now()
  const result = await session.workspacePathApplications({ path: 'C:\\hung.hang' })
  const elapsed = Date.now() - started
  assert.deepEqual(result, { ok: true, value: [] })
  assert.ok(elapsed < 700, 'hung cold path took ' + elapsed + ' ms')
  dispose()
})

test('different extensions each pay one cold query', async () => {
  const mod = await loadModule()
  const { remote, calls } = slowRemote()
  const { ctx, dispose } = fakeContext(remote)
  mod.apply(ctx)
  await Promise.all([
    remote.session.workspacePathApplications({ path: 'C:\\a.txt' }),
    remote.session.workspacePathApplications({ path: 'C:\\a.TXT' }),
  ])
  await new Promise((resolve) => setTimeout(resolve, HOST_LATENCY_MS))
  assert.equal(calls.length, 1, 'case-insensitive extension dedupe')
  const hit = await remote.session.workspacePathApplications({ path: 'C:\\c.txt' })
  assert.deepEqual(hit.value, APP)
  dispose()
})

test('a fast Host reply is not delayed by the cold budget', async () => {
  const mod = await loadModule()
  const session = {
    async workspacePathApplications() {
      await new Promise((resolve) => setTimeout(resolve, 40))
      return { ok: true, value: APP }
    },
  }
  const { ctx, dispose } = fakeContext({ session })
  mod.apply(ctx)
  const started = Date.now()
  const result = await session.workspacePathApplications({ path: 'C:\\fast.ps1' })
  const elapsed = Date.now() - started
  assert.deepEqual(result, { ok: true, value: APP })
  assert.ok(elapsed < 300, 'fast reply took ' + elapsed + ' ms')
  dispose()
})

test('extension-less files share one bucket instead of one query per name', async () => {
  const mod = await loadModule()
  const { remote, calls } = slowRemote()
  const { ctx, dispose } = fakeContext(remote)
  mod.apply(ctx)
  await Promise.all([
    remote.session.workspacePathApplications({ path: 'C:\\README' }),
    remote.session.workspacePathApplications({ path: 'C:\\LICENSE' }),
  ])
  await new Promise((resolve) => setTimeout(resolve, HOST_LATENCY_MS))
  assert.equal(calls.length, 1, 'all extension-less files share the * bucket')
  const hit = await remote.session.workspacePathApplications({ path: 'C:\\NOTICE' })
  assert.deepEqual(hit.value, APP)
  dispose()
})

test('namespace that rebuilds on every read still gets patched', async () => {
  const mod = await loadModule()
  const makeInner = () => ({
    async workspacePathApplications() {
      await new Promise((resolve) => setTimeout(resolve, HOST_LATENCY_MS))
      return { ok: true, value: APP }
    },
  })
  const remote = {}
  Object.defineProperty(remote, 'session', {
    configurable: true,
    enumerable: true,
    get: () => makeInner(),
  })
  const { ctx, dispose } = fakeContext(remote)
  mod.apply(ctx)
  const started = Date.now()
  const first = await remote.session.workspacePathApplications({ path: 'C:\\x.md' })
  assert.deepEqual(first, { ok: true, value: [] })
  assert.ok(Date.now() - started < 700)
  await new Promise((resolve) => setTimeout(resolve, HOST_LATENCY_MS))
  const warmStarted = Date.now()
  const second = await remote.session.workspacePathApplications({ path: 'C:\\y.md' })
  assert.deepEqual(second, { ok: true, value: APP })
  assert.ok(Date.now() - warmStarted < 50)
  dispose()
})
