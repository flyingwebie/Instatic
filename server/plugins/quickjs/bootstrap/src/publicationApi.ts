/**
 * The published-site surfaces of the plugin `api`: `api.cms.publication.*`
 * (read, render, and refresh published output) and `api.cms.routes.site.get`
 * (a public GET route on the site itself). Split out of `buildApi.ts` to keep
 * the factory under the module-size ceiling; `__buildApi()` passes in its
 * permission guards and host call so both checks stay on one authority.
 */

export interface ApiGuards {
  assertPermission: (perm: string) => void
  assertTargetPermission: (target: string) => void
  call: (target: string, args: unknown[]) => unknown
}

export function buildPublicationApi({ assertPermission, assertTargetPermission, call }: ApiGuards) {
  return {
    list: function (options: unknown) {
      assertTargetPermission('cms.publication.list')
      return call('cms.publication.list', [options || {}])
    },
    render: function (options: unknown) {
      assertTargetPermission('cms.publication.render')
      return call('cms.publication.render', [options])
    },
    refresh: function (options: unknown) {
      assertTargetPermission('cms.publication.refresh')
      assertPermission('cms.publication.read')
      return call('cms.publication.refresh', [options])
    },
  }
}

export function buildSiteRoutesApi({ assertPermission, assertTargetPermission, call }: ApiGuards, normalizePath: (p: unknown) => string) {
  return {
    get: function (path: unknown, handler: unknown) {
      assertTargetPermission('cms.routes.register')
      assertPermission('cms.routes.public')
      assertPermission('cms.routes.site')
      if (typeof handler !== 'function') throw new TypeError('Site route handler must be a function')
      const normalized = normalizePath(path)
      const routeKey = 'SITE:GET:' + normalized
      globalThis.__plugin_handlers.routes[routeKey] = handler as BootstrapFn
      return call('cms.routes.register', [{ method: 'GET', path: normalized, scope: 'site', access: { kind: 'public' }, routeKey: routeKey }])
    },
  }
}
