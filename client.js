/**
 * dsh-file-menu-fast — browser half.
 *
 * Problem: the shipped file context menu (`open-in-app.file`) awaits
 * `remote.session.workspacePathApplications()` before it can list *any* item.
 * That Host probe spawns PowerShell, loads ~11 KB of C# and walks the registry
 * for the extension. On a cold process this can consume most or all of the
 * context-menu provider's 1000 ms budget, so the provider is aborted and the
 * user sees only "另存为..." plus "操作失败，请重试".
 *
 * Fix: wrap the association query with an extension-keyed cache.
 *   - cache hit  -> resolve immediately, the menu opens with real applications;
 *   - cache miss -> return an empty list well inside the budget, so the menu
 *                   still opens instantly with 显示文件位置 / 复制路径 working,
 *                   and keep the real query running to fill the cache, so the
 *                   next right-click of that extension shows 用默认应用打开 too.
 *
 * Only `workspacePathApplications` is touched, and the original method is
 * restored when the plugin unloads.
 *
 * @module @local/dsh-file-menu-fast/client
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-file-menu-fast',
  factory() {
    const PLUGIN = '@local/dsh-file-menu-fast'
    const GUARD = Symbol.for('@local/dsh-file-menu-fast/wrapped')
    /** Leave room for paths.load()/stat() inside the menu's 1000 ms budget. */
    const COLD_BUDGET_MS = 500
    /** Keep the browser view close to the Host cache's ten-minute lifetime. */
    const CLIENT_TTL_MS = 10 * 60 * 1000

    /** extension -> { value, at } application list reported by the Host. */
    const cache = new Map()
    /** extension -> the single Host query already running for it. */
    const inflight = new Map()

    function log(message) {
      try {
        console.info(PLUGIN + ': ' + message)
      } catch {}
    }

    function note(message, error) {
      try {
        console.warn(PLUGIN + ': ' + message, error === undefined ? '' : error)
      } catch {}
    }

    /** `C:\a\b.PROJ.e` -> `.e`; extension-less files share one bucket. */
    function extensionOf(value) {
      const text = typeof value === 'string' ? value : ''
      const name = text.replace(/\\/g, '/').split('/').pop() || ''
      const dot = name.lastIndexOf('.')
      if (dot > 0) return name.slice(dot).toLowerCase()
      if (dot === 0 && name.length > 1) return name.toLowerCase() // .env and similar dotfiles
      return '*'
    }

    function assign(target, key, value) {
      try {
        target[key] = value
        return target[key] === value
      } catch {
        return false
      }
    }

    /**
     * One cached view of the Host association query.
     * @param original - the shipped `workspacePathApplications`.
     * @param namespace - the Remote namespace the method belongs to.
     */
    function makeCached(original, namespace) {
      const cached = function workspacePathApplications(request) {
        const key = extensionOf(request && request.path)
        const hit = cache.get(key)
        const age = hit === undefined ? Infinity : Date.now() - hit.at
        if (hit !== undefined && age >= 0 && age < CLIENT_TTL_MS) {
          return Promise.resolve({ ok: true, value: hit.value.slice() })
        }

        let background = inflight.get(key)
        if (background === undefined) {
          // Deliberately no caller signal: the menu closes long before this
          // resolves, and a warm cache is worth more than cancelling a probe.
          background = Promise.resolve()
            .then(() => original.call(namespace, request))
            .then((result) => {
              // Never memoize an empty list: it can mean the Host cache is
              // still cold (or the fast empty fallback fired), and retaining
              // it would hide 用默认应用打开 for the rest of the page lifetime.
              if (result && result.ok && Array.isArray(result.value) && result.value.length > 0) {
                cache.set(key, { value: result.value.slice(), at: Date.now() })
                return result
              }
              return null
            })
            .catch(() => null)
            .finally(() => inflight.delete(key))
          inflight.set(key, background)
        }

        // Fast Host reply wins; otherwise answer inside the 1000 ms budget so
        // the menu opens with 显示文件位置 / 复制路径 still usable.
        return new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ ok: true, value: [] }), COLD_BUDGET_MS)
          background.then((result) => {
            clearTimeout(timer)
            resolve(result === null ? { ok: true, value: [] } : result)
          })
        })
      }
      cached[GUARD] = true
      return cached
    }

    /** @returns {() => void} a disposer restoring the shipped behaviour. */
    function install(ctx) {
      const remote = ctx.remote
      const namespace = remote && remote.session
      if (!namespace) {
        note('ctx.remote.session is unavailable; nothing to patch')
        return undefined
      }
      const original = namespace.workspacePathApplications
      if (typeof original !== 'function') {
        note('workspacePathApplications is unavailable; nothing to patch')
        return undefined
      }
      if (original[GUARD]) return undefined

      const cached = makeCached(original, namespace)

      // 1. The normal case: the namespace is a plain object of Remote methods.
      if (assign(namespace, 'workspacePathApplications', cached)) {
        const landed = remote.session && remote.session.workspacePathApplications === cached
        if (landed) {
          log('installed on remote.session (method patch)')
          return () => {
            assign(namespace, 'workspacePathApplications', original)
          }
        }
        assign(namespace, 'workspacePathApplications', original)
      }

      // 2. The namespace rebuilds itself on every read: shadow it on the root.
      const shadow = new Proxy(namespace, {
        get(target, key, receiver) {
          if (key === 'workspacePathApplications') return cached
          return Reflect.get(target, key, receiver)
        },
      })
      if (assign(remote, 'session', shadow) && remote.session === shadow) {
        log('installed on remote.session (proxy fallback)')
        return () => {
          assign(remote, 'session', namespace)
        }
      }

      // 3. Accessor property: redefine it, remembering the descriptor.
      const descriptor = Object.getOwnPropertyDescriptor(remote, 'session')
      if (descriptor === undefined || descriptor.configurable === true) {
        try {
          Object.defineProperty(remote, 'session', {
            configurable: true,
            enumerable: descriptor === undefined ? true : descriptor.enumerable,
            get: () => shadow,
          })
          log('installed on remote.session (accessor fallback)')
          return () => {
            try {
              if (descriptor === undefined) delete remote.session
              else Object.defineProperty(remote, 'session', descriptor)
            } catch {}
          }
        } catch (error) {
          note('accessor fallback failed', error)
        }
      }

      note('this build does not allow patching the Remote namespace; left unchanged')
      return undefined
    }

    function apply(ctx) {
      try {
        ctx.effect(() => {
          const dispose = install(ctx)
          return () => {
            try {
              if (typeof dispose === 'function') dispose()
            } catch (error) {
              note('restore failed', error)
            }
          }
        }, PLUGIN + ': association cache')
      } catch (error) {
        note('install failed', error)
      }
    }

    return {
      name: PLUGIN,
      inject: ['remote', 'remote.session'],
      apply,
    }
  },
})
