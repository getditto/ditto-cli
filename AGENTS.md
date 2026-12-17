# AGENTS.md — `dittosh` CLI (`@dittolive/cli`)

## What this is

The Ditto CLI: an npm/Homebrew-installable TypeScript CLI (binary `dittosh` — renamed from `ditto` to avoid clashing with the macOS/Linux `ditto` tool) whose first command group, `dittosh dql`, runs DQL statements against a local, offline-only Ditto store. Canonical spec: `plans/SDKS-4855-dql-cli-tool.md`. Working checklist: `plans/SDKS-4855-implementation-plan.md` (tick boxes as work lands).

## Hard rules (from the spec — do not regress)

- **No credentials needed to learn DQL; Ditto Server needs the user's own.** The local store (`dql`, `tutorial`, datasets, bench) is offline-only and needs no account: never call `startSync()`, no `--sync`, no user-supplied SDK credentials (`--app-id`/`--license`, config commands). Every install shares one app ID — sync would leak data between users on a LAN. Talking to a Ditto Server or Ditto Operator (`server`, `operator` groups) requires credentials the user provides (API key, JWT, operator token) via flags, env, or a cwd `.env`. Those are plain HTTPS clients: they never start sync, never touch the local store or the embedded SDK token, and never save credentials themselves.
- **Dev credentials:** repo-root `.env` (`DATABASE_ID`, `OFFLINE_TOKEN`, `EXPIRE_ON`; aliases `DQL_OFFLINE_LICENSE`/`DITTO_APP_ID`), gitignored, honored only in dev builds. Release builds (`RELEASE=true npm run build`) ignore env credentials and use the stamped, obfuscated embedded token (`scripts/stamp-token.ts`, M8).
- **Server credentials (`dittosh server`):** `--url`/`--api-key` flags > shell env `DITTOSH_SERVER_URL`/`DITTOSH_SERVER_API_KEY` (aliases `DITTO_CLOUD_URL`/`DITTO_API_KEY`) > cwd `.env`. Missing → exit 3. The API key is never printed and is redacted from error messages. A `server login` token (`--token`/`DITTOSH_SERVER_TOKEN`, same layers) replaces the API key; both set in any layers → exit 2. `server login` reads the app token from `--app-token -`, `DITTOSH_SERVER_APP_TOKEN`, or a hidden prompt, prints the HTTP token, and never saves it. Every secret name must match `isSecretEnv`/`redactArgv` (`src/support/redact.ts`).
- **Operator credentials (`dittosh operator`):** `--operator-url`/`--operator-token`/`--namespace`/`--big-peer` > shell env `DITTOSH_OPERATOR_URL`/`_TOKEN`/`_NAMESPACE`/`_BIG_PEER` > cwd `.env` > defaults (`http://localhost:8080`, namespace `ditto`). Missing token or Big Peer → exit 3. The token is a Kubernetes token with the `portal-self-managed` audience; never printed, redacted like the server key. `api-keys create` prints the new key once on stdout (never stderr, never saved).
- **stdout is sacred.** Query results are the only thing on stdout (JSON when piped). Progress, warnings, banners, SDK logs → stderr. Never break this (jq composability is a feature).
- One DQL statement per `store.execute` call; no trailing `;`.
- Exit codes: `0` ok · `1` query/DQL/API error · `2` usage · `3` platform/token/server-config/auth/connection · `4` data-dir lock.
- Colors off when `NO_COLOR`, `CI`, `--no-color`, or non-TTY.

## Layout

- `src/cli/` — commander entry (`index.ts`), injected version (`version.ts`, tsup `define`), `groups/` per command group (`dql`, `server`, `operator`, `cluster`, `skills`, `system`, `tutorial`)
- `src/cli/groups/server/` — `dittosh server` wiring: `common.ts` (flags/connect/error mapping/confirm), `store.ts` (execute/remote-execute), `attachments.ts` (v5 default, `--wait`), `rbac.ts` (roles/users), `webhooks.ts`, `revocations.ts`, `login.ts` (JWT `http_login`; app-token sources), `legacy.ts` (pre-DQL find/findbyid/count/write; `$args.name`, not `:name`; write batches are not atomic), `doctor.ts`. Thin glue; logic lives in `src/server/`.
- `src/cli/groups/operator/` — `dittosh operator` wiring: `common.ts` (flags/connect/usage errors/`--body` readers), `doctor.ts` (config → connection → auth checks), `index.ts` (apps, api-keys, providers, replications, data-bridges). Reuses the server group's `withServerErrors`/`confirmDestructive`.
- `src/operator/` — Ditto Operator management API: `config.ts` (flags > shell env > cwd `.env` > defaults; loopback-only http), `client.ts` (`OperatorClient` on `HttpCore`; plain-text errors, raw-text API key, `DELETE` for providers, update-bug hint (0.18.1 through 1.0.0-experimental.4)), `bodies.ts` (flag → body builders and client-side `--body` validation; auth providers in the operator's tagged wire form, not the spec's).
- `src/cli/groups/cluster.ts` + `src/cluster/` — `dittosh cluster`: `profiles.ts` (pinned classic/vnext table), `keys.ts` (API key = 10-char prefix + fixed segment + 40-char body; scrypt hash of the body, tested against the guide's pair), `generate.ts` (pure: values, manifests, `.env`, README, numbered steps; snapshot-tested), `check.ts` (read-only preflight with an injectable kubectl/helm runner). **Never runs anything that changes a cluster**: it writes files and prints commands. Live record: `docs/testing-cluster.md`.
- `src/http/core.ts` — shared HTTPS transport for every remote client (`HttpCore`: injectable `FetchLike`, timeouts, connection/timeout/API error mapping and exit codes, bearer redaction, `parseErrorBody` for all known error envelopes, fail-closed shape checks).
- `src/server/` — portal HTTP API: `config.ts` (flags > shell env > cwd `.env`; URL normalize; sources), `client.ts` (`PortalClient` on `HttpCore`; `PortalApiError`/`PortalConnectionError`/`PortalTimeoutError` are the shared error classes; RBAC error hints), `run.ts` (execute/remote-execute rendering through `src/render/`), `attachments.ts` (`--wait` 404 retry with backoff, injectable clock), `login.ts` (`http_login` form POST, fail-closed `{httpToken, tokenExpiry}` check, login error hints), `legacy.ts` (legacy flag parsing, `--commands` validation, documents → rows). `config.ts` also resolves the bearer (API key or token) and reads a JWT's `exp` for display.
- `specs/` — vendored public OpenAPI specs (Ditto Server, Operator) + `extra-endpoints.json` (portal/docs-only endpoints). `tests/unit/api-coverage.test.ts` maps every endpoint to a CLI command (or a `notServed` reason checked live); refresh with `npm run specs:sync`.
- `src/config/` — data-dir resolution (`--data-dir` > `DITTOSH_DATA_DIR` > OS default), config dir (`DITTOSH_CONFIG_DIR` > OS default; env-paths caches homedir at module load, so tests must use this override, not `$HOME`), persisted state (one-time warnings, update cache)
- `src/identity/` — token loading (dev env / release reassembly), expiry
- `src/ditto/session.ts` — the only SDK touchpoint: init/open/close, log taming, lock mapping; enables the startup-gated `system:metrics` exporter (`systemParameters`)
- `src/tutorial/` — `dittosh tutorial`: Markdown walkthrough as structured blocks (`content.ts`, runnable blocks executed by `tests/e2e/tutorial.test.ts`); `--topic server` renders `server-content.ts` (Ditto Server walkthrough; writes only to the scratch collection `dittosh_tutorial`; runnable blocks run against a mock server in the same e2e file, and `tests/unit/tutorial-server.test.ts` checks every `dittosh server|operator|cluster` command and flag in it against commander) and interactive DQL lessons (`lessons.ts` by level, `runner.ts`, `lesson-eval.ts`; every sample answer verified in `tests/integration/lessons.test.ts`). The full-screen lesson view is Ink + React in `src/tutorial/ui/` (`app.tsx` screen, `components.tsx`, `context.tsx` provider for the runner/store, pure `editor.ts`/`layout.ts`/`store.ts`/`help.ts` (right drawer: help, or the data view from `src/tutorial/schema.ts`)/`outline.ts` (left lesson sidebar); tests in `tests/unit/tutorial-ui.test.ts` with a fake TTY). It is lazy-loaded (`await import`) so Ink/React never load for other commands; `--plain` or a <60×20 window uses the node:repl shell. Wiring: `src/cli/groups/tutorial.ts`, `tutorial-repl.ts`
- `src/bench/` — `dittosh dql bench` (wiring: `src/cli/groups/dql/bench.ts`; also `dataset run --runs/--warmup`): benchmark file parsing (`spec.ts`, the dql-metrics-benchmark `benchmarks.json` format), the timed runner (`runner.ts`: pre → warmup → reset+timed run+after-each → post), stats matching the benchmark runners (`stats.ts`: floor-indexed p95/p99, adaptive ~250 ms warmup), and `--example` sample files from the dataset catalogs (`example.ts`). User docs: `docs/benchmarking.md`
- `src/support/` — diagnostics for bug reports: `dittosh doctor --report` (wiring: `src/cli/groups/doctor.ts`, shared by `dittosh doctor` and `dittosh dql doctor`) gathers a redacted report (`report.ts`, `redact.ts`) and archives it as .tar.gz (`archive.ts`); `sdk-bundle.ts` requests the SDK 5.2 support bundle (`EXECUTE FUNCTION system_request_support_bundle()` → attachment token → `DittoSession.saveAttachment`; rate limit 3/10 min per store → falls back to the newest in `system:support_bundles`; also `dittosh dql support-bundle`); `last-error.ts` tails stderr and saves the last failed command to `<config dir>/last-error.json` (written from `src/cli/index.ts`). `--debug`/`DITTOSH_DEBUG` enables SDK logs (native logger writes to stderr). Never put the token or document contents in a report. User docs: `docs/troubleshooting.md`
- `src/metrics/` — `system:metrics` row parsing and section grouping (REPL `.metrics`, rendered by `src/render/metrics.ts`)
- `src/query/` — statement classifier, splitter, param binding, result extraction, row cap
- `src/render/` — table (terminal-width fitting)/JSON/CSV/markdown/HTML/vertical, pager (`$PAGER`/`less`, `--no-pager`/`DITTOSH_NO_PAGER`), `-o/--out`, (M4: explain/profile/advise renderers)
- `datasets/` — vendored benchmark suite definitions (movies, retail, retail-joins, pos); **no generated data ever committed**
- `scripts/` — `spike-a.mjs` (SDK verification), `stamp-token.ts` (M8)
- `tests/unit|integration|e2e` + `tests/setup/env.ts` (loads `.env`) + `tests/helpers/`

## Commands

```bash
npm run dev -- <args>      # run the CLI from source (tsx, loads .env)
node --env-file=.env dist/cli.js <args>   # run the built bundle with dev credentials
npm run build              # tsup dev build → dist/cli.js
npm run stamp:token        # stamp build/token-chunks.ts from .env (obfuscated; gitignored)
RELEASE=true npm run build # release build (env credentials disabled; needs stamp:token first)
npm test                   # all vitest projects
npm run test:unit|test:int|test:e2e
npm run typecheck          # tsc --noEmit
npm run lint               # biome check
npm run spike:a            # SDK init/token/DQL smoke script
npm run specs:sync         # refresh specs/*.openapi.json from docs.ditto.live (--check: exit 1 if stale)
scripts/install-release.sh # stamp token → RELEASE=true build → npm i -g . (installs `dittosh` globally)
npm run release:homebrew   # real `brew install` of the release formula: this Mac + Linux arm64/x64 in Docker (`scripts/test-homebrew.sh mac --keep` leaves the Mac install to try)
```

## User phrasing worth knowing

- **"build a new version and install it"** = run `scripts/install-release.sh` — a *release* build (stamped token, env credentials disabled) installed globally on this machine so the user can test `dittosh` directly. Not a dev build, not a version-number bump.

## Testing conventions

- **unit** (`tests/unit`): no SDK. Fast; snapshot-friendly (`FORCE_COLOR=0` in setup). Server-group tests inject a mock `FetchLike` via `registerServerGroup(cmd, { fetchImpl })` — no network; they scrub `DITTOSH_SERVER_*`/`DITTO_CLOUD_URL`/`DITTO_API_KEY` (operator tests: `DITTOSH_OPERATOR_*`, via `registerOperatorGroup(cmd, { fetchImpl })`) and `chdir` to an empty tmpdir because `tests/setup/env.ts` loads the repo `.env` (which may hold REAL portal credentials).
- **integration** (`tests/integration`): real offline Ditto in a fresh tmpdir per file. Skip-gated on dev credentials via `tests/helpers/credentials.ts` (`hasDevCredentials`, `NO_CREDENTIALS`). `fileParallelism: false` — the native module holds process-wide state.
- **e2e** (`tests/e2e`): execa spawning `node --import tsx --env-file=.env src/cli/index.ts`. Assert exit codes and both stdout/stderr separately. Each test uses its own tmp `-d` data dir. `server.test.ts` runs a local `node:http` mock Ditto Server (`operator.test.ts` a mock operator); spawns pass an explicit env with execa **`extendEnv: false`** (the v10 name — v9's `extend`) so real `.env` credentials never leak into a test run.
- New user-facing command ⇒ e2e coverage. New logic ⇒ unit coverage. New SDK behavior ⇒ integration coverage.
- **Coverage is a hard gate: ≥ 85%** statements/branches/functions/lines, enforced by `npm run coverage` (unit + integration projects, thresholds in `vitest.config.ts`) and in CI. `src/cli/index.ts` (process entry) is excluded deliberately — e2e covers it; v8 can't see subprocesses. Keep CLI glue thin: logic lives in injectable, unit-testable modules (see `doctor.ts`, `batch.ts`, `repl-core.ts`, `run.ts`).

## Releases

- `.github/workflows/release.yml` publishes existing `v*` tags to npm and GitHub,
  then updates the Homebrew tap for stable releases. Branch merges do not publish.
- Keep `package.json`, `package-lock.json`, and `releases/vX.Y.Z.md` in sync before
  tagging. Release notes are required and become the GitHub release body.
- `npm run release:check` verifies stamping, packaging, and installation with an
  intentionally invalid fixture license; it does not publish or exercise DQL.
- The Homebrew formula (`formula()` in `scripts/release.ts`) deletes the Ditto
  SDK's native binaries for other platforms after `npm install`. Changing the
  formula ⇒ run `npm run release:homebrew` (real `brew install` on this Mac +
  Linux arm64/x64 in Docker) before tagging. How it works and its caveats:
  `docs/publishing.md` → "The Homebrew formula".
- Follow `docs/publishing.md` for setup, platform checks, and partial-release
  recovery. Never overwrite a published npm version or move a release tag.

## Known platform facts

- SDK `@dittolive/ditto@5.3.0` native matrix: macOS arm64, Linux x64/arm64, Windows x64 (no darwin-x64).
- `DittoConfig(appId, { mode: "smallPeersOnly" }, dir)` + `Ditto.open` + `setOfflineOnlyLicenseToken` — verified (Spike A). EXPLAIN → first item `plan`; PROFILE → trailing `~request_profile` item.
- The native tracing bootstrap writes ~7 WARN/INFO lines to **stderr** at `sdk.init()` (fd-level, not suppressible from JS). Cosmetic only; stdout is clean.
- Two processes on one data dir → "File already locked" → mapped to `LockError` (exit 4).
- Portal HTTP API (verified live on the retail app): Big Peer requires `FROM` in SELECT (`SELECT 1` → 400), so `server doctor` probes with `system:collections`; GET `/auth/roles` answers two wire shapes (bucketed + cursor-paged) — both normalized.
