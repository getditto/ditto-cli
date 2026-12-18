# Plan: the portal's full HTTP API in `dittosh`

**Goal:** every public HTTP API the Ditto portal uses (Ditto Server and the
Operator) is reachable from the CLI, and the CLI can stand up a local classic or
vNext Big Peer with portal in one command to develop and test against. Tracked as
**M10** in `plans/SDKS-4855-implementation-plan.md`. Builds on M9 (`dittosh server`).

**Decisions (2026-12-16):** all of M10 ships in **PR #4** (`portal-support`);
public APIs only (no portal GraphQL); the AGENTS.md credentials rule is reworded
(Phase 0); the CLI generates local classic/vNext setups as YAML plus the commands
to run, and installs nothing itself (Phase F); Phase D is verified against such a
setup on this machine.

## Sources (checked 2026-12-16)

| Source | What it covers |
|---|---|
| `cloud-services` `portal/core/src/api/rpcClient.ts` (main `96abc94`) | Everything the portal (SaaS + self-managed) sends to Ditto Server |
| `cloud-services` `portal/core/src/api/operatorClient.ts` | Everything the self-managed portal sends to the Operator |
| `cloud-services` `docs/PORT-1016-saas-database-rbac.contract.md` | RBAC wire + error contract (applied in `5bcb9bc`) |
| `docs.ditto.live/cloud/http-api/api/openapi.json` ("Ditto HTTP RPC API 4.0.0") | Public spec: `store/{execute,find,findbyid,count,write}`, `sync/remote_execute` |
| `docs.ditto.live/ditto-server/operator/operator-api-spec.json` ("Operator Management API 1.0.0") | 21 operator endpoints |
| `docs.ditto.live/cloud/{revocations,webhook-security,http-api/attachments,http-api/auth-and-params}.md` | Documented endpoints that are not in either spec |
| `~/Developer/mintlify-docs/ditto-server/operator/{operator-quickstart,portal}.mdx` | Classic install: prerequisites, pins, BigPeer/BigPeerApp/BigPeerApiKey YAML |
| `oci://quay.io/ditto-external/ditto-operator` `1.0.0-experimental.4` (chart, pulled 2026-12-16) | vNext CRDs (`BigPeer*Config`), bundled sub-charts: Strimzi 0.49.0, psmdb-operator 1.23.0, KEDA, MCK; `kubeVersion >=1.32` |
| `~/Downloads/vnext-local-deployment-handoff` (Ditto `2694b914`, operator `f9f44592`) | Earlier vNext bring-up: built from private source, component charts; operator `docs/vnext.md` + `examples/vnext-*.yaml` |
| Skill `local-k8s-portal` (`references/ditto-specific.md`) | Working Colima/k3s recipe for this machine: pins, `k8s-token` audience `portal-self-managed`, ingress Host rules, port-forward failure modes |
| Notion "vNext Big Peer on Kubernetes" (pasted by the user 2026-12-16) | **Source of truth for the vNext profile.** Validated on K8s 1.36 with operator chart `1.0.0-experimental.1` and vNext images `2.1.0`: minimal vNext Big Peer (docstore + applier + API server; legacy store and Data API off), psmdb operator enabled, subscription servers reading Mongo, manual client-PEM secret, declarative API key |

## Inventory

Status: ✅ shipped (M9) · 🟡 shipped, needs a change · ❌ missing. **Phase E (2026-12-17): no ❌ rows left.**

### Ditto Server (Big Peer), app-scoped: `{cloud-url}/{app-id}/…`

| Endpoint | Portal | Public docs | CLI today | Phase |
|---|---|---|---|---|
| `POST /api/v{4,5}/store/execute` | ✅ | ✅ | ✅ `server execute` | — |
| `POST /api/v5/sync/remote_execute` | ✅ | ✅ | ✅ `server remote-execute` | — |
| `POST /api/v4/store/find` | ✅ | ✅ (legacy) | ✅ `server legacy find` | C |
| `POST /api/v4/store/findbyid` | ✅ | ✅ (legacy) | ✅ `server legacy findbyid` | C |
| `POST /api/v3/store/count` | ✅ | ✅ (legacy) | ✅ `server legacy count` | C |
| `POST /api/v4/store/write` (update/upsert/remove) | ✅ | ✅ (legacy) | ✅ `server legacy write` | C |
| `POST /api/v{4,5}/attachments/upload`, `GET …/attachments/{id}` | v4 | v5 | ✅ v5 default, `--api-version v4`, `get --wait` | A |
| `GET/POST/DELETE /api/v4/auth/roles[/{name}]` | ✅ | ❌ | ✅ `server roles` | — |
| `GET/PATCH/DELETE /api/v4/auth/users[/{id}]` | ✅ | ❌ | ✅ `server users` | — |
| `GET/POST/DELETE /api/v4/auth/webhook/secret` | ✅ | ✅ (delete body wrong) | ✅ `--not-before` | A |
| rotate webhook secret | `PATCH …/webhook/secret` | `POST …/webhook/secret/rotate` (404 live) | ✅ portal form, verified | A |
| `POST/GET /api/v4/auth/revocations` | ❌ | ✅ | ✅ `server revocations` | A |
| `POST {auth-url}/_ditto/auth/http_login` (JWT exchange) | ✅ | ✅ | ✅ `server login`, `--token` | B |

### Operator Management API: `{operator-url}/namespace/{ns}/bigPeer/{bp}/…`

| Resource | Endpoints | Portal | CLI today | Phase |
|---|---|---|---|---|
| Apps | `GET/POST app`, `GET/PUT/PATCH/DELETE app/{app}` | list/get/create/delete | ✅ `operator apps` | D |
| API keys | `GET/POST app/{app}/apiKey`, `GET/DELETE apiKey/{key}` | all | ✅ `operator api-keys` | D |
| Replication | `POST bigPeerReplication`, `GET/PUT/PATCH/DELETE bigPeerReplication/{name}` | none | ✅ `operator replications` | D |
| Data bridges | `GET/POST dataBridge`, `GET/DELETE dataBridge/{name}` | all | ✅ `operator data-bridges` | D |
| Auth providers | `POST provider`, delete `provider/{name}` | add/delete | ✅ `operator providers` (delete is `DELETE`) | D |

### Out of scope (decided)

- **Portal GraphQL backend** (`portal/server`): organizations, SaaS app creation,
  MongoDB connector, CDC config, metrics. Not a public API. **Excluded.**
- **CDC**: Kafka streaming, not HTTP request/response.

## Cross-cutting decisions

1. **Hard rule amendment (approved).** Reword AGENTS.md: *no credentials are
   needed to learn DQL* (the local store stays offline-only, embedded token,
   never `startSync()`, no `--app-id`/`--license`); *Ditto Server and the
   Operator require the user's own credentials*, used only for those HTTP calls
   and never passed to the SDK.
2. **No credentials on disk.** Tokens come from flags, env, or cwd `.env`, the
   same as M9. `server login` prints the token; it does not cache it. Revisit
   only if users ask.
3. **Secrets never in argv by default.** Every new secret input (app token for
   login, operator token, webhook secret) accepts env, `.env`, `-` (stdin), and a
   hidden TTY prompt. The flag form stays for scripts, with the `ps`/history
   warning. All names match `isSecretEnv` and `redactArgv` (`5bcb9bc`), so
   `doctor --report` and `last-error.json` stay clean. Add tests per new flag.
4. **One HTTP core, two clients.** Extract the transport from `PortalClient`
   (fetch, timeouts, `PortalTimeoutError`/`PortalConnectionError`, redaction,
   error-envelope parsing, fail-closed 2xx shape checks) into
   `src/http/core.ts`. `PortalClient` and a new `OperatorClient` both use it.
   Error envelopes to parse: `{message}`, `{error:{description}}`,
   `{error:{code,message,data}}` (public docs; **not parsed today**),
   `{code,message?}` (RBAC), and the operator's `{error,message}`.
5. **Spec coverage test.** Vendor both OpenAPI specs under `specs/` with a
   `scripts/sync-api-specs.ts` refresher, plus a hand-kept list of the
   doc-only and portal-only endpoints. A unit test maps every
   (method, path) to a CLI command and fails on an unmapped one, so "supports
   everything" stays true when the specs change.
6. **House contract unchanged:** stdout = results only; exit `0` ok · `1` API
   error · `2` usage · `3` config/auth/connection; destructive commands confirm
   (`-y`, TTY prompt, exit 2 when piped); rich `--help` with request shapes;
   unit (mock fetch) + e2e (node:http mock) for every command; 85% coverage gate.

## Phases

All phases land on `portal-support` (PR #4), in order, one or more commits each.
Phase F comes before Phase D's verification, because D is tested against the
cluster F creates.

### Phase 0: groundwork (small)

- [x] Extract `src/http/core.ts` from `PortalClient`; no behavior change (M9 tests pass untouched).
- [x] Parse the documented `{error:{code,message,data}}` envelope.
- [x] Vendor specs + `scripts/sync-api-specs.ts` + spec coverage test (`tests/unit/api-coverage.test.ts`: unmapped endpoints fail; not-yet-built ones are listed as pending by phase, and each phase moves its rows to a command).
- [x] AGENTS.md hard-rule rewording (approved wording above).

**Validated live (2026-12-16).** Built CLI before Phase 0 (`5bcb9bc`) vs after
(`069c372`), same 39 `server` scenarios against the SaaS app (repo `.env`) and the
local `retail` Big Peer (classic operator 0.18.1, ingress port-forward on 8081):
doctor, SELECT/params/EXPLAIN/v4, DQL error, remote-execute (usage + no peer),
attachment errors, roles/users/webhook-secrets, 401 with a bad key, INSERT/UPDATE/
DELETE, connection refused, a 2 s timeout, bad URL, no config. Exit code, stdout,
and stderr identical in all of them (the one diff was test ordering: the old build
ran the DELETE first). Attachment upload + download round trip byte-identical on
SaaS, both `-o` and piped (download now goes through `HttpCore.requestBytes`).
`HttpCore` called directly: legacy `/store/find` errors (`{message}`) on both
servers; the local operator API with a `portal-self-managed`-audience token: list
apps 200, invalid and missing app name 422, missing app 404, bad token 401 (exit 3).
**Finding:** the operator's 422 bodies are plain text, not the `{error, message}`
JSON in the portal's types; the raw-text fallback shows them in full.
**Finding:** the local `retail` Big Peer answers attachment upload with HTTP 500
"Internal error" in both builds (server side; SaaS works). Phase A's attachment
work must be verified on SaaS, or the local Big Peer's attachment storage fixed.
Negative checks: an unmapped endpoint fails `api-coverage.test.ts`; a changed
vendored spec makes `npm run specs:sync -- --check` exit 1.

### Phase A: finish the app API (small)

- [x] `server revocations create --filter <dql> --reason <text>`: always confirms (permanent, no delete endpoint); help text warns to reject the identity in the auth webhook first; prints `{_id, transactionId}`.
- [x] `server revocations list [--filter-contains s] [--limit n] [--cursor c]`: cursor paging note like `roles list`.
- [x] Attachments: `--api-version v4|v5`, default v5 (docs); `get --wait <seconds>` retries 404 with backoff (blob still arriving, per docs).
- [x] Webhook secrets: `--not-before` on `create` and `rotate`.
- [x] **Live check** rotate/delete wire forms (portal `PATCH` + flat body vs docs `POST …/rotate` + nested body). Keep what the server accepts; file a docs issue for the other.
- [x] e2e + unit; extend `docs/testing-server.md`.

**Validated (2026-12-16).** `npm run typecheck`, `npm run lint`, `npm test`
(79 files, 1325 tests) and `npm run coverage` (94.0 / 89.5 / 97.0 / 95.2) all
exit 0. Built CLI before Phase A (`84d6fcd`, scratchpad worktree) vs after, same
28 `server` scenarios against SaaS (repo `.env`) and the local `retail` Big Peer
(ingress port-forward on 8081, probed 200 several times before each run):
doctor, SELECT/params/EXPLAIN/v4, DQL error, remote-execute (usage + no peer),
attachment get (missing, malformed), roles/users list, webhook-secrets
list/create/rotate/delete against a missing and a non-webhook provider, bad date,
401 with a bad key, INSERT/UPDATE/SELECT/DELETE, connection refused, a 2 s timeout
(blackhole listener), bad URL, piped stdin, bad `--api-version`. SaaS: exit code,
stdout and stderr identical once transaction IDs are masked (attachment get now
goes to v5 with the same output). Local: identical except one intended change,
`webhook-secrets create` on a Big Peer without the route now adds "webhook
secrets are not available on this deployment" to the empty 404 (same exit 1).
New commands, SaaS: `revocations list` (empty, `--limit`, `--filter-contains`),
bad cursor → 400 "Cursor must be a valid UUID" (exit 1), `create` piped without
`-y` → exit 2 and nothing sent, field `deviceId` → 400 naming the allowed fields,
a DQL syntax error → 400 with the parser message; two real revocations created
(`userID == 'dittosh-phase-a-test-1797451369-{1,2}'`, throwaway identities,
`_id` `01a28073-4ccf-…` and `01a28073-4dcc-…`; **permanent on the SaaS dev app**)
and paged with `--limit 1` + the printed `--cursor`. Attachments: a 200 KB random
blob uploaded with v5 (default) and v4 (same id), downloaded byte-identical on
v5 `-o`, v5 piped, v4 `-o`, and `--wait 10` (no retry when present); `--wait 3`
on a missing id announces the retry and fails after ~3 s with "still missing
after waiting 3s" (exit 1); `--wait 0` / `--api-version v3` → exit 2. Webhook
`--not-before`: create against `__playgroundProvider` and a missing provider
reaches the server and gets its provider 400s; `--not-before` after `--not-after`
or unparseable → exit 2, no request. Local `retail` (1.59): revocations list and
create → empty 404 with the new "not available on this deployment" hint (exit 1);
attachment upload **and download** → HTTP 500 on v4 and v5 (server side; `--wait`
does not retry a 500); webhook create → the new hint, list → `[]`.
**Wire-form finding (SaaS):** the server routes only the portal's forms.
`PATCH /auth/webhook/secret` with a flat body reaches provider validation; the
docs' `POST …/secret/rotate` is a 404 (any body); the docs' nested DELETE body
fails with `400 Encoding Error: Bad JSON … invalid type: map, expected a string`.
The CLI keeps the portal forms; `POST …/rotate` is marked `notServed` in
`api-coverage.test.ts`. **Docs issue to file** (docs.ditto.live/cloud/webhook-security):
rotate is `PATCH /api/v4/auth/webhook/secret`; delete takes `secret`,
`notBefore`, `notAfter` flat beside `provider`.
**Not verified live:** the webhook-secret happy path (create → rotate → delete
returning real secrets). The SaaS dev app has no TokenWebhook provider (only
`__playgroundProvider`) and the local Big Peer has no webhook route. Covered by
unit + e2e against mocks; rerun `docs/testing-server.md` section 7 once a test
webhook provider is configured on the app.

### Phase B: JWT login (medium)

- [x] `server login --provider <name> [--auth-url <url>]`: reads the app's auth token from `--app-token -` (stdin), `DITTOSH_SERVER_APP_TOKEN` (shell env, cwd `.env`), or a hidden TTY prompt; `--app-token <value>` works with a `ps`/history warning; nothing usable → exit 2. POSTs form-encoded `appId` (last segment of the server URL), `token`, `provider` to `{auth-url}/_ditto/auth/http_login` with no `Authorization` header (default auth URL = server URL origin); validates `{httpToken, tokenExpiry}` fail-closed like the portal (`90fb352c`: non-empty string token, parseable expiry; also no inner whitespace); prints the token alone on stdout (`--format json`: `{httpToken, tokenExpiry}`), the expiry on stderr. Never cached.
- [x] Config: `--token` / `DITTOSH_SERVER_TOKEN` as an alternative bearer (flags > shell env > cwd `.env`). An API key and a token set in any layers → `CredentialConflictError`, exit 2, nothing sent. `server doctor` says which one is used and where from, and a JWT's `exp` (read unverified, display only), flagging `EXPIRED`.
- [x] Expired-token 401 hint: with a token, a 401 ends in `the token expired N ago (<ISO>); run "dittosh server login" again` (JWT past `exp`) or `the token was rejected (expired, revoked, or for another app); run …`. API-key 401s are unchanged.
- [x] Secrets: `DITTOSH_SERVER_TOKEN`, `DITTOSH_SERVER_APP_TOKEN`, `--token`, `--app-token` match `isSecretEnv`/`redactArgv` (tested); names ending in `URL` are no longer secret, so `--auth-url` stays readable in `last-error.json`; `last-error.json` also scrubs credential values from a cwd `.env`; `HttpCore` redacts extra secrets (the app token) besides the bearer.
- [x] `HttpCore`: optional bearer, `urlEncoded` bodies, and the auth service's `{result: "failure", reason, description, additionalDebugDescription}` error envelope (`reason` as the code).
- [x] Tutorial: short "Log in as a user instead" subsection after the API-key setup; README, `docs/testing-server.md` §10, AGENTS.md.

**Validated (2026-12-16).** `npm run typecheck`, `npm run lint`, `npm test`
(80 files, 1371 tests) and `npm run coverage` (94.0 / 89.6 / 96.8 / 95.1) all
exit 0. Built CLI before Phase B (`0c62116`, scratchpad worktree) vs after,
same 28 `server` scenarios against SaaS (repo `.env`) and the local `retail`
Big Peer (ingress port-forward on 8081, probed 200 four times before the runs):
doctor, SELECT/params/EXPLAIN/v4, DQL error, remote-execute (usage + bad
statement), attachment get (missing, malformed), roles/users list, webhook
list and create usage error, revocations list, 401 with a bad key (execute and
doctor), INSERT/UPDATE/SELECT/DELETE, connection refused, a 2 s timeout
(blackhole listener), cleartext URL, no config, piped batch, bad
`--api-version`, `--url` flag. Exit code, stdout and stderr **identical** on both
targets (transaction IDs and timings masked).
New commands, both targets: `login --provider __playgroundProvider` → `500 …
The stored config isn't a TokenWebhook` + the "not an Auth Webhook provider"
hint (exit 1); no app token piped → exit 2, nothing sent; `--format table` →
exit 2; API key + token (env/env and env/flag, execute and doctor) → exit 2;
a garbage token → 401 with the "token was rejected … server login again" hint
(exit 3), doctor shows `token set (shell env), expiry unknown (not a JWT)`.
`login --provider nosuch`: SaaS 401 `(InvalidCredentials) … Auth provider
'nosuch' not found` (exit 3); local 1.59 answers the same text as a 500 (exit 1).
**Happy path (local only).** Neither app has an Auth Webhook provider, so a
throwaway webhook (node:22-alpine Deployment + Service in `ditto`, accepting
`dittosh-ok-<s>` / read-only `dittosh-ro-<s>` tokens) was added to `BigPeer
retail` as provider `dittoshTestWebhook` (merge patch; no pod restarts), and
removed afterwards (spec diff-identical to the backup). Results: login via
stdin (`--format json`), env, cwd `.env`, argv (warns), and explicit
`--auth-url` all exit 0 with an 878-char ES256 JWT whose `exp` matches (to the second)
`tokenExpiry`; a webhook-rejected app token → 401 `(InvalidCredentials)` +
"the auth webhook rejected the app token" (exit 3). With the token:
`server doctor` all green (`token set (shell env), expires … (in 10 min)`,
`token accepted`); SELECT, `--token` flag SELECT, INSERT → SELECT → DELETE all
exit 0. An 8 s token: works fresh; after 15 s `execute` → 401 + `the token
expired 7 s ago (…); run "dittosh server login" again` (exit 3), doctor shows
`EXPIRED … (7 s ago)`. `last-error.json` after failing `--token <jwt>` and
`--app-token <value>` runs shows `[redacted]`; a scan of every captured stderr
and both `last-error.json` files found no token, app token, or API key.
`dittosh doctor --report` lists both new variables as `set (value hidden)`.
**Findings:** (1) `http_login` works only for Auth Webhook providers; the
anonymous `__playgroundProvider` cannot mint HTTP tokens, on SaaS or 1.59.
(2) Login errors use a fourth envelope, `{result, reason, description,
additionalDebugDescription}`; now parsed. (3) The endpoint lives at the auth
URL's root: `/<app-id>/_ditto/auth/http_login` is an nginx 404 locally.
(4) A read-only identity's INSERT is HTTP 200 with the warning "Insufficient
permissions to insert this document" and no mutation (the CLI prints the
warning and `OK`, exit 0). Consider failing such writes in a later phase.
**Not verified live:** the SaaS happy path (no Auth Webhook provider on the
dev app; rerun `docs/testing-server.md` §10 once one exists) and the hidden
TTY prompt (needs an interactive terminal; the resolver is unit-tested with
an injected prompt).

### Phase C: legacy store API (small–medium)

- [x] `server legacy find|findbyid|count|write` with the OpenAPI request schemas (`FindRequest`, `FindByIdRequest`, `CountRequest`, `WriteRequest`), versions as the portal uses them (count = v3, others = v4).
- [x] `write` takes `--upsert`/`--update`/`--remove` (remove confirms) or a raw `--commands @file.json` batch, validated client-side. ~~One transaction~~: the server runs a batch one transaction per command and stops at the first failure (see findings).
- [x] Help marks the group **legacy** and points to `server execute`; documents the live finding that `:param` placeholders are rejected (and a 400 for one gets a `$args.name` hint).
- [x] Results through the same renderers as `execute` (rows `{_id, ...fields}`; `-o`, `--format`, `--max-rows`, pager); `--txn-id` supported on find/findbyid/count.

**Validated live (2026-12-17).** Built CLI before Phase C (`1a73e0d`) vs after,
against the SaaS app (repo `.env`) and the local `retail` Big Peer (1.59,
ingress port-forward on 8081, probed repeatedly before each run). Gates: typecheck,
lint, `npm test` (82 files, 1,455 tests), `npm run coverage` (94.0 / 89.8 /
96.7 / 95.2) all exit 0.
**Unchanged:** the 28 Phase 0 scenarios and the 9 Phase B ones (login error
paths, API key + token conflict, garbage token, doctor) give identical exit
code, stdout, and stderr in both builds on both targets (the one diff is a
volatile transactionId in a doctor line the Phase B script does not mask).
**New, end to end (34 scenarios, same exit codes on both targets):** upsert
with a string id, an object id plus `--type views=counter`, and no id (server
generates one, not returned); `find` sorted, with `$args` (`-p`), paged
(`--limit 1 --offset 1`), `--types` (`{register|counter: {value}}` per field),
`--describe` (one `query_details` row), `-o out.csv`; `findbyid` string and
object ids, missing id → exit 1; `count` (v3) bare and `--format json`;
`--txn-id 1` → 0, a future `--txn-id` → HTTP 408 "Request Timeout" after ~3 s
(exit 1); `--update --set --increment` read back through `server execute`
(`color: "blue"`, `views: 2`); a DQL INSERT read through `legacy findbyid`; a
`--commands -` batch (upsert + update with `$args` + remove) refused without
`-y` (exit 2, nothing sent), then applied and read back via DQL; an invalid
batch → exit 2 before sending; remove without `-y` → exit 2; `remove --query
true -y` then `count` 0 and DQL `SELECT` `[]`; bad API key → 401, exit 3. Each
legacy command with a rejected `--token` → 401 + the "run dittosh server
login again" hint, exit 3, on both targets. No API key in any captured
output; every scratch collection counts 0 on both targets afterwards.
**Findings:** (1) Legacy queries take `$args.name`; `:name` is HTTP 400
``Invalid query: ParseError("Error while parsing: `== :n`")`` on SaaS and 1.59
(the OpenAPI text recommending `:param` is wrong). (2) A write batch is **not
atomic**: each command gets its own `transactionId`, and the server stops at
the first failing command with a 400 that does not say how far it got;
earlier commands stay committed (verified on both targets). The CLI warns on
a failing multi-command batch and validates `--commands` client-side first.
(3) Request bodies are strict: an unknown field is HTTP 400 `Encoding Error:
Bad JSON … unknown field`, as plain text. (4) `X-DITTO-TXN-ID` ahead of the
server waits ~3 s then answers 408 (also true of `execute`; a hint could
help). (5) `serializedAs: latestValuesAndTypes` combined with `describe` +
`sort` + `offset` answered 500 "failed to serialize fields" once on SaaS;
each alone works. (6) `--increment` on a field stored as a register replaces
it with a counter (`find --types` shows both).
**Not verified live:** the legacy commands with a real `server login` token.
Adding the throwaway webhook provider to `BigPeer retail` (the Phase B
recipe) was not permitted in this session; covered by the e2e mock (`count
--token`) and the rejected-token runs above.

### Phase D: `dittosh operator` (large)

New top-level group (different server and credentials from `server`).

- [x] Config: `--operator-url` / `DITTOSH_OPERATOR_URL` (self-managed default is a port-forward to `http://localhost:8080`; non-loopback `http://` rejected like M9), `--operator-token` / `DITTOSH_OPERATOR_TOKEN` (Kubernetes operator token), `--namespace` / `DITTOSH_OPERATOR_NAMESPACE` (default `ditto`), `--big-peer` / `DITTOSH_OPERATOR_BIG_PEER`; flags > env > cwd `.env`.
- [x] `operator doctor`: config → connection → auth (`GET …/app`).
- [x] `operator apps list|get|create|update|replace|delete` (`update` = PATCH, `replace` = PUT).
- [x] `operator api-keys list|get|create|delete`. `create` prints the key once; `--server-env` also prints ready-to-use `DITTOSH_SERVER_URL`/`DITTOSH_SERVER_API_KEY` lines for `dittosh server`.
- [x] `operator replications create|get|update|replace|delete`.
- [x] `operator data-bridges list|get|create|delete`.
- [x] `operator providers add|delete`. **Verified:** `POST provider/{name}` is 405; delete is `DELETE`, as the portal sends it.
- [x] Request bodies from the spec schemas: flags for common fields, `--body @file.json` for the full object, validated client-side before sending (auth providers in the operator's tagged wire form; see findings).
- [x] `docs/testing-operator.md` manual checklist, run against a setup generated by `dittosh cluster init` (Phase F): done 2026-12-17 on classic (operator 0.18.1) and vNext (1.0.0-experimental.1 and .4) setups; all 47 scenarios match the `retail` results, and every tested operator has the update bug (see Phase F).
- [x] README section, tutorial mention, AGENTS.md layout entry (and the operator-credentials rule).

**Validated live (2026-12-17).** Built CLI before Phase D (`3428483`) vs after.
Gates: typecheck, lint, `npm test` (86 files, 1,571 tests), `npm run coverage`
(94.3 / 90.4 / 96.9 / 95.4) all exit 0; `api-coverage.test.ts` has no pending
endpoint left (`POST …/provider/{name}` is `notServed`, 405 live).
**Unchanged:** every existing `dittosh server` scenario, on SaaS (repo `.env`)
and the local `retail` Big Peer (ingress port-forward on 8081, probed before
each run): the 28 Phase 0, 9 Phase B, and 34 Phase C scenarios give identical
exit code, stdout, and stderr in both builds on both targets (142 runs;
volatile transaction IDs, generated IDs, and temp paths masked).
**New, end to end (47 scenarios, local classic operator 0.18.1 via
`kubectl -n ditto port-forward svc/ditto-operator 8080:80`, probed 200 five
times; token from `kubectl create token ditto-portal-admin
--audience=portal-self-managed`):** doctor green (token expiry, sources, the
Big Peer's 3 apps); a default-audience token → 401 + the audience hint (exit
3); an unreachable URL → connection ✗ + the port-forward hint; an unknown Big
Peer → 0 apps + "check --big-peer"; no token / no Big Peer / remote `http://`
→ exit 3 before any request. Apps create/list/get; duplicate create → 500
"appId is immutable" + "already exists" hint; bad name → exit 2; missing → 404
exit 1. `api-keys create --write all --server-env` → the two lines; from that
`.env`, `server doctor` green and INSERT → SELECT → DELETE through `server
execute` on the new app; key list/get (never the value); read-only key with
`--read none --read-query cars=true --ql-version 1`; past `--expires` → exit 2;
delete without `-y` → exit 2, with `-y` → deleted. Replications create/get,
data bridges create (201)/list/get (with status: Kafka topic and consumer
group) and `--partitions 5000` → exit 2. Every delete through the CLI; the
`BigPeer retail` spec and the app list match the backups taken first.
`last-error.json` after a failing `--operator-token <value>` shows
`[redacted]`; `doctor --report` lists `DITTOSH_OPERATOR_TOKEN` as `set (value
hidden)`; no operator token or API key in any captured stderr.
**Findings:** (1) Operator 0.18.1 cannot update an existing resource: app
PATCH/PUT, provider add, and replication PATCH/PUT all answer 500
`metadata.managedFields must be nil` (a server-side-apply bug); creates and
deletes work. The CLI shortens the Kubernetes error and says so. (2) Auth
providers are externally tagged (`{"tokenWebhook": {url, version?}}`,
`{"anonymous": {permission, sessionLength, sharedToken}}`); the spec's
`{type: "webhookUrl", …}` is a 422. The portal's type has `anonymous.permission`
as a string; the operator wants an object. (3) Provider delete is `DELETE`;
the spec's `POST` is 405. (4) Errors are plain text (404 `app not found`, 400
invalid name, 422 deserialize), Kubernetes failures 500 with a `(Status {…})`
dump. (5) API key create answers the raw 60-character key as `text/plain`; a
new key works on the server at once, and a **deleted key keeps working for
about 30 s** (measured 31 s), now said on delete. (6) Listing an unknown Big
Peer answers an empty list, not 404. (7) `page`/`size` query parameters are
ignored (one page with everything). (8) No replication list endpoint (405).
(9) Several spec `$ref`s point at schemas the spec does not define
(`PermissionRules`, `ProviderConfig`, `DataBridgeRequest`, `DataBridgeObject`).
(10) Deleting a data bridge leaves its `KafkaTopic` in Terminating on this
cluster: its Kafka has topic deletion disabled (`TopicDeletionDisabledException`),
so Strimzi's finalizer never completes. Three such topics from this run
(`dittosh-phase-d-bridge-*`) remain; clearing them is a cluster decision.
**Process note:** one scratch API key (read-only, on the scratch app) was
printed in the session log by an unmasked scenario output; it was already
deleted and was re-checked as rejected (401) on both apps.
**Not verified live:** the update paths on an operator without the 0.18.x
bug, and the `docs/testing-operator.md` run on a `cluster init` setup (Phase F).

### Phase F: generate a local classic or vNext setup (medium)

**Decision (2026-12-16): the CLI does not install anything on a cluster.** New
top-level group `dittosh cluster` *writes* the manifests and values for a
working setup and *prints* the helm/kubectl commands for the user to run. The
user stays in control of their cluster (no upgrades of an existing operator, no
context guessing), and the output doubles as documentation they can read, edit,
and commit.

**Pinned profiles.** One TS table per CLI release (`src/cluster/profiles.ts`),
overridable by flag:

| | `classic` | `vnext` (from the Notion guide) |
|---|---|---|
| Operator chart | `0.18.1` (docs-stable; matches this machine) | `1.0.0-experimental.1` (validated by the guide); try `experimental.4` live and bump if it passes |
| Operator values | `operator.api.authMode=k8s-token`, portal on | same, plus `psmdb-operator.enabled=true` and `psmdb-operator.watchAllNamespaces=true` (without them the docstore is never reconciled) |
| Kubernetes | any supported | `>=1.31` per the guide; the chart's `kubeVersion` may be stricter, so preflight reads it |
| Prereqs | cert-manager 1.21.3, ingress-nginx 4.15.1, Strimzi **0.49.0** | same. The guide also ran Strimzi 0.51.0, but classic breaks above 0.49.0 and one Strimzi serves the whole cluster, so pin **0.49.0** for both |
| Big Peer | `BigPeer` `v1alpha2`, vCurrent | `BigPeer` `v1alpha1`, `version: "1.66.0"`, `store.enable: false`, `api.enable: false`, `transactionApplier.enable: true`, `apiServer.enable: true`, `cdc.network.kafkaExternalListener.enabled: false`; subscriptions on `quay.io/ditto-external/big-peer-subscription:2.1.0` with `STORE_BACKEND=mongo`, the docstore CA and client-PEM volumes, `STORE_MONGODB_CONNECTION_STRING` built from secret `ditto-<name>-docstore-custom-user-secret-conn-str` (key `applier_mongos_connectionString`) plus the TLS file params, database `bp_transaction_applier` |
| vNext config CRs | none | `BigPeerDocumentStoreConfig` (psmdb: 1 shard replica, 1 config server, 1 mongos); `BigPeerTransactionApplierConfig` image `quay.io/ditto-external/bp-transaction-applier:2.1.0`; `BigPeerApiServerConfig` image `quay.io/ditto-external/bp-api-server:2.1.0` (without these the operator renders tag `1.66.0`, which the public repos lack) |
| Kafka brokers | operator default | the guide uses `strimzi.replicas: 3`; local default **1** to fit a laptop (verify live), `--kafka-replicas` to raise |
| Portal | `portal-self-managed` 0.6.1, `k8s-token` auth | same |
| Exposure | ingress host `localhost` | ingress host `<name>.localhost`, so it can share the ingress with a classic Big Peer; fall back to the guide's `port-forward pod/ditto-<name>-api-server-0` if routing needs more (verify live) |

The guide's minimal manifest omits `auth.providers`, so SDK clients cannot
connect. The generated manifest adds `__playgroundProvider` with a generated
shared token for both profiles (as the classic quickstart does).

**What the generator fills in** (by hand in the guide):

- API key: a random 10-character prefix (unique per Big Peer on the cluster) and key body; the manifest carries only `$scrypt$ln=15,r=8,p=1$<salt>$<hash>` of the body (Node `crypto.scrypt`, N=2^15, r=8, p=1, unpadded base64). Unit-tested against the guide's published key/hash pair.
- App ID: random UUID in `BigPeerApp.spec.appId`.
- vNext client PEM: printed as the guide's wait-then-`kubectl create secret` commands for `ditto-<name>-docstore-client-pem` (it needs data that exists only after the docstore comes up, so it cannot be in the YAML).
- Verification: the guide's expected pod list, the port-forward command, and `dittosh server doctor` / an INSERT + SELECT through `dittosh server execute` (with the note that reads lag the applier by a few seconds).
- Teardown: `kubectl delete -f`, Big Peer resources before any operator uninstall.

vNext caveat to surface in help and output: the new protocol server and
subscription evaluator are not shipped yet, so SDK sync still goes through the
existing subscription servers, switched to read from Mongo. Writes go API
server, then Kafka, then the transaction applier, then Mongo.

**Commands:**

- [x] `cluster init --profile classic|vnext [--name example] [--namespace ditto] [--dir ./ditto-<profile>] [--force]`: writes
  - `operator-values.yaml`: helm values for the operator chart (k8s-token auth at `operator.api.authMode`, portal on with its runtime config, psmdb for vNext);
  - `bigpeer.yaml`: `BigPeer` (+ vNext `*Config` CRs), `BigPeerApp`, `BigPeerApiKey`, and the portal ServiceAccount + Role over every `ditto.live` CRD + RoleBinding;
  - `.env` (mode 0600): `DITTOSH_SERVER_URL`, `DITTOSH_SERVER_API_KEY`, `DITTOSH_OPERATOR_URL`, the namespace/Big Peer names, and the SDK shared token. `dittosh server` and `dittosh operator` read a cwd `.env`, so running them from this directory just works once the port-forwards are up. The raw key exists only here (and is never printed unless `--show-secrets`);
  - `README.md`: the same steps as the printed output.

  and prints, numbered, on stdout: the prerequisite `helm install` commands (pinned), the operator `helm install … -f operator-values.yaml`, `kubectl apply -f bigpeer.yaml`, the vNext client-PEM commands, the expected pods, the port-forward commands, the portal login token command (`kubectl create token ditto-portal-admin -n <ns> --audience=portal-self-managed --duration=168h`; without that audience the operator rejects it with 401 even though kubectl accepts it), `export DITTOSH_OPERATOR_TOKEN=$(…)`, the verification commands (`dittosh server doctor`, `dittosh operator doctor`, an INSERT + SELECT), and teardown. Refuses to overwrite an existing directory without `--force`.
- [x] `cluster check [--profile p]` (read-only; only `kubectl get`/`version` and `helm list`): tools on PATH, current context, Kubernetes version vs the profile's chart `kubeVersion`, node CPU/memory (warn below 8 CPU / 16 GiB), an existing Ditto operator release and whether its version fits the profile (if not, say so and suggest a separate cluster such as `colima start -p dittosh-vnext --kubernetes`), installed CRD versions, ports 8080/8081.

**Tests:**

- [x] Unit: profile tables, manifest generation (snapshot per profile), scrypt hash vs the guide's pair, printed command list, `check` decisions with an injected command runner.
- [x] e2e: `cluster init` writes the four files (modes, refuses overwrite, `--force`); `cluster check` against fake `kubectl`/`helm` shims on PATH.
- [x] Live verification (by us, not the CLI): run the printed commands for both profiles on a separate Colima profile on this machine, then the Phase A to D e2e flows against the real Big Peer and operator; record the result in `docs/testing-cluster.md`.
- [x] `docs/local-cluster.md`: user guide.

**Validated live (2026-12-17); details in `docs/testing-cluster.md`.** On a
separate Colima profile (6 CPU / 12 GiB, k3s 1.35, Helm 4.3.1; deleted
afterwards, the default profile and context untouched), every printed command
was run exactly as printed for classic, vNext with operator
`1.0.0-experimental.1`, and vNext with `.4`. All three come up and pass
`server doctor`, `operator doctor`, INSERT + SELECT from the generated `.env`
(the generated scrypt-hashed API key authenticates), the Phase 0/B/C server
scenarios, the 47 Phase D operator scenarios (closing D's last item), and a
webhook `server login` whose token drives doctor, `execute`, and every `legacy`
command (closing Phase C's "not verified with a token"). Gates: typecheck,
lint, `npm test` (89 files, 1,612 tests), `npm run coverage` (94.3 / 90.2 /
96.6 / 95.4) all exit 0. Before (`05d9346`) vs after: every `server` scenario on
SaaS and the default `retail` Big Peer and every operator scenario identical,
except the two hint texts changed on purpose (revocations 404, operator update
bug).
**Corrections to the table above, from the live runs:** `BigPeer` is
`v1alpha1` (the storage version; v1alpha2 is also served) for both profiles;
the vNext pin is now `1.0.0-experimental.4`; vNext's HTTP API is reached
through a port-forward to the API server (`localhost:8082`) and logins through
one to the auth server (`localhost:8083`), with no ingress for the Big Peer.
**Findings:** (1) Helm 4's `--wait` marked a healthy cert-manager install
failed; the steps use `kubectl wait … deployment --all` instead. (2) A vNext
Big Peer never reports `Ready` (it waits on `BigPeerStoreReady`; the store is
disabled), on .1 and .4; the steps wait on the running components. (3) The
first teardown orphaned `BigPeerStore` and the store StatefulSets (operator
uninstalled while its finalizers were pending); it now waits. (4) Big Peer
KafkaTopics stay Terminating after teardown (topic deletion disabled); the
printed note removes their finalizers. (5) The operator update bug (500
`metadata.managedFields must be nil`) is in 0.18.1, 1.0.0-experimental.1, and
.4. (6) Classic attachments need S3: upload is 500 on a local classic Big Peer,
and 0.18.1 ignores `spec.attachments.backend.inMemory`; vNext attachments work.
(7) The vNext API server does not serve RBAC roles/users or revocations (404).
(8) A new webhook provider reaches the auth server within ~3 minutes of the
patch. (9) The API key layout is a 10-character prefix, a fixed segment
`tlf9zS1wh8`, and a 40-character body; the hash covers the body only.
**Process notes:** two more read-only scratch API keys were printed in the
session log by the original operator scenario script (which masks only the
`--server-env` line); both were already deleted with their scratch app and
re-checked as rejected (401). Five `dittosh-phase-d-bridge-*` KafkaTopics are
stuck Terminating on the default cluster (topic deletion disabled), left for
the user.
**Not verified live:** a Helm 3 client (the steps avoid version-specific flags),
and an SDK device syncing through the generated `__playgroundProvider`.

### Phase E: wrap-up

- [x] Spec coverage test fully green; no ❌ rows left. `api-coverage.test.ts` has no pending row (asserted: "no endpoint is pending"); `npm run specs:sync -- --check` exit 0 on 2026-12-17 (both vendored specs up to date, no new endpoints to map); the inventory tables above have no ❌ in the CLI column.
- [x] M10 cross-cutting checklist walked for `server`, `operator`, `cluster` (results below and in the implementation plan).
- [x] Release notes: `releases/v0.5.0.md` (minor bump: new command groups, nothing breaking; v0.4.0 shipped none of `server`/`operator`/`cluster`, so the notes cover M9 + M10); `package.json` and `package-lock.json` at 0.5.0. Not tagged or published.
- [x] `docs.ditto.live` CLI page update request drafted, not sent: `docs/cli-docs-update.md`.

**Validated (2026-12-17).** Gates by exit code: `npm run typecheck` 0, `npm run
lint` 0, `npm test` 0 (89 files, 1,617 tests), `npm run coverage` 0 (94.3 /
90.2 / 96.6 / 95.4), `npm run release:check` 0 ("npm install and version
passed on darwin/arm64"; invalid fixture license, nothing published).
`scripts/install-release.sh` 0 after `brew unlink dittosh` (a Homebrew 0.3.0
install owned `/opt/homebrew/bin/dittosh`; `brew link dittosh` restores it once
the npm install is removed); installed `dittosh version` reports 0.5.0, SDK
5.3.0, stamped token expiring 2027-05-01.
**Installed-binary smoke:** `--help` on all 3 groups and 60 commands exits 0,
output on stdout only. `server doctor` against SaaS (repo `.env`) all green
(config from cwd `.env`, connection, API key accepted); a piped `server execute`
gives JSON. Default local cluster (`colima`, operator 0.18.1, `retail`):
`kubectl -n ditto port-forward svc/ditto-operator 8080:80`, probed 5 times
before and 3 times after (401 without a token each time, so the tunnel was
up), stopped afterwards; `operator doctor` all green (token expiry, 3 apps),
piped `apps list` JSON, a wrong token exit 3 with the audience hint. `cluster
check` exit 0 for classic (all ✓; the port 8080 warning was this run's own
port-forward) and vnext (warns: operator 0.18.1 does not fit, vNext CRDs
missing, use a separate cluster). No key, token, or URL host printed in the
session log (all output masked).
**Cross-cutting audit (built CLI, `env -i`, FORCE_COLOR=1 as the baseline):**
`operator doctor`, `server doctor`, `server execute`, and `operator apps list`
against a dead port exit 3; usage errors in each group exit 2; escapes appear
with FORCE_COLOR alone and vanish under `NO_COLOR`, `CI`, and `--no-color` in
all eight scenarios; no secret passed by flag appears in stdout or stderr.
Commands walked from commander: all 60 have a description.
**Fixed in this phase:** (1) e2e gaps against the "every user-facing command"
rule: `operator apps update/replace`, `api-keys list/get/delete`, `providers
add`, all of `replications`, and `data-bridges list/get/create/delete` had
unit coverage only; `tests/e2e/operator.test.ts` now runs them against the
mock (generic resources, the managedFields 500 for app updates), 14 tests.
(2) `cluster init --help` lacked its exit codes. (3) README: the exit-code
table named only `server`; the "Planned for later milestones" section and the
"`--no-update-check` (planned)" note were stale (M7 shipped them); `--debug`
was missing from global flags. (4) The root `--help` and `package.json`
descriptions did not mention Ditto Server or the operator.
**Recorded, not changed:** `server doctor`, `operator doctor`, and `cluster
check` print text even when piped (they are diagnostics, like `dql doctor`;
exit codes carry the result). The `cluster/check.ts` biome `useTemplate` info
predates this phase.

## Rough size

| Phase | New commands | Estimate |
|---|---|---|
| 0 | — | 1 day |
| A | 2 (+ flags) | 1–2 days |
| B | 1 (+ config) | 2 days |
| C | 4 | 2 days |
| D | ~20 | 5–7 days |
| F | 2 | 3–4 days |
| E | — | 0.5 day |

Live verification: a dev SaaS app for A–C, and the local cluster from Phase F
for A–D (Colima/k3s v1.35 on this machine).

## Open questions

None open. (The existing-install question is moot now that the CLI installs nothing; `cluster check` reports a version mismatch and suggests a separate cluster.)
