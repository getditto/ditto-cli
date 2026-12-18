# Draft: docs.ditto.live update request for dittosh 0.5.0

**Status: draft, not sent.** For the docs team, once dittosh v0.5.0 is tagged.
There are two parts: (1) changes to the CLI page, and (2) problems in the
public API specs and docs, found while building and live-testing the
`server` and `operator` command groups (December 2026, M10).

Page compared: <https://docs.ditto.live/home/tools/ditto-cli> (live,
2026-12-17), source `home/tools/ditto-cli.mdx` in the docs repo.

## 1. The CLI page (`home/tools/ditto-cli.mdx`)

### Corrections to existing text

- **Intro.** The page says dittosh "never syncs: it doesn't connect to the
  Ditto Server or to other peers". That sentence still describes the local
  store, but it is no longer true of the CLI as a whole. Suggested wording:

  > `dittosh dql` runs entirely on your machine. It ships with a built-in
  > offline license, so learning DQL needs no Ditto account, and the local
  > store never syncs with the Ditto Server or other peers. Separate command
  > groups (`dittosh server`, `dittosh operator`) talk to your own Ditto
  > Server or Ditto Operator over HTTPS, with credentials you provide.

- **SDK version.** The page says Node.js SDK **5.2.0**. dittosh 0.4.0 and later
  bundle **5.3.0**.
- **Description front matter.** Add "run DQL on Ditto Server, manage
  self-managed Big Peers, and generate local test clusters".

### New sections

Add these after "Benchmark queries" (or as a new "Ditto Server and
self-managed" group in the sidebar). The README sections `dittosh server`,
`dittosh operator`, and `dittosh cluster` in getditto/ditto-cli are the
source text. Every command's `--help` also documents its request body and
examples.

1. **Ditto Server over HTTP (`dittosh server`)**
   - Configuration: `--url`/`--api-key` flags, then `DITTOSH_SERVER_URL` /
     `DITTOSH_SERVER_API_KEY` (the aliases `DITTO_CLOUD_URL` / `DITTO_API_KEY`
     from the HTTP API docs also work), then a `.env` in the current
     directory. Where to find the Cloud URL and create an API key in the
     portal. `https://` is required except for loopback.
   - `server doctor`; `server execute` (statement, `-e`, `-f`, stdin, `-p`,
     `--args`, `--txn-id`, `--api-version v4|v5`, output formats);
     `server remote-execute`.
   - `server attachment upload/get` (v5 by default, `--wait`).
   - `server roles`, `server users`, `server webhook-secrets`,
     `server revocations` (permanent; always confirms).
   - `server login --provider <name>` plus `--token` /
     `DITTOSH_SERVER_TOKEN`: Auth Webhook providers only; the token is never
     saved; expiry hints. Link to `cloud/http-api/auth-and-params`.
   - `server legacy find/findbyid/count/write`, marked legacy, pointing to
     `execute`, with the `$args.name` note and the non-atomic batch warning.
     Link to the legacy HTTP pages.
2. **Self-managed Big Peers (`dittosh operator`)**
   - The port-forward, and creating the token with
     `--audience=portal-self-managed` (any other audience gets 401 even though
     kubectl accepts it).
   - `operator doctor`, `apps`, `api-keys` (`create --server-env` to feed
     `dittosh server`), `providers`, `replications`, `data-bridges`.
   - The operator update bug (0.18.1 through 1.0.0-experimental.4). Link to
     `ditto-server/operator/*`.
3. **Local test clusters (`dittosh cluster`)**
   - `cluster check` (read-only) and `cluster init --profile classic|vnext`.
     dittosh writes files and prints commands, and installs nothing. Pinned
     versions per profile; resource needs; teardown.
   - Link to the operator quickstart for the classic install and mark vNext
     as a preview.

### Tables to extend

- **Environment variables:** add `DITTOSH_SERVER_URL`,
  `DITTOSH_SERVER_API_KEY`, `DITTOSH_SERVER_TOKEN`, `DITTOSH_SERVER_APP_TOKEN`,
  `DITTOSH_OPERATOR_URL`, `DITTOSH_OPERATOR_TOKEN`,
  `DITTOSH_OPERATOR_NAMESPACE`, `DITTOSH_OPERATOR_BIG_PEER`. Note that a
  `.env` in the current directory is read for these, and that values are
  never printed and are redacted from `doctor --report`.
- **Exit codes:**
  - `1` adds "a Ditto Server or Operator API error, or a request timeout".
  - `2` adds "a destructive command run without a terminal and without `-y`".
  - `3` adds "server or operator configuration missing or invalid,
    authentication rejected, the server unreachable, or a failed
    `cluster check`".

## 2. Spec and doc problems to fix

Each item was verified live against Ditto Server (SaaS) and/or a local Big
Peer and operator. The vendored specs in `specs/` match docs.ditto.live as of
2026-12-17 (`npm run specs:sync -- --check`).

### Ditto HTTP RPC API (`cloud/http-api/api/openapi.json`, 4.0.0)

1. **`:param` placeholders in legacy queries.** The `query` descriptions of
   `FindRequest` and `CountRequest` say "Use parameterized values with :param
   syntax". The server rejects `:name` in legacy queries with HTTP 400
   ``Invalid query: ParseError("Error while parsing: `== :n`")`` (SaaS and
   Big Peer 1.59). Legacy queries take `$args.name`. Fix the two
   descriptions and any legacy page examples that use `:name`.
2. **API versions.** The spec lists `sync/remote_execute` and `store/count`
   under `/api/v4`. The portal calls `/api/v5/sync/remote_execute` and
   `/api/v3/store/count`. Document the versions the server serves.
3. **Missing endpoints.** Several documented endpoints are not in the spec:
   v5 attachments, `auth/webhook/secret`, `auth/revocations`, and
   `/_ditto/auth/http_login` (which lives at the auth URL's root, not under
   `/<app-id>`). Consider adding them so generated clients cover them.
4. **Plain-text 400s.** An unknown field in a legacy request body returns HTTP
   400 `Encoding Error: Bad JSON … unknown field` as plain text, not the
   documented JSON error envelope. Either document it or return JSON.

### Webhook security (`cloud/webhook-security`)

5. **Rotate is `PATCH`, not `POST …/rotate`.** The page documents
   `POST /api/v4/auth/webhook/secret/rotate` with a nested `rotate` body. That
   route is a 404 on SaaS (any body). The server, and the portal, use
   `PATCH /api/v4/auth/webhook/secret`.
6. **Delete takes a flat body.** The page's `DELETE` example nests the secret
   object. The server answers `400 Encoding Error: Bad JSON … invalid type:
   map, expected a string`. It wants `secret`, `notBefore`, and `notAfter` as
   flat fields beside `provider`, as the portal sends them.

### Operator Management API (`ditto-server/operator/operator-api-spec.json`, 1.0.0)

7. **Auth provider wire form.** `AddProviderRequest.config` documents
   `{"type": "webhookUrl", …}`; the operator rejects that with 422. It accepts
   the externally tagged form: `{"tokenWebhook": {"url", "version"?}}` and
   `{"anonymous": {"permission", "sessionLength", "sharedToken"}}`, where
   `permission` is an object (the portal's own type has it as a string).
8. **Provider delete method.** The spec has `POST …/provider/{provider_name}`;
   the operator answers 405. Delete is `DELETE …/provider/{provider_name}`, as
   the portal sends it.
9. **Undefined `$ref`s.** The spec references schemas it does not define:
   `DataBridgeObject`, `DataBridgeRequest`, `Dns1123Label`,
   `ListResponse_DataBridgeObject`, `Permission`, `PermissionRules`,
   `ProviderConfig`. Code generators and validators fail on it.
10. **Errors are plain text.** 404 `app not found`, 400 for an invalid name,
    and 422 deserialize errors are `text/plain`, not the `{error, message}`
    JSON in the spec. Kubernetes failures are 500 with a `(Status {…})` dump.
11. **Paging and lists.** `page`/`size` are ignored (one page with
    everything). There is no replication list endpoint (405). Listing an
    unknown Big Peer returns an empty list, not 404.
12. **API key create** answers the raw key as `text/plain`, not JSON. Document
    the response type.
13. **Update bug (product, not docs).** In 0.18.1, 1.0.0-experimental.1, and
    1.0.0-experimental.4, every update (app PATCH/PUT, provider add,
    replication PATCH/PUT) fails with 500 `metadata.managedFields must be nil`.
    Until it is fixed, a known-issues note on the operator pages would help.

### Roles and users (portal RBAC endpoints, PORT-1016)

15. **Deletes are not served on SaaS.** `GET` and `POST /api/v4/auth/roles`
    work, but `DELETE /api/v4/auth/roles/{name}` and
    `DELETE /api/v4/auth/users/{id}` answer an empty 404 (December 2026).
    The routes exist in the current server source, so this is a deployment
    gap. Until it ships, a role can only be neutralized, not removed.
16. **Permission conditions are `_id`-only.** A role condition such as
    `tier = 'gold'` fails with a bare 400 `permissions_invalid`; only
    conditions over `_id` (`_id.owner = 'x'`) compile. Document the rule, and
    consider returning which condition failed and why.

### Revocations (`cloud/revocations`)

14. Worth a line: the vNext API server and Big Peer 1.59 do not serve
    `/auth/revocations` (404). Revocations are permanent, with no delete
    endpoint; the page could say so more prominently.
