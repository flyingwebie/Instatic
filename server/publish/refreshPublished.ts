import type { DbClient } from '../db/client'
import type { PublicationRefreshOptions } from '@core/plugin-sdk'
import { buildPageFrame, isTemplatePage } from '@core/templates'
import {
  listPluginPublishedRoutes,
  publicationOrigin,
} from './pluginPublication'
import { resolvePublicRoute } from './publicRouter'
import {
  renderPublishedSnapshot,
  renderPublishedDataRowTemplate,
} from './publicRenderer'
import { applyPublishedHtmlPipeline } from './publishedHtmlPipeline'
import { getAccessIndex, pageAudience } from './accessGate'
import { getPublishedPageSnapshotById } from '../repositories/publish'
import { getPublishVersion, withPublishLock } from './publishState'
import { invalidateRenderCache } from './renderCache'
import {
  getActiveSlot,
  getSlotDir,
  updateArtefactInPlace,
  writeStaticAsset,
} from './staticArtefact'

/** Rebuild derived HTML from existing public versions. Never reads or publishes drafts. */
export function refreshPublishedHtml(
  db: DbClient,
  uploadsDir: string | undefined,
  options: PublicationRefreshOptions,
): Promise<{ count: number; version: number }> {
  return withPublishLock(async () => {
    const origin = publicationOrigin(options.origin)
    const first = await listPluginPublishedRoutes(db, {
      limit: 200,
      revision: options.revision,
    })
    const published = new Set(first.routes.map((route) => route.path))
    for (let offset = 200; offset < first.totalCount; offset += 200) {
      for (const route of (
        await listPluginPublishedRoutes(db, {
          offset,
          limit: 200,
          revision: first.revision,
        })
      ).routes)
        published.add(route.path)
    }
    if (options.paths.some((path) => !published.has(path)))
      throw new Error('Only currently published routes can be refreshed.')
    const version = getPublishVersion()
    let count = 0
    try {
      for (const path of options.paths) {
        const url = new URL(path, origin)
        const resolution = await resolvePublicRoute(db, url)
        if (resolution.kind !== 'page' && resolution.kind !== 'row') continue
        const rendered =
          resolution.kind === 'page'
            ? await renderPublishedSnapshot(resolution.snapshot, {
                db,
                url,
                publishVersion: version,
              })
            : await renderPublishedDataRowTemplate(
                resolution.snapshot,
                resolution.row,
                { db, url, publishVersion: version },
              )
        if (!rendered) continue
        // The inventory above lists public routes only, so this render is public.
        const html = await applyPublishedHtmlPipeline(rendered, db, 'public')
        if (uploadsDir) {
          const dir = getSlotDir(uploadsDir, await getActiveSlot(uploadsDir))
          for (const file of [
            rendered.cssBundle.reset,
            rendered.cssBundle.framework,
            rendered.cssBundle.style,
            rendered.cssBundle.userStyles,
          ])
            await writeStaticAsset(
              dir,
              '/_instatic/css/' + file.filename,
              new TextEncoder().encode(file.content),
            )
          await updateArtefactInPlace(uploadsDir, path, html)
        }
        count++
      }
    } finally {
      // Filter-only refreshes must not advance the content version: existing
      // baked pages and holes still describe the same published snapshots.
      invalidateRenderCache()
    }
    return { count, version: getPublishVersion() }
  })
}

/**
 * Re-run the publish pipeline for every published page behind an access
 * rule. Such a page is never baked, so nothing is written: the run exists so
 * plugins that may read members (the only ones a `member` render reaches)
 * catch up on it, as they do for public pages through the bake. Template
 * documents have no public path of their own and are skipped. Returns how many
 * pages went through the pipeline.
 */
async function rerunProtectedPages(db: DbClient): Promise<number> {
  const { rows } = await db<{ id: string }>`
    select id
    from data_rows
    where branch_id = 'main'
      and table_id = 'pages'
      and status = 'published'
      and deleted_at is null
    order by created_at asc
  `
  const accessIndex = await getAccessIndex(db, getPublishVersion())
  let count = 0
  for (const row of rows) {
    try {
      const snapshot = await getPublishedPageSnapshotById(db, row.id)
      if (!snapshot) continue
      const page = snapshot.site.pages.find((candidate) => candidate.id === snapshot.pageRowId)
      if (!page || isTemplatePage(page) || pageAudience(accessIndex, page) !== 'member') continue
      // The page's own permalink, so `{route.*}` bindings match a visitor render.
      const url = new URL(buildPageFrame(page).permalink, 'http://localhost')
      const rendered = await renderPublishedSnapshot(snapshot, { db, url })
      await applyPublishedHtmlPipeline(rendered, db, 'member')
      count++
    } catch (err) {
      console.error(`[publish:refresh] protected page "${row.id}" failed to re-render:`, err)
    }
  }
  return count
}

/**
 * Rebuild every public route's baked HTML, then re-run the pipeline for the
 * members-only pages (which are never baked). Returns the total count.
 */
export async function refreshAllPublishedHtml(
  db: DbClient,
  origin: string,
  uploadsDir?: string,
): Promise<number> {
  const first = await listPluginPublishedRoutes(db, { limit: 200 })
  const paths = first.routes.map((route) => route.path)
  for (let offset = 200; offset < first.totalCount; offset += 200) {
    const page = await listPluginPublishedRoutes(db, {
      offset,
      limit: 200,
      revision: first.revision,
    })
    paths.push(...page.routes.map((route) => route.path))
  }
  const refreshed = (
    await refreshPublishedHtml(db, uploadsDir, {
      paths,
      origin,
      revision: first.revision,
    })
  ).count
  return refreshed + (await rerunProtectedPages(db))
}
