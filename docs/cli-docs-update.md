# Draft: docs.ditto.live update request for dittosh 0.5.0

**Status: draft, not sent.** For the docs team, once dittosh v0.5.0 is tagged.
There are two parts: (1) changes to the CLI page, and (2) problems in the
public API specs and docs, found while building and live-testing the
`server` command group (December 2026, M10).

Page compared: <https://docs.ditto.live/home/tools/ditto-cli> (live,
2026-12-17), source `home/tools/ditto-cli.mdx` in the docs repo.

## 1. The CLI page (`home/tools/ditto-cli.mdx`)

### Corrections to existing text

- **Intro.** The page says dittosh "never syncs: it doesn't connect to the
  Ditto Server or to other peers". That sentence still describes the local
  store, but it is no longer true of the CLI as a whole. Suggested wording:

  > `dittosh dql` runs entirely on your machine. It ships with a built-in
  > offline license, so learning DQL needs no Ditto account, and the local
  > store never syncs with the Ditto Server or other peers. A separate
  > command group, `dittosh server`, talks to your Ditto Server over HTTPS,
  > with credentials you provide.

- **SDK version.** The page says Node.js SDK **5.2.0**. dittosh 0.4.0 and later
  bundle **5.3.0**.
- **Description front matter.** Add "run DQL on Ditto Server".

### New section

Add this after "Benchmark queries". The README section `dittosh server` in
getditto/ditto-cli is the source text, and `dittosh tutorial --topic server`
generates a step-by-step walkthrough the page can link to or adapt. Every
command's `--help` also documents its request body and examples.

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

### Tables to extend

- **Environment variables:** add `DITTOSH_SERVER_URL`,
  `DITTOSH_SERVER_API_KEY`, `DITTOSH_SERVER_TOKEN`, `DITTOSH_SERVER_APP_TOKEN`.
  Note that a
  `.env` in the current directory is read for these, and that values are
  never printed and are redacted from `doctor --report`.
- **Exit codes:**
  - `1` adds "a Ditto Server API error, or a request timeout".
  - `2` adds "a destructive command run without a terminal and without `-y`".
  - `3` adds "server configuration missing or invalid, authentication
    rejected, or the server unreachable".

## 2. Spec and doc problems to fix

Each item was verified live against Ditto Server (SaaS) and/or a local Big
Peer. The vendored spec in `specs/` matches docs.ditto.live as of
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

### Roles and users (portal RBAC endpoints, PORT-1016)

7. **Deletes are not served on SaaS.** `GET` and `POST /api/v4/auth/roles`
    work, but `DELETE /api/v4/auth/roles/{name}` and
    `DELETE /api/v4/auth/users/{id}` answer an empty 404 (December 2026).
    The routes exist in the current server source, so this is a deployment
    gap. Until it ships, a role can only be neutralized, not removed.
8. **Permission conditions are `_id`-only.** A role condition such as
    `tier = 'gold'` fails with a bare 400 `permissions_invalid`; only
    conditions over `_id` (`_id.owner = 'x'`) compile. Document the rule, and
    consider returning which condition failed and why.

### Revocations (`cloud/revocations`)

9. Worth a line: the vNext API server and Big Peer 1.59 do not serve
    `/auth/revocations` (404). Revocations are permanent, with no delete
    endpoint; the page could say so more prominently.
