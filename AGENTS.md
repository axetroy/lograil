# AGENTS.md

Guidance for AI coding agents working on **lograil** — a high-performance, secure universal logging library for Web, Node.js and Electron (all first-class runtimes, extensible to other platforms via plugins).

## Project overview

- **lograil** is a TypeScript logging library with a layered architecture: `Core (Logger) -> Pipeline (Filter/Processor/Formatter) -> Transports`, isolated from runtime differences by `Runtime Adapters`, extended by `Plugins`, enriched by `Context`.
- Source layout (`src/`): `core/`, `pipeline/`, `transport/`, `runtime/`, `plugin/`, `context/`, plus `types.ts` and the `index.ts` public API.
- It ships dual-module builds (ESM + CJS) and is consumed as a zero-config `logger` that auto-detects its runtime (Electron main/renderer, Node, Web).
- Package manager is **pnpm** (version pinned in `package.json`). Node `>=18` (CI tests Node 20 on Ubuntu, Windows and macOS).

## Setup commands

- Install deps: `pnpm install` (normal CI jobs set `ELECTRON_SKIP_BINARY_DOWNLOAD=1`; the optional Electron integration job downloads the binary)
- Run tests: `pnpm test` (vitest, single run)
- Typecheck: `pnpm typecheck` (src) and `pnpm typecheck:test` (tests)
- Lint: `pnpm lint`
- Format: `pnpm format` (Prettier), check with `pnpm format:check`
- Build: `pnpm build` (emits `dist/esm` and `dist/cjs`)
- Benchmarks: `pnpm bench`
- Docs dev: `pnpm docs:dev` (VitePress, `docs/`)

## Code style

- **TypeScript** with `strict: true`, `noUnusedLocals`, `noUnusedParameters`, `noImplicitOverride` all enabled — code must be type-clean.
- **Prettier** is the formatter (enforced via ESLint's `prettier/prettier` rule). Config: `singleQuote: true`, `semi: true`, `trailingComma: 'all'`, `printWidth: 100`, `tabWidth: 2`. Run `pnpm lint` to validate both lint and formatting.
- Prefer **type-only imports** (`import type`) — enforced by `@typescript-eslint/consistent-type-imports`.
- Prefix intentionally unused variables/args with `_` (e.g. `(_ctx, msg) => …`).
- Avoid `any` where possible; it is a warning, not an error.
- Internal module imports use explicit `.js` extensions (ESM resolution style), e.g. `import { Logger } from './core/logger.js'`.

## Type checking

- Two separate typechecks must both pass:
  - `pnpm typecheck` — validates `src/` against `tsconfig.json` (strict, noEmit)
  - `pnpm typecheck:test` — validates `test/` against `tsconfig.test.json` (strict, noEmit)
- **`tsconfig.test.json`** extends `tsconfig.esm.json` with `rootDir: "."` and `include: ["src", "test"]` (excludes `test/fixtures`). It adds a `paths` override for `@opentelemetry/api` that **must point to the `.d.ts` file**, not `.js`. If you see TS7016 "Cannot find module '@opentelemetry/api'" after changing test config, check the paths value.
- **Module resolution**: `moduleResolution: "Bundler"` — package `types` fields resolve automatically; explicit `paths` overrides are only needed for peer dependencies with unusual layouts.
- **Common test‑type pitfalls** (from real CI fixes):
  1. `LogEntry.scope` is `string | undefined` — pass `undefined`, never `null`.
  2. `FileTransport.onError` is an **instance property** (inherited from the `Transport` interface), not a constructor option. Assign after construction: `t.onError = fn`.
  3. When mocking `process.send`, annotate the arrow‑function parameters explicitly and cast back to `typeof process.send` — the union type includes `Socket`/`Server` which make `cb` uncallable without a type assertion.
  4. `as unknown as <T>` casts erase the literal type — the target `T` must include every property the consumer actually calls (e.g. `postMessage` for `MessageTarget`).
  5. Dynamic optional peer dependencies (e.g. `await import('@opentelemetry/api')`) should use `.d.ts` path mappings when the package is a devDependency.

## Testing instructions

- Tests live in `test/` as `*.test.ts` and run with **Vitest** (`pnpm test`).
- Add or update tests for any behavior you change, including edge cases for filters, processors, formatters, transports, runtime adapters, and plugins.
- Run the full suite (`pnpm test`) and `pnpm lint` before considering a task done; CI runs lint → test → build on ubuntu/windows/macos across Node 20–26.
- For focused runs: `pnpm vitest run <path>` or `pnpm vitest run -t "<test name>"`.

## Architecture & contribution notes

- Keep the layering intact: core should not reach into runtime specifics; runtime differences belong in `runtime/` adapters.
- Public API surface is exported from `src/index.ts` — add new public exports there intentionally, and consider the `./*` subpath exports (`./core`, `./pipeline`, `./transport`, `./runtime`, `./plugin`, `./context`).
- The browser build swaps `runtime/electron-binding.js` for a browser-safe stub (see `package.json` `browser` field) — don't break that mapping.
- Prefer adding docs/examples in `docs/` (VitePress) and keep `README.md` concise for humans.

## Documentation wording

Write docs for a normal reader, not for insiders.

- Use plain, everyday language. Say what something does in one short sentence before naming it.
- Keep sentences short and direct. Prefer simple commands over long explanations.
- Don't pile up jargon. If a technical term is unavoidable, explain it in plain words the first time it appears (e.g. "transport（把日志送到哪里的出口，比如文件或控制台）").
- Keep the English and Chinese docs in sync — Chinese is the source of truth.

## Releasing

- **Core code changes require a Changeset.** Any modification to `src/` (core, pipeline, transport, runtime, plugin, context, types) must include a Changeset created with `pnpm changeset`. This is mandatory — do not skip it for bug fixes, performance optimizations, or behavior changes in core modules.
- Add a Changeset with `pnpm changeset` for each change that should be released.
- On pushes to `main`, `.github/workflows/release.yml` verifies the project, opens or updates a **Version Packages** pull request when Changesets are pending, and publishes after that PR is merged.
- npm publishing uses OIDC trusted publishing. Configure the npm trusted publisher for `axetroy/lograil`, workflow `.github/workflows/release.yml`, environment `npm`; do not use an `NPM_TOKEN` secret.
- GitHub Actions must be allowed to create pull requests. Latest docs also redeploy on pushes to `main` via `.github/workflows/docs.yml`.
- Do not commit to `dist/` (it is build output and gitignored via `files` in package.json).
