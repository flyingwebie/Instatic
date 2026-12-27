# Release Workflow

This maintainer guide covers publishing Instatic Docker images.

End users do not need this page to deploy Instatic. They follow [railway.md](railway.md), [render.md](render.md), [vps.md](vps.md), or [docker-image.md](docker-image.md). Maintainers use this page to keep their repository's GHCR release tags aligned with source tags and deployment templates. Upstream publishes `ghcr.io/corebunch/instatic`; this fork publishes `ghcr.io/flyingwebie/instatic`.

---

## TL;DR

Release image tags:

```txt
ghcr.io/corebunch/instatic:latest
ghcr.io/corebunch/instatic:<semver>
ghcr.io/corebunch/instatic:<major>.<minor>
ghcr.io/corebunch/instatic:<major>      (from 1.0.0 on)
```

Every tag is a multi-architecture manifest covering `linux/amd64` and `linux/arm64`.

Release flow:

1. Keep `main` releasable.
2. Update deployment docs that intentionally pin the semver image tag.
3. Tag a version, e.g. `v0.0.1`.
4. GitHub Actions checks the tagged changelog section and runs `bun run build`. On this fork, `bun test` and `bun run lint` run locally before a PR merges; the fork has no test, lint, or E2E workflows.
5. GitHub Actions builds `Dockerfile` once per architecture, each on a native runner, and pushes each build to GHCR by digest (untagged).
6. GitHub Actions merges the two digests into one manifest and tags it with the semver tag, the minor tag, the major tag (from `1.0.0` on), and `latest`. If either architecture fails, no tag moves and no release page is created.
7. GitHub Actions creates the release page from the matching dated section in the tagged `CHANGELOG.md`, appends GitHub’s new contributor credits and comparison link when available, then uploads the release bundle and server downloads.

## Publishing from flyingwebie/Instatic

Releases are automatic. Every push to `main` (a merged PR) runs `.github/workflows/auto-release.yml`, which calls `scripts/prepare-release.ts` to decide what to do:

| Merged change | Result |
| --- | --- |
| `package.json` holds a version with no `v<version>` tag (a hand-prepared release PR) | Release that version as-is |
| PR title type `feat`, `fix`, `perf`, or `revert` | Bump the patch version (the minor for a `!` breaking change), move `## Unreleased` changelog notes under a dated heading (or use the PR title when there are none), commit `chore(release): <version>` to `main`, and release |
| Anything else (`docs`, `chore`, `test`, `refactor`, upstream syncs) | No release; the change ships with the next one |

The decision reads the PR title, so PR titles must stay Conventional Commits. To write richer release notes than the PR title, add them under `## Unreleased` in `CHANGELOG.md` in the feature PR itself.

After tagging, the workflow calls `.github/workflows/release.yml` directly (a tag pushed with `GITHUB_TOKEN` does not trigger other workflows). Pushing a `v*.*.*` tag by hand still runs `release.yml` the old way, for re-running a failed release.

Open the repository's [Auto Release workflow](https://github.com/flyingwebie/Instatic/actions/workflows/auto-release.yml). Wait for **Verify** (changelog check + build), both **Build GHCR Image** jobs (amd64 and arm64) and **Publish GHCR Image** to succeed. The image job publishes:

```txt
ghcr.io/flyingwebie/instatic:<version>
ghcr.io/flyingwebie/instatic:<major>.<minor>
ghcr.io/flyingwebie/instatic:<major>
ghcr.io/flyingwebie/instatic:latest
```

The remaining jobs upload the install bundle and runnable server artifacts to the GitHub Release. Let the whole workflow finish before treating the release as complete.

Upstream syncs bring CoreBunch's `package.json` version and changelog with them. From 1.0.0 the fork carries the upstream version it was synced with; fork-only releases bump the patch version from there.

For an existing Coolify Postgres installation, use [`docker-compose.coolify.flyingwebie.yml`](../../docker-compose.coolify.flyingwebie.yml) in the same resource, retaining its volumes, credentials, and secret key. Set `INSTATIC_VERSION=<version>` (or leave it unset to follow `latest`), pull the image, and redeploy. See [coolify.md](coolify.md) for the deployment details.

## Pre-Tag Template Updates

Before tagging a release, update `package.json` and `CHANGELOG.md` to the release version. For an upstream release, also update the checked-in deployment guides that intentionally pin the CoreBunch image:

```txt
docs/deployment/README.md
docs/deployment/docker-image.md
docs/deployment/railway.md
```

Keep those upstream image examples at an existing upstream version when publishing a fork release. The release bundle rewrites its own copies to the fork's image owner and tagged version.

The checked-in Render Blueprints use `ghcr.io/corebunch/instatic:latest` for new one-click installs. `scripts/build-release-bundle.ts` rewrites the release-bundle copies to the semver image tag automatically.

After the release image is published, copy the two Render Blueprint files into the dedicated template repositories as their root `render.yaml` files when their non-versioned template configuration changes:

```txt
corebunch/instatic-render-sqlite
corebunch/instatic-render-postgres
```

## Tag A Release

```sh
git tag v0.0.1
git push origin v0.0.1
```

The release workflow publishes:

```txt
ghcr.io/corebunch/instatic:0.0.1
ghcr.io/corebunch/instatic:0.0
ghcr.io/corebunch/instatic:latest
```

From `1.0.0` on it also moves the major tag, so `v1.2.3` publishes `:1.2.3`, `:1.2`, `:1`, and `:latest`. Pre-1.0 tags never publish `:0`.

A prerelease tag such as `v1.0.0-rc.1` publishes `:1.0.0-rc.1` only. It does not move `:latest`, the minor tag or the major tag, and its GitHub release is marked as a pre-release, so new installs and anything that follows the latest release stay on the last stable version. It still needs its own dated `CHANGELOG.md` section (`## 1.0.0-rc.1 - <date>`) and the matching `version` in `package.json`.

It also uploads:

```txt
instatic-0.0.1-release-bundle.tar.gz
instatic-server-0.0.1-darwin-arm64.tar.gz
instatic-server-0.0.1-darwin-x64.tar.gz
instatic-server-0.0.1-linux-x64.tar.gz
instatic-server-0.0.1-windows-x64.tar.gz
instatic-server-0.0.1-checksums.txt
instatic-cms-plugin-sdk-0.0.1.tgz
```

`instatic-cms-plugin-sdk-<version>.tgz` is the `@instatic-cms/plugin-sdk` package:
the plugin SDK and the `instatic-plugin` CLI for plugin projects outside this
repo, built by `bun run sdk:pack`. See
[plugin-system.md](../features/plugin-system.md) → "Working outside the
Instatic checkout".

Upstream can also stage that file on npm. This fork leaves that job out: the
`@instatic-cms` scope is upstream's, and scaffolded plugins depend on the
release asset of this repository, not on npm.

The `instatic-server-*` assets are per-platform **runnable server artifacts**: a
`bun build --compile` single-file server binary (Bun runtime, sharp/libvips,
and the QuickJS plugin-sandbox WASM all embedded) plus the built admin `dist/`.
They are built by `bun run release:server-artifacts` (`scripts/build-server-artifact.ts`)
on a macOS arm64 runner, which cross-compiles every target. Tooling that
installs releases should treat a release as artifact-enabled only when these
assets are present, and verify the sha256 checksums file after download. The Windows artifact
self-extracts its libvips DLLs on boot into a per-version temp directory
(Bun embeds files under hashed names, which breaks by-name DLL resolution)
and preloads them bottom-up — `libvips-42.dll`, then `libvips-cpp-*.dll`,
then the sharp `.node` — because the Windows loader resolves by-name imports
from already-loaded modules but never searches a loaded DLL's own directory.
The C++ DLL is loaded via `kernel32.LoadLibraryW` rather than `bun:ffi`'s
`dlopen`: it exports only C++-mangled names, which cannot appear in the C
wrapper `bun:ffi` generates per requested symbol. jsdom and one of its
dependencies resolve their own files at runtime, which works in dev and fails on
boot inside the binary: jsdom reads `default-stylesheet.css` through `__dirname`
and resolves its synchronous-XHR worker with `require.resolve` (a compiled
binary bakes both as the build machine's absolute paths), and css-tree's ESM
build loads its data through `createRequire(import.meta.url)` (which resolves
against `/$bunfs`). `scripts/lib/serverArtifactPlugins.ts` inlines the
stylesheet, drops the worker (the server never issues synchronous XHR), and
routes `css-tree` to its CJS build, whose requires the bundler embeds.
`scripts/lib/serverArtifactPlugins.test.ts` compiles the production sanitizer,
checks the binary for the build machine's `node_modules` path, and boots it
with `node_modules` reads denied, so a regression fails `bun test` rather than
a release. esbuild, which the publisher runs at publish time, spawns a Go
binary it locates relative to `__dirname`; the artifact embeds the target's
binary, extracts it at boot to a per-version temp directory
(`scripts/lib/serverArtifactRuntime.ts`), and points `ESBUILD_BINARY_PATH` at
it. The compile itself fails if the finished binary still contains the build
machine's `node_modules` path.

The install bundle pins Compose defaults, environment examples, deployment documentation, and Render blueprints to the tagged image. In GitHub Actions, the image owner comes from `GITHUB_REPOSITORY_OWNER`, matching the image publishing job; local builds default to `corebunch`. Set that variable explicitly when building a fork release locally.

Release notes should link to:

- [railway.md](railway.md)
- [render.md](render.md)
- [vps.md](vps.md)
- [docker-image.md](docker-image.md)
- [backup-restore.md](backup-restore.md)

## Operator Update Command

Image-based VPS Compose installs update the app container without touching DB/uploads volumes:

```sh
docker compose -f compose.prod.yml pull app
docker compose -f compose.prod.yml up -d
```

SQLite installs include the SQLite override when running commands:

```sh
docker compose -f compose.prod.yml -f compose.sqlite.yml pull app
docker compose -f compose.prod.yml -f compose.sqlite.yml up -d
```

Railway installs should use Docker image source and Railway Image Auto Updates rather than connecting to this GitHub repository as a service source.

Render installs use image-backed Blueprints. Operators upgrade by changing the image tag in their Render service or by redeploying from an updated template repository.

## Source Build Testing

When testing a release candidate before publishing GHCR images, build from a source checkout:

```sh
docker compose -f compose.prod.yml -f compose.build.yml up -d --build
```

Or build and tag an image manually:

```sh
docker build -t ghcr.io/corebunch/instatic:dev .
INSTATIC_IMAGE=ghcr.io/corebunch/instatic:dev docker compose -f compose.prod.yml up -d
```

## GitHub Actions Shape

The release workflow should:

- check the tagged changelog section and run the build
- log in to GitHub Container Registry with `GITHUB_TOKEN`
- build `Dockerfile` for `linux/amd64` and `linux/arm64` on separate native GitHub-hosted runners
- merge the two per-architecture digests into one manifest
- tag that manifest with the semver tag and the minor tag for `v*` tags, plus the major tag from `1.0.0` on
- tag `latest` for tagged releases
- create a release bundle with the Compose files and deployment docs
- include the Render Blueprint templates in the release bundle
- build and upload the per-platform runnable server artifacts + checksums (macOS arm64 runner, cross-compiled)

The `image-build` job runs once per architecture on a native GitHub-hosted runner (`ubuntu-latest` and `ubuntu-24.04-arm`) and pushes its image by digest. The `image` job then merges the digests into the published manifest with `docker buildx imagetools create`. Nothing is built under QEMU, which made the original arm64 release gate too slow.

The per-architecture images stay in GHCR as untagged package versions that the tagged manifests point at. Do not delete untagged versions of the `instatic` package: a cleanup of them breaks every multi-architecture tag.

## Image Registry

GHCR is the published registry. The release workflow uses the repository owner's namespace: `ghcr.io/corebunch/instatic` for upstream and `ghcr.io/flyingwebie/instatic` for this fork. Deployment templates must select the same namespace as the source being deployed. There is no Docker Hub mirror; if one is ever wanted, add a `Mirror To Docker Hub` job plus `DOCKERHUB_USERNAME` / `DOCKERHUB_TOKEN` repository secrets.

## GHCR Visibility

After the first successful tagged release, open the package page for `ghcr.io/corebunch/instatic` in GitHub Packages and set visibility to public.

Verify anonymous pulls work:

```sh
docker logout ghcr.io
docker pull ghcr.io/corebunch/instatic:latest
```

## Related

- [deployment/README.md](README.md) — deployment overview
- [docker-image.md](docker-image.md) — runtime image contract
- [render.md](render.md) — Render Blueprint contract
- `Dockerfile` — image build
- `.github/workflows/auto-release.yml` + `scripts/prepare-release.ts` — release-on-merge decision, version bump, and tagging
- `.github/workflows/release.yml` — tag trigger (or call from auto-release), verification, and image/artifact publishing
- `compose.prod.yml` — production image consumer
- `docs/deployment/render/sqlite/render.yaml`, `docs/deployment/render/postgres/render.yaml` — Render Blueprint templates
