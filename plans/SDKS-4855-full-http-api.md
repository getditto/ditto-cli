# Plan: the portal's full HTTP API in `dittosh`

**Goal:** every HTTP call the Ditto portal makes, and every public Ditto Server
HTTP API, is reachable from the CLI. Tracked as **M10** in
`plans/SDKS-4855-implementation-plan.md`. Builds on M9 (`dittosh server`, PR #4).

## Sources (checked 2026-12-16)

| Source | What it covers |
|---|---|
| `cloud-services` `portal/core/src/api/rpcClient.ts` (main `96abc94`) | Everything the portal (SaaS + self-managed) sends to Ditto Server |
| `cloud-services` `portal/core/src/api/operatorClient.ts` | Everything the self-managed portal sends to the Operator |
| `cloud-services` `docs/PORT-1016-saas-database-rbac.contract.md` | RBAC wire + error contract (applied in `5bcb9bc`) |
| `docs.ditto.live/cloud/http-api/api/openapi.json` ("Ditto HTTP RPC API 4.0.0") | Public spec: `store/{execute,find,findbyid,count,write}`, `sync/remote_execute` |
| `docs.ditto.live/ditto-server/operator/operator-api-spec.json` ("Operator Management API 1.0.0") | 21 operator endpoints |
| `docs.ditto.live/cloud/{revocations,webhook-security,http-api/attachments,http-api/auth-and-params}.md` | Documented endpoints that are not in either spec |

## Inventory

Status: ✅ shipped (M9) · 🟡 shipped, needs a change · ❌ missing.

### Ditto Server (Big Peer), app-scoped: `{cloud-url}/{app-id}/…`

| Endpoint | Portal | Public docs | CLI today | Phase |
|---|---|---|---|---|
| `POST /api/v{4,5}/store/execute` | ✅ | ✅ | ✅ `server execute` | — |
| `POST /api/v5/sync/remote_execute` | ✅ | ✅ | ✅ `server remote-execute` | — |
| `POST /api/v4/store/find` | ✅ | ✅ (legacy) | ❌ | C |
| `POST /api/v4/store/findbyid` | ✅ | ✅ (legacy) | ❌ | C |
| `POST /api/v3/store/count` | ✅ | ✅ (legacy) | ❌ | C |
| `POST /api/v4/store/write` (update/upsert/remove) | ✅ | ✅ (legacy) | ❌ | C |
| `POST /api/v{4,5}/attachments/upload`, `GET …/attachments/{id}` | v4 | v5 | 🟡 v4 only, no retry | A |
| `GET/POST/DELETE /api/v4/auth/roles[/{name}]` | ✅ | ❌ | ✅ `server roles` | — |
| `GET/PATCH/DELETE /api/v4/auth/users[/{id}]` | ✅ | ❌ | ✅ `server users` | — |
| `GET/POST/DELETE /api/v4/auth/webhook/secret` | ✅ | ✅ | 🟡 no `--not-before` | A |
| rotate webhook secret | `PATCH …/webhook/secret` | `POST …/webhook/secret/rotate` | 🟡 portal form | A (verify) |
| `POST/GET /api/v4/auth/revocations` | ❌ | ✅ | ❌ | A |
| `POST {auth-url}/_ditto/auth/http_login` (JWT exchange) | ✅ | ✅ | ❌ | B |

### Operator Management API: `{operator-url}/namespace/{ns}/bigPeer/{bp}/…`

| Resource | Endpoints | Portal | CLI today | Phase |
|---|---|---|---|---|
| Apps | `GET/POST app`, `GET/PUT/PATCH/DELETE app/{app}` | list/get/create/delete | ❌ | D |
| API keys | `GET/POST app/{app}/apiKey`, `GET/DELETE apiKey/{key}` | all | ❌ | D |
| Replication | `POST bigPeerReplication`, `GET/PUT/PATCH/DELETE bigPeerReplication/{name}` | none | ❌ | D |
| Data bridges | `GET/POST dataBridge`, `GET/DELETE dataBridge/{name}` | all | ❌ | D |
| Auth providers | `POST provider`, delete `provider/{name}` | add/delete | ❌ | D |

### Out of scope (decide explicitly, see Open questions)

- **Portal GraphQL backend** (`portal/server`): organizations, SaaS app creation,
  MongoDB connector, CDC config, metrics. Authenticated by a portal user session
  (Better Auth), not an app API key or operator token; not a public API.
- **CDC**: Kafka streaming, not HTTP request/response.

## Cross-cutting decisions

1. **Hard rule amendment (needs sign-off).** AGENTS.md says "no user-supplied
   credentials". M9 already crosses that for remote HTTP. Reword the rule so it
   is scoped to the **local SDK store** (offline-only, embedded token, never
   `startSync()`), and state that `server`/`operator` take user credentials for
   remote HTTP only and never feed them to the SDK.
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

Each phase is one PR off `main` after PR #4 merges (or stacked on
`portal-support` if it has not).

### Phase 0: groundwork (small)

- [ ] Extract `src/http/core.ts` from `PortalClient`; no behavior change (M9 tests pass untouched).
- [ ] Parse the documented `{error:{code,message,data}}` envelope.
- [ ] Vendor specs + `scripts/sync-api-specs.ts` + spec coverage test (starts red for the ❌ rows; each phase turns rows green).
- [ ] AGENTS.md hard-rule rewording (after sign-off).

### Phase A: finish the app API (small)

- [ ] `server revocations create --filter <dql> --reason <text>`: always confirms (permanent, no delete endpoint); help text warns to reject the identity in the auth webhook first; prints `{_id, transactionId}`.
- [ ] `server revocations list [--filter-contains s] [--limit n] [--cursor c]`: cursor paging note like `roles list`.
- [ ] Attachments: `--api-version v4|v5`, default v5 (docs); `get --wait <seconds>` retries 404 with backoff (blob still arriving, per docs).
- [ ] Webhook secrets: `--not-before` on `create` and `rotate`.
- [ ] **Live check** rotate/delete wire forms (portal `PATCH` + flat body vs docs `POST …/rotate` + nested body). Keep what the server accepts; file a docs issue for the other.
- [ ] e2e + unit; extend `docs/testing-server.md`.

### Phase B: JWT login (medium)

- [ ] `server login --provider <name> [--auth-url <url>]`: reads the app's auth token from `-`/prompt/`DITTOSH_SERVER_APP_TOKEN`; POSTs form-encoded `appId` (from the URL), `token`, `provider` to `{auth-url}/_ditto/auth/http_login` (default auth URL = server URL origin); validates `{httpToken, tokenExpiry}` like the portal (`90fb352c`); prints the token on stdout (JSON with expiry when `--format json`).
- [ ] Config: `--token` / `DITTOSH_SERVER_TOKEN` as an alternative bearer to the API key. Both set → usage error (exit 2). `server doctor` reports which one is used and the token expiry when known.
- [ ] Expired-token 401 hint ("run `dittosh server login` again").
- [ ] Tutorial: short subsection after the API-key setup.

### Phase C: legacy store API (small–medium)

- [ ] `server legacy find|findbyid|count|write` with the OpenAPI request schemas (`FindRequest`, `FindByIdRequest`, `CountRequest`, `WriteRequest`), versions as the portal uses them (count = v3, others = v4).
- [ ] `write` takes `--update`/`--upsert`/`--remove` or a raw `--commands @file.json` batch (one transaction).
- [ ] Help marks the group **legacy** and points to `server execute`; documents the live finding that `:param` placeholders are rejected.
- [ ] Results through the same renderers as `execute`; `--txn-id` supported.

### Phase D: `dittosh operator` (large)

New top-level group (different server and credentials from `server`).

- [ ] Config: `--operator-url` / `DITTOSH_OPERATOR_URL` (self-managed default is a port-forward to `http://localhost:8080`; non-loopback `http://` rejected like M9), `--operator-token` / `DITTOSH_OPERATOR_TOKEN` (Kubernetes operator token), `--namespace` / `DITTOSH_OPERATOR_NAMESPACE`, `--big-peer` / `DITTOSH_OPERATOR_BIG_PEER`; flags > env > cwd `.env`.
- [ ] `operator doctor`: config → connection → auth (`GET …/app`).
- [ ] `operator apps list|get|create|update|replace|delete` (`update` = PATCH, `replace` = PUT).
- [ ] `operator api-keys list|get|create|delete`. `create` prints the key once; `--server-env` also prints ready-to-use `DITTOSH_SERVER_URL`/`DITTOSH_SERVER_API_KEY` lines for `dittosh server`.
- [ ] `operator replications create|get|update|replace|delete`.
- [ ] `operator data-bridges list|get|create|delete`.
- [ ] `operator providers add|delete`. **Verify:** the spec says delete is `POST provider/{name}`, the portal sends `DELETE`.
- [ ] Request bodies from the spec schemas: flags for common fields, `--body @file.json` for the full object, validated client-side before sending.
- [ ] `docs/testing-operator.md` manual checklist against a self-managed install (local k3s; the `local-k8s-portal` setup).
- [ ] README section, tutorial mention, AGENTS.md layout entry.

### Phase E: wrap-up

- [ ] Spec coverage test fully green; no ❌ rows left.
- [ ] Release notes; `docs.ditto.live` CLI page update request.

## Rough size

| Phase | New commands | Estimate |
|---|---|---|
| 0 | — | 1 day |
| A | 2 (+ flags) | 1–2 days |
| B | 1 (+ config) | 2 days |
| C | 4 | 2 days |
| D | ~20 | 5–7 days |
| E | — | 0.5 day |

Live verification needs a dev SaaS app (A–C) and a self-managed install with
operator access (D).

## Open questions

1. OK to reword the AGENTS.md "no user-supplied credentials" rule as above?
2. Is the portal GraphQL backend in scope? It is not a public API and needs a portal user session; this plan assumes no.
3. Should Phase 0 + A ride on PR #4, or go in follow-up PRs?
4. Is a self-managed operator install available for Phase D verification?
