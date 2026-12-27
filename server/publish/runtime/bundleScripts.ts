import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import * as esbuild from 'esbuild'
import { Type } from '@sinclair/typebox'
import { safeParseJson } from '@core/utils/jsonValidate'
import type { Page, SiteDocument } from '@core/page-tree'
import {
  analyzeRuntimeScriptImports,
  collectRuntimeScripts,
  DEFAULT_SCRIPT_RUNTIME_CONFIG,
  normalizeSiteRuntimeConfig,
} from '@core/site-runtime'
import type {
  PublishedPageRuntimeAssets,
  PublishedRuntimeScriptAsset,
  RuntimeScriptEntry,
  SiteRuntimeDiagnostic,
  SiteRuntimeTarget,
} from '@core/site-runtime'
import {
  clonePackageJson,
  DEFAULT_SITE_PACKAGE_JSON,
} from '@core/site-dependencies/manifest'
import { confineBuildToRoots, type BuildConfinement } from './buildConfinement'
import type { RuntimeDependencyCache } from './dependencyCache'
import { materializeSiteScriptWorkspace } from './virtualSiteWorkspace'

export interface BuiltRuntimeAssetFile {
  path: string
  publicPath: string
  content: string
  bytes: Uint8Array
  contentType: string
}

export interface SiteRuntimeBuildResult {
  files: BuiltRuntimeAssetFile[]
  runtimeAssets: PublishedPageRuntimeAssets
  diagnostics: SiteRuntimeDiagnostic[]
}

/**
 * A build before it is given a public URL. Output paths are relative and
 * chunks import each other relatively, so the bytes do not depend on where
 * the files are served from; only `publicPath`/`src` do.
 */
interface UnaddressedRuntimeBuild {
  files: Array<Omit<BuiltRuntimeAssetFile, 'publicPath'>>
  scripts: Array<Omit<PublishedRuntimeScriptAsset, 'src'> & { path: string }>
  diagnostics: SiteRuntimeDiagnostic[]
}

export type SiteRuntimeBuildCache = Map<string, Promise<UnaddressedRuntimeBuild>>

export function createSiteRuntimeBuildCache(): SiteRuntimeBuildCache {
  return new Map()
}

interface BuildSiteRuntimeScriptsBaseInput {
  site: SiteDocument
  target: SiteRuntimeTarget
  assetBasePath: string
  dependencyCache?: Pick<RuntimeDependencyCache, 'nodeModulesDir'>
  dependencyNodeModulesDir?: string
  /** Override the bundle timeout (ms). Mainly for tests. */
  bundleTimeoutMs?: number
  /**
   * Share builds across calls for the SAME site (one publish). Pages that
   * load the same scripts get byte-identical bundles, so each distinct
   * script selection is built once and only re-addressed per page.
   */
  buildCache?: SiteRuntimeBuildCache
}

export type BuildSiteRuntimeScriptsInput = BuildSiteRuntimeScriptsBaseInput & (
  | {
      page: Page
      scriptSelection?: 'page'
    }
  | {
      /** Validate every enabled script, independent of its page scope. */
      scriptSelection: 'all-enabled'
      page?: never
    }
)

/**
 * Hard upper bound on the time a single esbuild invocation may run.
 * Pathological imports or very large script trees should fail fast rather
 * than tying up server capacity indefinitely.
 */
const DEFAULT_BUNDLE_TIMEOUT_MS = 30_000
const textEncoder = new TextEncoder()

function toPosixPath(path: string): string {
  return path.split(sep).join('/')
}

function joinPublicPath(basePath: string, path: string): string {
  const base = basePath.endsWith('/') ? basePath : `${basePath}/`
  return `${base}${path.replace(/^\/+/, '')}`
}

function contentTypeForPath(path: string): string {
  if (path.endsWith('.js')) return 'text/javascript; charset=utf-8'
  if (path.endsWith('.css')) return 'text/css; charset=utf-8'
  if (path.endsWith('.map')) return 'application/json; charset=utf-8'
  return 'application/octet-stream'
}

function scriptFormat(entry: RuntimeScriptEntry): 'module' | 'classic' {
  return entry.config.format === 'classic' ? 'classic' : 'module'
}

function collectAllEnabledRuntimeScripts(
  site: SiteDocument,
  runtime: ReturnType<typeof normalizeSiteRuntimeConfig>,
): RuntimeScriptEntry[] {
  const scripts: RuntimeScriptEntry[] = []
  for (const file of site.files) {
    if (file.type !== 'script') continue
    const config = runtime.scripts[file.id] ?? { ...DEFAULT_SCRIPT_RUNTIME_CONFIG }
    if (config.enabled) scripts.push({ file, config })
  }
  return scripts.sort((a, b) => {
    const priority = a.config.priority - b.config.priority
    return priority || a.file.path.localeCompare(b.file.path)
  })
}

function safeOutputFileName(path: string): string {
  const base = path.split('/').pop() ?? 'script.js'
  const safe = base.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  if (!safe) return 'script.js'
  return safe.endsWith('.js') ? safe : `${safe}.js`
}

function uniqueClassicOutputPath(
  entry: RuntimeScriptEntry,
  index: number,
  usedPaths: Set<string>,
): string {
  const base = `${String(index + 1).padStart(3, '0')}-${safeOutputFileName(entry.file.path)}`
  let path = `classic/${base}`
  let suffix = 2
  while (usedPaths.has(path)) {
    path = `classic/${base.replace(/\.js$/, '')}-${suffix}.js`
    suffix += 1
  }
  usedPaths.add(path)
  return path
}

/**
 * Build the classic-format script assets.
 *
 * Classic scripts are not bundled — they must keep running against browser
 * globals — so each one goes through a single `esbuild.transform`. That one
 * pass does both jobs: it surfaces a syntax error as a diagnostic, and for
 * `publish` it returns the compressed body. `transform` without `bundle`
 * leaves top-level names alone, so a script that exports itself onto `window`
 * still resolves after minification.
 *
 * On `canvas` the author's bytes are emitted verbatim — a breakpoint has to
 * land on the line they wrote — and the transform is validation only. A script
 * that fails to parse is still emitted as written, with its diagnostic
 * attached, exactly as before.
 */
async function buildClassicRuntimeFiles(
  scripts: RuntimeScriptEntry[],
  minify: boolean,
): Promise<{
  files: UnaddressedRuntimeBuild['files']
  assets: UnaddressedRuntimeBuild['scripts']
  diagnostics: SiteRuntimeDiagnostic[]
}> {
  const usedPaths = new Set<string>()
  const files: UnaddressedRuntimeBuild['files'] = []
  const assets: UnaddressedRuntimeBuild['scripts'] = []
  const diagnostics: SiteRuntimeDiagnostic[] = []

  const compiled = await Promise.all(scripts.map(async (script) => {
    const source = script.file.content ?? ''
    try {
      const result = await esbuild.transform(source, {
        loader: 'js',
        logLevel: 'silent',
        target: ['es2020'],
        minify,
      })
      return { content: minify ? result.code : source, diagnostics: [] as SiteRuntimeDiagnostic[] }
    } catch (error) {
      return { content: source, diagnostics: classicScriptDiagnostics(error, script) }
    }
  }))

  for (const [index, script] of scripts.entries()) {
    const { content, diagnostics: scriptDiagnostics } = compiled[index]!
    diagnostics.push(...scriptDiagnostics)
    const path = uniqueClassicOutputPath(script, index, usedPaths)
    files.push({
      path,
      content,
      bytes: textEncoder.encode(content),
      contentType: contentTypeForPath(path),
    })
    assets.push({
      fileId: script.file.id,
      path,
      format: 'classic',
      defer: script.config.defer,
      placement: script.config.placement,
      timing: script.config.timing,
      priority: script.config.priority,
    })
  }

  return { files, assets, diagnostics }
}

function emptyRuntimeBuild(diagnostics: SiteRuntimeDiagnostic[] = []): UnaddressedRuntimeBuild {
  return { files: [], scripts: [], diagnostics }
}

/** Give a build its public URLs under `assetBasePath`. */
function addressRuntimeBuild(
  build: UnaddressedRuntimeBuild,
  assetBasePath: string,
): SiteRuntimeBuildResult {
  return {
    files: build.files.map((file) => ({
      ...file,
      publicPath: joinPublicPath(assetBasePath, file.path),
    })),
    runtimeAssets: {
      scripts: build.scripts
        .map(({ path, ...script }) => ({ ...script, src: joinPublicPath(assetBasePath, path) }))
        .sort((a, b) => a.priority - b.priority || a.src.localeCompare(b.src)),
    },
    diagnostics: build.diagnostics,
  }
}

/** Everything that decides a build's bytes, for one site. */
function runtimeBuildKey(input: BuildSiteRuntimeScriptsInput, selectedScripts: RuntimeScriptEntry[]): string {
  return JSON.stringify([
    input.target,
    input.dependencyCache?.nodeModulesDir ?? null,
    input.dependencyNodeModulesDir ?? null,
    selectedScripts.map((entry) => [entry.file.id, entry.config]),
  ])
}

function diagnosticPathInsideWorkspace(path: string, rootDir: string): string | undefined {
  const relativePath = isAbsolute(path) ? relative(rootDir, path) : path
  const normalized = toPosixPath(relativePath).replace(/^\.\//, '')
  if (!normalized || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    return undefined
  }
  return normalized
}

function esbuildDiagnostics(
  error: unknown,
  site: SiteDocument,
  rootDir: string,
  entryPointByFileId: Map<string, string>,
): SiteRuntimeDiagnostic[] {
  const authoredFileById = new Map(site.files.map((file) => [file.id, file]))
  const authoredFileByWorkspacePath = new Map(
    [...entryPointByFileId.entries()].flatMap(([fileId, absolutePath]) => {
      const file = authoredFileById.get(fileId)
      return file
        ? [[toPosixPath(relative(rootDir, absolutePath)), file] as const]
        : []
    }),
  )

  if (
    error &&
    typeof error === 'object' &&
    'errors' in error &&
    Array.isArray((error as { errors: unknown }).errors)
  ) {
    return (error as { errors: Array<{ text?: string; location?: { file?: string; line?: number; column?: number } }> }).errors
      .map((item) => {
        const workspacePath = item.location?.file
          ? diagnosticPathInsideWorkspace(item.location.file, rootDir)
          : undefined
        const authoredFile = workspacePath
          ? authoredFileByWorkspacePath.get(workspacePath)
          : undefined
        return {
          code: 'runtime-bundle-error',
          severity: 'error' as const,
          message: item.text ?? 'Runtime script bundle failed',
          ...(authoredFile ? { fileId: authoredFile.id, path: authoredFile.path } : {}),
          ...(!authoredFile && workspacePath ? { path: workspacePath } : {}),
          ...(item.location?.line !== undefined ? { line: item.location.line } : {}),
          ...(item.location?.column !== undefined ? { column: item.location.column } : {}),
        }
      })
  }

  return [{
    code: 'runtime-bundle-error',
    severity: 'error',
    message: error instanceof Error ? error.message : 'Runtime script bundle failed',
  }]
}

function classicScriptDiagnostics(
  error: unknown,
  script: RuntimeScriptEntry,
): SiteRuntimeDiagnostic[] {
  if (
    error &&
    typeof error === 'object' &&
    'errors' in error &&
    Array.isArray((error as { errors: unknown }).errors)
  ) {
    return (error as { errors: Array<{ text?: string; location?: { line?: number; column?: number } }> }).errors
      .map((item) => ({
        code: 'runtime-bundle-error',
        severity: 'error' as const,
        message: item.text ?? 'Runtime script syntax check failed',
        fileId: script.file.id,
        path: script.file.path,
        ...(item.location?.line !== undefined ? { line: item.location.line } : {}),
        ...(item.location?.column !== undefined ? { column: item.location.column } : {}),
      }))
  }

  return [{
    code: 'runtime-bundle-error',
    severity: 'error',
    message: error instanceof Error ? error.message : 'Runtime script syntax check failed',
    fileId: script.file.id,
    path: script.file.path,
  }]
}

/**
 * The inline source map esbuild appends as the last thing in a built file.
 * Anchored to the end, so text inside the bundle that merely looks like a map
 * comment (an author's string, say) is never taken for it.
 */
const TRAILING_INLINE_SOURCE_MAP =
  /((?:\/\/|\/\*)# sourceMappingURL=data:application\/json;base64,)([A-Za-z0-9+/=]+)((?: \*\/)?\s*)$/

const EmittedSourceMapSchema = Type.Object(
  {
    sources: Type.Array(Type.String()),
    sourcesContent: Type.Optional(Type.Array(Type.Union([Type.String(), Type.Null()]))),
  },
  { additionalProperties: true },
)

/**
 * The text of a canvas-built file with its inline source map limited to
 * sources the build may read. The confinement plugin already stops esbuild
 * following input source maps; this is the second check on the way out, so the
 * map returned to the caller can only carry the site's own files and packages.
 * A map that cannot be read is cut off.
 */
function confineInlineSourceMap(
  text: string,
  absoluteOutputPath: string,
  isInsideRoots: BuildConfinement['isInsideRoots'],
): string {
  const match = TRAILING_INLINE_SOURCE_MAP.exec(text)
  if (!match) return text
  const [comment, opening, encoded, closing] = match
  const withoutMap = text.slice(0, text.length - comment.length)

  const parsed = safeParseJson(Buffer.from(encoded, 'base64').toString('utf8'), EmittedSourceMapSchema)
  if (!parsed.ok) return withoutMap

  const map = parsed.value
  const outputDir = dirname(absoluteOutputPath)
  const allowed = map.sources.map((source) => isInsideRoots(resolve(outputDir, source)))
  if (allowed.every(Boolean)) return text

  const confined = {
    ...map,
    sourcesContent: (map.sourcesContent ?? []).map((content, index) => (allowed[index] ? content : null)),
  }
  return `${withoutMap}${opening}${Buffer.from(JSON.stringify(confined)).toString('base64')}${closing}`
}

function selectedScriptByEntryPoint(
  selectedScripts: RuntimeScriptEntry[],
  entryPointByFileId: Map<string, string>,
  rootDir: string,
): Map<string, RuntimeScriptEntry> {
  const entries = new Map<string, RuntimeScriptEntry>()
  for (const script of selectedScripts) {
    const absolutePath = entryPointByFileId.get(script.file.id)
    if (!absolutePath) continue
    entries.set(toPosixPath(relative(rootDir, absolutePath)), script)
  }
  return entries
}

export async function buildSiteRuntimeScripts(
  input: BuildSiteRuntimeScriptsInput,
): Promise<SiteRuntimeBuildResult> {
  const runtime = normalizeSiteRuntimeConfig(input.site.runtime)
  let selectedScripts: RuntimeScriptEntry[]
  if (input.scriptSelection === 'all-enabled') {
    selectedScripts = collectAllEnabledRuntimeScripts(input.site, runtime)
  } else {
    selectedScripts = collectRuntimeScripts({
      files: input.site.files,
      runtime,
      page: input.page,
      target: input.target,
    })
  }

  if (selectedScripts.length === 0) return addressRuntimeBuild(emptyRuntimeBuild(), input.assetBasePath)

  const cache = input.buildCache
  if (!cache) {
    return addressRuntimeBuild(await buildSelectedRuntimeScripts(input, selectedScripts), input.assetBasePath)
  }
  const key = runtimeBuildKey(input, selectedScripts)
  let pending = cache.get(key)
  if (!pending) {
    pending = buildSelectedRuntimeScripts(input, selectedScripts)
    cache.set(key, pending)
  }
  return addressRuntimeBuild(await pending, input.assetBasePath)
}

async function buildSelectedRuntimeScripts(
  input: BuildSiteRuntimeScriptsInput,
  selectedScripts: RuntimeScriptEntry[],
): Promise<UnaddressedRuntimeBuild> {
  const moduleScripts = selectedScripts.filter((entry) => scriptFormat(entry) === 'module')
  const classicScripts = selectedScripts.filter((entry) => scriptFormat(entry) === 'classic')
  // Publish output is compressed; the canvas keeps the author's bytes so the
  // debugger maps to the source they are editing.
  const minifyOutput = input.target === 'publish'
  const classicBuild = await buildClassicRuntimeFiles(classicScripts, minifyOutput)
  const classicDiagnostics = classicBuild.diagnostics

  const packageJson = clonePackageJson(input.site.packageJson ?? DEFAULT_SITE_PACKAGE_JSON)
  const importAnalysis = analyzeRuntimeScriptImports(
    moduleScripts.map((entry) => entry.file),
    packageJson,
  )
  const staticDiagnostics = [
    ...classicDiagnostics,
    ...importAnalysis.diagnostics,
  ]
  const blockingDiagnostics = importAnalysis.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')
  if (blockingDiagnostics.length > 0) return emptyRuntimeBuild(staticDiagnostics)

  if (moduleScripts.length === 0) {
    if (classicDiagnostics.length > 0) return emptyRuntimeBuild(staticDiagnostics)
    return { files: classicBuild.files, scripts: classicBuild.assets, diagnostics: staticDiagnostics }
  }

  const workspace = await materializeSiteScriptWorkspace(input.site)
  try {
    const entryPoints = moduleScripts
      .map((entry) => workspace.entryPointByFileId.get(entry.file.id))
      .filter((entryPoint): entryPoint is string => Boolean(entryPoint))

    if (entryPoints.length === 0) {
      if (classicDiagnostics.length > 0) return emptyRuntimeBuild(staticDiagnostics)
      return { files: classicBuild.files, scripts: classicBuild.assets, diagnostics: staticDiagnostics }
    }

    const outputRoot = 'out'
    const splitRuntimeChunks = input.target === 'publish'
    // For `bundleTimeoutMs <= 0` we short-circuit before esbuild starts. A
    // `setTimeout(0)` race against a microtask-scheduled promise is
    // non-deterministic, and abandoning a live esbuild promise can surface as
    // an unhandled rejection after the temp workspace is cleaned up.
    const bundleTimeoutMs = input.bundleTimeoutMs ?? DEFAULT_BUNDLE_TIMEOUT_MS
    if (bundleTimeoutMs <= 0) {
      throw new Error(`runtime bundle timed out after ${bundleTimeoutMs}ms`)
    }

    const nodeModulesDirs = [
      ...(input.dependencyCache?.nodeModulesDir ? [input.dependencyCache.nodeModulesDir] : []),
      ...(input.dependencyNodeModulesDir ? [input.dependencyNodeModulesDir] : []),
    ]

    // Site scripts are authored by editor users. The bundler may read the
    // site's own script files and its locked packages, and nothing else on
    // the server.
    const confinement = confineBuildToRoots([workspace.rootDir, ...nodeModulesDirs])

    const buildPromise = esbuild.build({
      absWorkingDir: workspace.rootDir,
      assetNames: 'assets/[name]-[hash]',
      bundle: true,
      chunkNames: 'chunks/[name]-[hash]',
      entryNames: 'entries/[name]-[hash]',
      entryPoints,
      format: 'esm',
      logLevel: 'silent',
      metafile: true,
      nodePaths: nodeModulesDirs,
      outdir: outputRoot,
      platform: 'browser',
      plugins: [confinement.plugin],
      // Inline source maps for canvas preview keep runtime errors mappable
      // back to user code without serving separate .map assets. Publish
      // output stays minimal — the published surface is read-only and we
      // would otherwise emit map files that no one consumes.
      sourcemap: input.target === 'canvas' ? 'inline' : false,
      minify: minifyOutput,
      splitting: splitRuntimeChunks,
      target: ['es2020'],
      // Stops esbuild reading a `tsconfig.json` from disk. A site script file
      // can be named `tsconfig.json`, and its `extends` would otherwise be
      // followed to any path without passing through the plugin above.
      tsconfigRaw: '{}',
      write: false,
    })
    buildPromise.catch(() => {
      // Promise.race can return the timeout first. esbuild has no public abort
      // API for one-shot builds, so drain its eventual rejection instead of
      // letting Bun report it as an unhandled test/process error.
    })

    // Race esbuild against a timeout so a pathological build cannot stall the
    // request indefinitely. esbuild has no public abort API for one-shot
    // builds; if the timeout fires first the build promise still settles
    // later but we have already abandoned its result and torn down the
    // workspace via the outer finally.
    let build: Awaited<typeof buildPromise>
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(
        () => reject(new Error(`runtime bundle timed out after ${bundleTimeoutMs}ms`)),
        bundleTimeoutMs,
      )
    })
    try {
      build = await Promise.race([buildPromise, timeoutPromise])
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle)
    }

    const files = build.outputFiles.map((file) => {
      const path = toPosixPath(relative(`${workspace.rootDir}/${outputRoot}`, file.path))
      // Only the canvas target carries a source map.
      const content = input.target === 'canvas'
        ? confineInlineSourceMap(file.text, file.path, confinement.isInsideRoots)
        : file.text
      return {
        path,
        content,
        bytes: content === file.text ? file.contents : textEncoder.encode(content),
        contentType: contentTypeForPath(path),
      }
    })
    const outputPaths = new Set(files.map((file) => `${outputRoot}/${file.path}`))
    const selectedByEntryPoint = selectedScriptByEntryPoint(
      moduleScripts,
      workspace.entryPointByFileId,
      workspace.rootDir,
    )

    const moduleAssetScripts = Object.entries(build.metafile.outputs)
      .map(([
        outputPath,
        output,
      ]): UnaddressedRuntimeBuild['scripts'][number] | null => {
        if (!output.entryPoint) return null
        const script = selectedByEntryPoint.get(output.entryPoint)
        if (!script || !outputPaths.has(outputPath)) return null
        return {
          fileId: script.file.id,
          path: outputPath.slice(outputRoot.length + 1),
          format: 'module' as const,
          placement: script.config.placement,
          timing: script.config.timing,
          priority: script.config.priority,
        }
      })
      .filter((script): script is UnaddressedRuntimeBuild['scripts'][number] => script !== null)

    if (classicDiagnostics.length > 0) return emptyRuntimeBuild(staticDiagnostics)

    return {
      files: [...files, ...classicBuild.files],
      scripts: [...moduleAssetScripts, ...classicBuild.assets],
      diagnostics: staticDiagnostics,
    }
  } catch (error) {
    return emptyRuntimeBuild([
      ...staticDiagnostics,
      ...esbuildDiagnostics(error, input.site, workspace.rootDir, workspace.entryPointByFileId),
    ])
  } finally {
    await workspace.cleanup()
  }
}
