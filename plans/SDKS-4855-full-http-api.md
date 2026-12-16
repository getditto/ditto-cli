# Plan: the portal's full HTTP API in `dittosh`

**Goal:** every public HTTP API the Ditto portal uses (Ditto Server and the
Operator) is reachable from the CLI, and the CLI can stand up a local classic or
vNext Big Peer with portal in one command to develop and test against. Tracked as
**M10** in `plans/SDKS-4855-implementation-plan.md`. Builds on M9 (`dittosh server`).

**Decisions (2026-12-16):** all of M10 ships in **PR #4** (`portal-support`);
public APIs only (no portal GraphQL); the AGENTS.md credentials rule is reworded
(Phase 0); the CLI installs the operator and local clusters itself (Phase F), and
Phase D is verified against that local install.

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

- [ ] Extract `src/http/core.ts` from `PortalClient`; no behavior change (M9 tests pass untouched).
- [ ] Parse the documented `{error:{code,message,data}}` envelope.
- [ ] Vendor specs + `scripts/sync-api-specs.ts` + spec coverage test (starts red for the ❌ rows; each phase turns rows green).
- [ ] AGENTS.md hard-rule rewording (approved wording above).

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
- [ ] `docs/testing-operator.md` manual checklist, run against `dittosh cluster up` (Phase F).
- [ ] README section, tutorial mention, AGENTS.md layout entry.

### Phase F: local operator install and one-command clusters (large)

New top-level group `dittosh cluster`. Shells out to `helm` and `kubectl`
(required on PATH; checked by preflight) with execa, the same way a user would
follow the quickstart. Every action has `--dry-run`, which prints the exact
helm/kubectl commands and manifests and changes nothing.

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
connect. `cluster up` adds `__playgroundProvider` with a generated shared token
for both profiles (as the classic quickstart does) and prints it for SDK use.

**vNext steps that `cluster up` automates** (manual in the guide):

- Wait for secret `ditto-<name>-docstore-ssl`, then create `ditto-<name>-docstore-client-pem` from its `tls.crt` + `tls.key`. Until it exists the subscription pod sits in `ContainerCreating` with `FailedMount` (a stopgap until the operator does this itself).
- API key: generate a random 10-character prefix (unique per Big Peer on the cluster) and key body; put only `$scrypt$ln=15,r=8,p=1$<salt>$<hash>` of the body in `BigPeerApiKey` (Node `crypto.scrypt`, N=2^15, r=8, p=1, unpadded base64); print the raw key (prefix + body) once. Unit-tested against the guide's published key/hash pair.
- App ID: random UUID in `BigPeerApp.spec.appId`.
- Readiness: the guide's pod list (api-server, auth-server, docstore cfg/mongos/rs0, Kafka broker, entity operator, exporter, subscription, transaction applier), then `/healthz`, then an INSERT + SELECT probe through the CLI's own `server execute`, retrying the SELECT (reads lag the applier by a few seconds).
- Teardown order: delete the Big Peer resources before any operator uninstall.

vNext caveat to surface in help and output: the new protocol server and
subscription evaluator are not shipped yet, so SDK sync still goes through the
existing subscription servers, switched to read from Mongo. Writes go API
server, then Kafka, then the transaction applier, then Mongo.

**Commands:**

- [ ] `cluster preflight [--profile classic|vnext]`: `kubectl`/`helm` present; current context; Kubernetes version vs profile; node CPU/memory (warn below 8 CPU / 16 GiB); existing Ditto operator release and its version; CRD versions; ports 8080/8081 free or ours.
- [ ] `operator install [--profile p] [--version v] [--portal]`: prerequisites then the operator chart, with `operator.api.authMode=k8s-token` (verified on the running pod's args, since a wrong values path fails silently) and `--reuse-values` on upgrades. Idempotent: an existing compatible install is reused.
- [ ] `cluster up --profile classic|vnext [--name n] [--namespace ns]`: **the single command.** preflight → operator install (if needed) → `BigPeer` (+ vNext `*Config` CRs) → wait for Ready (Kafka, store, subscription; Mongo for vNext) → `BigPeerApp` → `BigPeerApiKey` → portal ServiceAccount + Role over every `ditto.live` CRD + RoleBinding → port-forwards → health checks → prints the portal URL and the `DITTOSH_SERVER_*`/`DITTOSH_OPERATOR_*` settings (`--write-env` writes them to `./.env` instead).
- [ ] `cluster connect`: (re)starts the operator-API and ingress port-forwards as background processes it tracks by PID file in the config dir; probes each one several times (a single success proves nothing; forwards go stale or lossy after pod restarts and laptop sleep) and restarts any that fail.
- [ ] `cluster token [--duration 168h]`: `kubectl create token … --audience=portal-self-managed` (a token without that audience is rejected with 401 even though kubectl accepts it), verified against the operator API before printing.
- [ ] `cluster status`: Big Peers, Ready conditions, pods, forwards, URLs.
- [ ] `cluster down [--name n] [--uninstall-operator]`: deletes what `cluster up` created (labelled `app.kubernetes.io/managed-by: dittosh`); confirms; never touches unlabelled resources.

**Safety:**

- [ ] Refuse a non-local kube context (allow `colima`, `kind-*`, `k3d-*`, `docker-desktop`, `rancher-desktop`, `minikube`, `orbstack`) unless `--context <name> --allow-remote`.
- [ ] Never upgrade or replace an existing operator release without `--upgrade-operator` and a confirmation. (This machine has classic operator `0.18.1` in `ditto` with Big Peer `retail`; `--profile vnext` needs `1.0.0-experimental.x`.)
- [ ] CR edits use merge patches, never `apply` of partial manifests (a partial apply drops operator-owned fields such as `spec.auth`).
- [ ] Created API keys and tokens are printed once (or written to `.env` on request), never stored by the CLI.

**Tests:**

- [ ] Unit: profile tables, manifest generation (snapshot), preflight decisions, context allow-list, plan ordering; injected command runner (no real helm/kubectl).
- [ ] e2e: fake `helm`/`kubectl` shims on PATH that record calls; assert `--dry-run` output and exit codes.
- [ ] Live, opt-in (`DITTOSH_TEST_CLUSTER=1 npm run test:cluster`, never in CI): `cluster up` both profiles on this machine's Colima/k3s, then the Phase A–D e2e flows against the real Big Peer and operator, then `cluster down`.
- [ ] `docs/local-cluster.md`: user guide; `docs/testing-cluster.md`: manual checklist.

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
| F | 7 | 5–7 days |
| E | — | 0.5 day |

Live verification: a dev SaaS app for A–C, and the local cluster from Phase F
for A–D (Colima/k3s v1.35 on this machine).

## Open questions

1. **This machine's existing install.** Classic operator `0.18.1` + Big Peer `retail` in `ditto` is running. vNext needs operator `1.0.0-experimental.x`, which is cluster-wide (CRDs). Upgrade it in place (`retail` stays on vCurrent, untested on the experimental operator), or keep `0.18.1` and run vNext in a separate cluster (a second Colima profile: `colima start -p dittosh-vnext --kubernetes`)?
