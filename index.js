/**
 * dsh-file-menu-fast — Host half.
 *
 * The file context menu prepares every provider inside a 1000 ms budget. The
 * shipped `workspacePathApplications` probe starts PowerShell, compiles the
 * Shell association helper and walks registered handlers. On a cold process
 * this can consume most or all of the menu's 1000 ms preparation budget. The
 * browser-side cache is only a fallback because it cannot help a page that
 * loaded before the plugin, and retaining a fast empty result there would hide
 * applications.
 *
 * This Host wrapper fixes the source of the latency: association data is
 * extension-scoped, so cache it once per extension and never make the menu wait
 * for a cold PowerShell probe. A cold probe keeps running in the background and
 * fills the cache; the menu receives a fast empty answer meanwhile. `.e` is
 * warmed first so the LightMoe project gets 用默认应用打开 on the first menu after
 * startup. Failed probes get a short retry backoff so a broken association
 * helper cannot turn repeated menu opens into a PowerShell retry storm.
 *
 * @module @local/dsh-file-menu-fast
 */

import os from 'node:os'
import path from 'node:path'

/** Display/registration name of this plugin. */
export const name = '@local/dsh-file-menu-fast'

/** The Remote service whose fileApplications hook is wrapped. */
export const inject = ['sessionController']

/** Must stay below the context-menu provider's 1000 ms preparation budget. */
export const DEFAULT_BUDGET_MS = 350

/** Cache lifetime for a non-empty association list. */
export const DEFAULT_TTL_MS = 10 * 60 * 1000

/** Empty lists are retried sooner: an application may have just been installed. */
export const DEFAULT_EMPTY_TTL_MS = 5 * 1000

/** Do not respawn a failing native probe on every menu open. */
export const DEFAULT_ERROR_BACKOFF_MS = 30 * 1000

/** Abandon a native probe that never settles so the extension can retry later. */
export const DEFAULT_PROBE_TIMEOUT_MS = 20 * 1000

/**
 * Extensions worth warming at Host startup; .e is deliberately first.
 * Every miss starts a separate PowerShell probe, so keep this list short.
 * Other extensions are cached on first use and are warm on the second menu.
 */
export const PREWARM_EXTENSIONS = ['.e', '.txt', '.md', '.json']

/** Guard shared with tests and hot-reload disposal. */
const GUARD = Symbol.for('@local/dsh-file-menu-fast/host-cache')

/** Return the lower-case extension or a stable bucket for extension-less files. */
export function extensionOf(value) {
  const text = typeof value === 'string' ? value : ''
  const name = text.replace(/\\/g, '/').split('/').pop() || ''
  const dot = name.lastIndexOf('.')
  if (dot > 0) return name.slice(dot).toLowerCase()
  if (dot === 0 && name.length > 1) return name.toLowerCase() // .env and similar dotfiles
  return '*'
}

/** Normalize a prewarm extension ("E", ".E", or "e") to one cache key. */
export function normalizeExtension(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (text === '' || text === '*') return '*'
  return text.startsWith('.') ? text : '.' + text
}

/** Normalize untrusted Host output without retaining a caller-owned array. */
function applicationsOf(value) {
  return Array.isArray(value) ? value.slice() : []
}

/**
 * Resolve with `promise` unless the menu budget or the caller expires first.
 * A timeout never cancels the underlying probe: its result is useful for the
 * next menu, while the current menu only needs to open promptly.
 *
 * @param {Promise<unknown>} promise background association probe
 * @param {number} budget milliseconds the caller may wait
 * @param {unknown[]} fallback cached applications or an empty list
 * @param {AbortSignal | undefined} signal caller lifetime
 * @returns {Promise<unknown[]>} association list or fallback
 */
function withBudget(promise, budget, fallback, signal) {
  if (signal?.aborted) return Promise.resolve(fallback)
  return new Promise((resolve) => {
    let settled = false
    let timer
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      resolve(value)
    }
    const onAbort = () => finish(fallback)
    timer = setTimeout(() => finish(fallback), budget)
    timer?.unref?.()
    signal?.addEventListener?.('abort', onAbort, { once: true })
    // Cover an abort that raced the initial check and listener registration.
    if (signal?.aborted) finish(fallback)
    promise.then(finish, () => finish(fallback))
  })
}

/**
 * Build an extension-keyed association cache around one fileApplications
 * function. Exported separately so the behavior is testable without Cordis.
 *
 * @param {(path: string, signal: AbortSignal) => Promise<unknown>} original
 * @param {object} owner object the original method belongs to
 * @param {object} options test/deployment knobs
 * @returns {object} wrapped method plus cache controls
 */
export function createFileApplicationCache(original, owner, options = {}) {
  const budget = options.budgetMs ?? DEFAULT_BUDGET_MS
  const ttl = options.ttlMs ?? DEFAULT_TTL_MS
  const emptyTtl = options.emptyTtlMs ?? DEFAULT_EMPTY_TTL_MS
  const errorBackoff = options.errorBackoffMs ?? DEFAULT_ERROR_BACKOFF_MS
  const probeTimeout = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  const now = options.now ?? Date.now
  /** extension -> { apps, at } */
  const cache = new Map()
  /** extension -> the single probe already running for it */
  const inflight = new Map()
  /** extension -> last probe error, for diagnostics only */
  const errors = new Map()
  /** extension -> earliest time at which a failed probe may be retried */
  const retryAfter = new Map()
  let stopped = false

  const isFresh = (entry) => {
    if (entry === undefined) return false
    const age = now() - entry.at
    return age >= 0 && age < (entry.apps.length > 0 ? ttl : emptyTtl)
  }

  const isBackingOff = (key) => {
    const until = retryAfter.get(key)
    if (until === undefined) return false
    if (now() >= until) {
      retryAfter.delete(key)
      return false
    }
    return true
  }

  const ensure = (key, filePath) => {
    const running = inflight.get(key)
    if (running !== undefined) return running

    // Deliberately detached from the caller's signal: the menu closes after a
    // few hundred milliseconds, but the probe is still worth completing. A
    // separate watchdog prevents one hung helper from poisoning this extension
    // for the life of the Host process.
    const controller = new AbortController()
    let timer
    const deadline = probeTimeout > 0
      ? new Promise((_, reject) => {
          timer = setTimeout(() => {
            controller.abort()
            reject(new Error('file association probe timed out after ' + probeTimeout + ' ms'))
          }, probeTimeout)
          timer?.unref?.()
        })
      : undefined
    const probe = Promise.resolve()
      .then(() => {
        const call = original.call(owner, filePath, controller.signal)
        return deadline === undefined ? call : Promise.race([call, deadline])
      })
      .then((value) => {
        const apps = applicationsOf(value)
        cache.set(key, { apps, at: now() })
        errors.delete(key)
        retryAfter.delete(key)
        return apps
      })
      .catch((error) => {
        errors.set(key, error)
        if (errorBackoff > 0) retryAfter.set(key, now() + errorBackoff)
        return cache.get(key)?.apps ?? []
      })
      .finally(() => {
        if (timer !== undefined) clearTimeout(timer)
        if (inflight.get(key) === probe) inflight.delete(key)
      })
    inflight.set(key, probe)
    return probe
  }

  const wrapped = async function fileApplications(filePath, signal) {
    if (stopped) return original.call(owner, filePath, signal)
    if (signal?.aborted) return []
    const key = extensionOf(filePath)
    const hit = cache.get(key)
    if (isFresh(hit)) return hit.apps
    // A failed native helper is not retried for every menu open. Return the
    // stale list when one exists, otherwise an empty list is a valid menu.
    if (isBackingOff(key)) return hit?.apps ?? []
    const pending = ensure(key, filePath)
    return withBudget(pending, budget, hit?.apps ?? [], signal)
  }

  /**
   * Warm extensions one at a time so startup never launches a PowerShell storm.
   * A fake path is enough: the Windows Shell adapter keys handlers by extension.
   * Keys are normalized here too, so uppercase and duplicate spellings share
   * one probe instead of creating duplicate cache entries.
   */
  const prewarm = async (extensions = PREWARM_EXTENSIONS) => {
    const seen = new Set()
    for (const requested of extensions) {
      if (stopped) return
      const extension = normalizeExtension(requested)
      if (seen.has(extension)) continue
      seen.add(extension)
      if (isFresh(cache.get(extension)) || isBackingOff(extension)) continue
      const suffix = extension === '*' ? '' : extension
      const fake = path.join(os.tmpdir(), 'dsh-file-menu-fast-prewarm' + suffix)
      await ensure(extension, fake)
    }
  }

  return {
    wrapped,
    prewarm,
    /** @returns {object | undefined} cached entry, for diagnostics/tests. */
    get(extension) {
      return cache.get(normalizeExtension(extension))
    },
    /** @returns {number} number of extensions currently cached. */
    size() {
      return cache.size
    },
    /** @returns {unknown | undefined} last probe error for diagnostics. */
    error(extension) {
      return errors.get(normalizeExtension(extension))
    },
    /** @returns {number | undefined} backoff deadline, for diagnostics/tests. */
    retryAt(extension) {
      return retryAfter.get(normalizeExtension(extension))
    },
    clear() {
      cache.clear()
      inflight.clear()
      errors.clear()
      retryAfter.clear()
    },
    dispose() {
      stopped = true
    },
  }
}

/**
 * Install the cache on a live SessionController. The public
 * workspacePathApplications method calls this.fileApplications dynamically, so
 * wrapping the field covers both the RPC and direct Host callers without
 * touching the ASAR.
 *
 * @param {object} controller SessionController instance
 * @param {object} options test/deployment knobs
 * @returns {object} installation handle
 */
export function installFileApplicationCache(controller, options = {}) {
  if (!controller || typeof controller.fileApplications !== 'function') {
    return { installed: false, reason: 'fileApplications-unavailable', dispose() {} }
  }
  const already = controller.fileApplications[GUARD]
  if (already !== undefined && typeof already.retain === 'function' && already.retain()) {
    return already
  }

  // The previous installation was disposed but its method could not be
  // restored. Wrap it again rather than reviving a stopped cache.
  const original = controller.fileApplications
  const cache = createFileApplicationCache(original, controller, options)
  const { wrapped } = cache

  let assigned = false
  try {
    controller.fileApplications = wrapped
    assigned = controller.fileApplications === wrapped
  } catch {}
  if (!assigned) {
    try {
      Object.defineProperty(controller, 'fileApplications', {
        configurable: true,
        writable: true,
        value: wrapped,
      })
      assigned = controller.fileApplications === wrapped
    } catch {}
  }
  if (!assigned) {
    return { installed: false, reason: 'fileApplications-read-only', dispose() {} }
  }

  let refs = 1
  let retired = false
  const handle = {
    installed: true,
    cache,
    /** Register another plugin instance without letting its teardown win. */
    retain() {
      if (retired) return false
      refs += 1
      return true
    },
    dispose() {
      if (retired) return
      if (refs > 1) {
        refs -= 1
        return
      }
      refs = 0
      retired = true
      cache.dispose()
      if (controller.fileApplications !== wrapped) return
      try {
        controller.fileApplications = original
      } catch {
        try {
          Object.defineProperty(controller, 'fileApplications', {
            configurable: true,
            writable: true,
            value: original,
          })
        } catch {}
      }
    },
  }
  Object.defineProperty(wrapped, GUARD, { configurable: false, enumerable: false, value: handle })
  return handle
}

/**
 * Register the Host cache and start warming .e first.
 * @param {object} ctx Host plugin context carrying sessionController
 */
export function apply(ctx) {
  const controller = ctx.sessionController
  const handle = installFileApplicationCache(controller)
  if (!handle.installed) {
    console.warn('[dsh-file-menu-fast] Host cache not installed: ' + handle.reason)
    return
  }

  let canOpen = true
  try {
    canOpen = controller.canOpenPath?.() !== false
  } catch {}

  if (canOpen) {
    // Do not block profile activation on PowerShell. The first menu still opens
    // promptly; .e is normally warm long before the user reaches for it.
    void Promise.resolve()
      .then(() => handle.cache.prewarm())
      .catch((error) => {
        console.warn('[dsh-file-menu-fast] prewarm stopped:', error)
      })
  } else {
    console.info('[dsh-file-menu-fast] Host desktop opening unavailable; cache idle')
  }

  ctx.effect(() => () => handle.dispose(), 'dsh-file-menu-fast: Host association cache')
}
