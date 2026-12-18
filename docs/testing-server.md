# Manual testing — `dittosh server` (portal HTTP API)

Checklist for the `server` group: DQL over HTTP against Ditto Server
(execute / remote-execute), attachments, RBAC (roles/users), webhook secrets,
revocations, JWT login (`server login`, `--token`), the legacy pre-DQL store
API (`server legacy`), and the config resolution contract (flags > shell env >
cwd `.env`).

Every command is copy-pasteable once the config exists. Run top to bottom;
check off what passes. Note anything off (wrong exit codes, noise on stdout)
as a comment under the failing test.

Prereq: the release build is installed (`scripts/install-release.sh`) and the
retail dataset is synced to the portal app (collections: `stores`,
`categories`, `products`, `customers`, `inventory`, `orders`, `order_items`).

Two things that are **not** bugs:

- Piped stdout is always **JSON**, never the table.
- Progress, notes (`(transactionId …)`), warnings, and errors live on
  **stderr** — `dittosh server execute … | jq` stays clean.

## 1. Setup

- [ ] **`.env` in the working directory** (what `npm run dev` and the release
      build both read):
  ```bash
  DITTOSH_SERVER_URL=https://xxxx.cloud.dittolive.app/your-app-id
  DITTOSH_SERVER_API_KEY=your-api-key
  ```
  The `https://` prefix is added when missing; cleartext `http://` is rejected
  for non-local hosts (the key would transit unencrypted — loopback is exempt
  for local testing). Aliases `DITTO_CLOUD_URL` / `DITTO_API_KEY` also work.
  Layers mix per key (a cwd `.env` URL + a shell-env key sends that key to the
  `.env`'s host) — `dittosh server doctor` shows where each value came from.

- [ ] **No config → exit 3 with guidance** (run from a directory with no
      `.env`):
  ```bash
  cd "$(mktemp -d)" && dittosh server execute "SELECT 1"; echo "exit: $?"
  ```
  Expect: `No Ditto Server URL configured…` on stderr, `exit: 3`, nothing on
  stdout.

## 2. `server doctor`

- [ ] **All green**
  ```bash
  dittosh server doctor; echo "exit: $?"
  ```
  Expect: `✓ config` (shows URL + where each credential came from), `✓
  connection`, `✓ auth — API key accepted — probe query ran (transactionId
  …)`, `exit: 0`. The API key value must **never** appear.

- [ ] **Bad key → diagnosis**
  ```bash
  DITTOSH_SERVER_API_KEY=definitely-wrong-key dittosh server doctor; echo "exit: $?"
  ```
  Expect: config ✓, connection ✓, `✗ auth — HTTP 401 … check the API key`,
  `exit: 3`.

- [ ] **Unreachable URL → connection fails**
  ```bash
  dittosh server doctor --url http://127.0.0.1:1/app; echo "exit: $?"
  ```
  Expect: `✗ connection — Cannot reach …`, auth skipped, `exit: 3`.

## 3. `server execute` (POST /api/v5/store/execute)

- [ ] **Basic SELECT (piped → JSON)**
  ```bash
  dittosh server execute "SELECT * FROM customers LIMIT 3"
  ```
  Expect: JSON array of 3 customer docs on stdout, `(transactionId …)` on
  stderr, exit 0.

- [ ] **Table on a terminal** (run in a real terminal)
  ```bash
  dittosh server execute "SELECT first_name, last_name, email FROM customers LIMIT 5"
  ```
  Expect: a box table + `5 rows` footer.

- [ ] **Parameter binding** (`-p` JSON-parses values)
  ```bash
  dittosh server execute "SELECT count(*) AS n FROM customers WHERE first_name = :name" -p name=Carolyn
  dittosh server execute "SELECT * FROM products WHERE price > :p LIMIT 3" --args '{"p":50}'
  ```
  Expect: a count for Carolyn; 3 products.

- [ ] **Aggregates + ordering**
  ```bash
  dittosh server execute "SELECT city, count(*) AS n FROM stores GROUP BY city ORDER BY n DESC LIMIT 5"
  ```

- [ ] **EXPLAIN as a plain statement**
  ```bash
  dittosh server execute "EXPLAIN SELECT * FROM orders WHERE store_id = 'store_seattle'"
  ```
  Expect: one JSON row with a `plan`.

- [ ] **--api-version v4 (strict mode)**
  ```bash
  dittosh server execute --api-version v4 "SELECT count(*) AS n FROM customers"
  ```
  Expect: same count as v5.

- [ ] **--txn-id consistency header**
  ```bash
  dittosh server execute "SELECT count(*) AS n FROM customers" --txn-id 1
  ```
  Expect: normal result (txn 1 is long past).

- [ ] **Batch from stdin** (one HTTP call per statement)
  ```bash
  printf "SELECT count(*) AS n FROM customers;\nSELECT count(*) AS n FROM orders;\n" | dittosh server execute
  ```
  Expect: two JSON arrays on stdout, `2 ok, 0 failed (of 2)` on stderr.

- [ ] **Batch stops on failure; --continue-on-error doesn't**
  ```bash
  printf "SELECT 1 FROM stores;\nSELEC broken;\nSELECT 2 FROM stores;\n" | dittosh server execute; echo "exit: $?"
  printf "SELECT 1 FROM stores;\nSELEC broken;\nSELECT 2 FROM stores;\n" | dittosh server execute --continue-on-error; echo "exit: $?"
  ```
  Expect: first run stops after the error (`exit: 1`); second runs all three
  (`2 ok, 1 failed (of 3)`, `exit: 1`).

- [ ] **DQL error → exit 1, stdout stays clean**
  ```bash
  out=$(dittosh server execute "SELEC broken"); code=$?; echo "stdout bytes: ${#out}, exit: $code"
  ```
  Expect: `stdout bytes: 0, exit: 1`, `Query error: …` on stderr.

- [ ] **Write round-trip on a scratch collection**
  ```bash
  dittosh server execute "INSERT INTO dittosh_cli_probe DOCUMENTS ({'_id':'p1','note':'hello'})"
  dittosh server execute "SELECT * FROM dittosh_cli_probe WHERE _id = 'p1'"
  dittosh server execute "UPDATE dittosh_cli_probe SET note = 'updated' WHERE _id = 'p1'"
  dittosh server execute "DELETE FROM dittosh_cli_probe WHERE _id = 'p1'"
  dittosh server execute "SELECT count(*) AS n FROM dittosh_cli_probe"
  ```
  Expect: `OK` + `1 document mutated` (stderr) per write; the SELECT shows the
  doc between INSERT and DELETE; final count `0`.

- [ ] **-o export**
  ```bash
  dittosh server execute "SELECT * FROM categories" -o /tmp/categories.json && head -c 200 /tmp/categories.json
  ```

- [ ] **Usage errors → exit 2, no request made**
  ```bash
  dittosh server execute "SELECT 1" -e "SELECT 2"; echo "exit: $?"
  dittosh server execute "SELECT 1; SELECT 2"; echo "exit: $?"
  dittosh server execute "DELETE FROM customers" -o /tmp/x.json; echo "exit: $?"
  ```
  (All exit 2; the last one refuses because mutations produce no rows.)

## 4. `server remote-execute` (POST /api/v5/sync/remote_execute)

- [ ] **SYNC CONTEXT required (client-side)**
  ```bash
  dittosh server remote-execute "SELECT 1"; echo "exit: $?"
  ```
  Expect: `must start with a SYNC CONTEXT clause`, exit 2.

- [ ] **Runs against connected peers** (needs at least one small peer online;
      otherwise an empty result array)
  ```bash
  dittosh server remote-execute "SYNC CONTEXT ( PEERS WHERE peerKeyString = '<peer-key>' ) SELECT * FROM system:system_info"
  ```
  Expect: JSON array with one entry per responding peer (`peer`,
  `elapsedMilliseconds`, `items`).

## 5. Attachments

- [ ] **Upload → id/len**
  ```bash
  printf 'hello attachment' > /tmp/att.txt
  dittosh server attachment upload /tmp/att.txt
  ```
  Expect: `{"id": "<attachment-id>", "len": 16}`.

- [ ] **Download round-trip**
  ```bash
  dittosh server attachment get <id-from-above> -o /tmp/att-out.txt && diff /tmp/att.txt /tmp/att-out.txt
  dittosh server attachment get <id-from-above> | cmp - /tmp/att.txt   # piped: bytes on stdout
  ```

- [ ] **Binary on a TTY is refused** (run in a real terminal)
  ```bash
  dittosh server attachment get <id>; echo "exit: $?"
  ```
  Expect: `Refusing to write binary to the terminal…`, exit 2.

- [ ] **v5 is the default; v4 still works** (the request path is the only difference)
  ```bash
  dittosh server attachment upload /tmp/att.txt --api-version v4
  dittosh server attachment get <id> --api-version v4 | cmp - /tmp/att.txt
  ```

- [ ] **`--wait` on a missing blob gives up at the deadline**
  ```bash
  dittosh server attachment get RUGMUxzHDRH1x94uH_QcrkzUhV5-j6oFd1c9eAFMxNZDmQ --wait 3 -o /tmp/x; echo "exit: $?"
  ```
  Expect: `Attachment not found yet; retrying for up to 3s…`, then
  `HTTP 404 … Attachment not found (still missing after waiting 3s; …)`, exit 1,
  after about 3 s. A real blob still in transit downloads once it lands.

- [ ] **Bad `--wait` → exit 2, no request:** `--wait 0`, `--wait abc`, `--wait 3601`.

The local self-managed Big Peer (`retail`, 1.59) answers upload *and* download
with HTTP 500 "Internal error" on both v4 and v5 (server side; `--wait` does not
retry a 500); run this section against SaaS.

## 6. RBAC (roles / users) — portal-internal, undocumented

- [ ] **roles list**
  ```bash
  dittosh server roles list
  ```
  Expect: a row per role (empty list if none) — name, version, description,
  collection_permissions, grant_remote_query.

- [ ] **roles create → list → delete** (destructive; use a throwaway name)
  ```bash
  dittosh server roles create dittosh-probe --description "CLI test role" --permissions read_only
  dittosh server roles list | grep dittosh-probe
  dittosh server roles delete dittosh-probe -y
  ```
  Expect: created note on stderr; visible in the list; deleted.

- [ ] **roles delete without -y, piped → exit 2**
  ```bash
  echo | dittosh server roles delete dittosh-probe; echo "exit: $?"
  ```

- [ ] **users list** (needs auth/RBAC configured for the app — otherwise
      `HTTP 404 … may not support the users endpoint`, exit 1)
  ```bash
  dittosh server users list --limit 50
  dittosh server users list --user-id "auth0|some-id"
  ```

- [ ] **users set-roles / delete** (destructive — only against a test user)
  ```bash
  dittosh server users set-roles "auth0|test-user" dittosh-probe
  dittosh server users delete "auth0|test-user" -y
  ```

## 7. Webhook secrets

**Prerequisite:** the provider must already exist and be an auth *webhook*
provider (portal → app → Auth). This API cannot create providers: against a
nonexistent provider, `list` and `create` both fail with
`HTTP 400 … Provider '<name>' not found` (exit 1); against a non-webhook
provider such as `__playgroundProvider`, with `… Provider is not a TokenWebhook
provider`. Verified live. Older self-managed Big Peers (1.59) have no route:
every call answers an empty 404 (`list` prints `[]`, the others say the
deployment predates webhook secrets).

**Wire forms (checked live on SaaS, 2026-12-16).** The CLI sends rotate as
`PATCH /api/v4/auth/webhook/secret` and delete with a flat
`{provider, secret, notBefore, notAfter}` body, as the portal does. The docs'
`POST …/secret/rotate` is a 404 and their nested delete body
(`{"provider", "secret": {…}}`) fails with `400 Encoding Error: Bad JSON`.

Destructive — secrets sign your auth webhook traffic. Use a dedicated test
provider, not your production one.

- [ ] **Nonexistent provider → clean error**
  ```bash
  dittosh server webhook-secrets list --provider definitely-not-a-provider; echo "exit: $?"
  ```
  Expect: `HTTP 400 … Provider 'definitely-not-a-provider' not found`, exit 1
  (a 404 answers `[]` on older deployments).

- [ ] **list → create → list → rotate → delete** (against an EXISTING test
      provider — substitute its real name)
  ```bash
  PROVIDER=my-test-webhook
  dittosh server webhook-secrets list --provider "$PROVIDER"
  dittosh server webhook-secrets create --provider "$PROVIDER" --not-after 2027-01-01T00:00:00Z
  SECRET=$(dittosh server webhook-secrets list --provider "$PROVIDER" --format json | jq -r '.[0].secret')
  dittosh server webhook-secrets rotate --provider "$PROVIDER" --secret "$SECRET" --not-after 2027-06-01T00:00:00Z
  dittosh server webhook-secrets delete --provider "$PROVIDER" --secret "$SECRET" -y
  ```
  Expect: existing secrets (or `[]`) initially; create prints the new secret
  JSON; rotate prints the replacement secret; delete confirms on stderr.

- [ ] **Validation: bad date → exit 2**
  ```bash
  dittosh server webhook-secrets create --provider "$PROVIDER" --not-after someday; echo "exit: $?"
  ```

- [ ] **`--not-before` on create and rotate** (a future start lets you deploy the
      secret before Ditto signs with it)
  ```bash
  dittosh server webhook-secrets create --provider "$PROVIDER" \
    --not-before 2027-01-01T00:00:00Z --not-after 2027-06-01T00:00:00Z
  dittosh server webhook-secrets rotate --provider "$PROVIDER" --secret "$SECRET" \
    --not-before 2027-01-01T00:00:00Z --not-after 2027-06-01T00:00:00Z
  ```
  Expect: the printed secret carries the requested `notBefore`.
  `--not-before` at or after `--not-after` → exit 2, no request.

## 8. Config precedence

- [ ] **Flags beat env beat .env**
  ```bash
  dittosh server execute "SELECT count(*) AS n FROM customers" \
    --url "$(grep ^DITTOSH_SERVER_URL= .env | cut -d= -f2-)" \
    --api-key "$(grep ^DITTOSH_SERVER_API_KEY= .env | cut -d= -f2-)"
  ```
  Expect: normal result. (`-f2-` keeps `=`-padding in the key.) Note that
  `--api-key` on argv is visible in `ps` and your shell history — prefer the
  env/.env layers for anything but throwaway shells.

- [ ] **Bad --api-version → exit 2 before any request** (bad flag value = usage)
  ```bash
  dittosh server execute "SELECT 1" --api-version v9; echo "exit: $?"
  ```

## 9. Revocations (docs.ditto.live/cloud/revocations)

**Permanent.** There is no delete endpoint. On a shared app, only create
revocations whose filter matches no real identity (a made-up `userID`).
Older self-managed Big Peers (1.59) have no route: an empty 404, reported as
"revocations are not available on this deployment".

- [ ] **list (paged)**
  ```bash
  dittosh server revocations list
  dittosh server revocations list --limit 1          # stderr: (more pages — continue with --cursor …)
  dittosh server revocations list --filter-contains dittosh-test
  ```

- [ ] **Bad cursor → exit 1:** `dittosh server revocations list --cursor nope`
  Expect: `HTTP 400 … Invalid cursor format. Cursor must be a valid UUID.`

- [ ] **create needs confirmation**
  ```bash
  dittosh server revocations create --filter "userID == 'x'" --reason test < /dev/null; echo "exit: $?"
  ```
  Expect: `… pass -y/--yes to confirm (non-interactive)`, exit 2, nothing sent.

- [ ] **Rejected filter → exit 1, nothing stored**
  ```bash
  dittosh server revocations create --filter "deviceId == 'x'" --reason test -y; echo "exit: $?"
  ```
  Expect: `HTTP 400 … Invalid field name 'deviceId'. Only 'userID' and
  'identityServiceMetadata' are allowed in revocation filters`. A DQL syntax
  error (`--filter "userID =="`) is a 400 with the parser message.

- [ ] **create → list** (permanent; use a throwaway identity)
  ```bash
  ID="dittosh-test-$(date +%s)"
  dittosh server revocations create --filter "userID == '$ID'" --reason "dittosh manual test" -y
  dittosh server revocations list --filter-contains "$ID"
  ```
  Expect: `{"_id": "<uuidv7>", "transactionId": n}`, then one row with that filter.

## 10. JWT login (`server login`) and `--token`

`POST {auth-url}/_ditto/auth/http_login` (form-encoded `appId`, `token`,
`provider`) exchanges your app's own auth token for an HTTP token. Only **Auth
Webhook** providers can log in: the playground's anonymous
`__playgroundProvider` answers `500 … The stored config isn't a TokenWebhook`
(SaaS and self-managed 1.59 alike). The app ID comes from the server URL; the
auth URL defaults to its origin (`--auth-url` overrides). Nothing is saved.

- [ ] **Anonymous provider → exit 1 with a hint**
  ```bash
  echo anything | dittosh server login --provider __playgroundProvider --app-token -; echo "exit: $?"
  ```
  Expect: `HTTP 500 from the Ditto auth service (Internal): Internal server
  error: The stored config isn't a TokenWebhook — provider "__playgroundProvider"
  is not an Auth Webhook provider …`, exit 1, nothing on stdout.

- [ ] **Unknown provider → exit 3**: `--provider nosuch` gives
  `(InvalidCredentials) … Auth provider 'nosuch' not found …` on SaaS (401).
  (Self-managed 1.59 answers the same text as a 500, exit 1.)

- [ ] **No app token, piped → exit 2, nothing sent**
  ```bash
  dittosh server login --provider my-webhook < /dev/null; echo "exit: $?"
  ```

- [ ] **Happy path** (needs an Auth Webhook provider on the app; see
      `plans/SDKS-4855-full-http-api.md` Phase B for the local test webhook)
  ```bash
  export DITTOSH_SERVER_APP_TOKEN=…        # whatever your webhook accepts
  dittosh server login --provider my-webhook --format json   # {httpToken, tokenExpiry}
  TOKEN=$(dittosh server login --provider my-webhook)
  (unset DITTOSH_SERVER_API_KEY; cd "$(mktemp -d)" &&
    DITTOSH_SERVER_TOKEN=$TOKEN dittosh server doctor &&
    DITTOSH_SERVER_TOKEN=$TOKEN dittosh server execute "SELECT * FROM customers LIMIT 1")
  ```
  Expect: doctor shows `token set (shell env), expires <ISO> (in …)` and
  `token accepted`; execute returns rows with the webhook identity's
  permissions. The `cd` avoids a `.env` that holds an API key.

- [ ] **API key + token → exit 2**
  ```bash
  DITTOSH_SERVER_TOKEN=x dittosh server execute "SELECT 1"; echo "exit: $?"   # with an API key configured
  ```
  Expect: `Both an API key (…) and a token (shell env) are set — use one …`.

- [ ] **Expired or bad token → exit 3 with the hint**
  ```bash
  (unset DITTOSH_SERVER_API_KEY; cd "$(mktemp -d)" &&
    DITTOSH_SERVER_TOKEN=garbage dittosh server execute "SELECT 1"; echo "exit: $?")
  ```
  Expect: `HTTP 401 … — the token was rejected (expired, revoked, or for another
  app); run "dittosh server login" again` (a JWT past its `exp` says `the token
  expired … ago`).

- [ ] **Secrets stay out of diagnostics**: after a failing `server login
  --app-token <value>` or `server execute --token <value>`,
  `<config dir>/last-error.json` shows `[redacted]` for the value, and
  `dittosh doctor --report` lists `DITTOSH_SERVER_TOKEN` /
  `DITTOSH_SERVER_APP_TOKEN` as `set (value hidden)`.

## 11. Legacy store API (`server legacy`)

`POST /api/v4/store/{find,findbyid,write}` and `POST /api/v3/store/count`, as
the portal sends them. For apps and scripts still written against the pre-DQL
API; new work should use `server execute`. Queries are the legacy query
language: arguments are `$args.name`, **not** `:name`. Use a scratch
collection; the last step removes everything in it.

- [ ] **Upsert, then find**
  ```bash
  dittosh server legacy write --upsert dittosh_scratch --id c1 --value '{"make":"Ford","year":2020}'
  dittosh server legacy write --upsert dittosh_scratch --id '{"a":1}' \
    --value '{"make":"Kia","year":2010,"views":0}' --type views=counter
  dittosh server legacy find dittosh_scratch --sort year:desc
  ```
  Expect: one result row per write (`method`, `transactionId`); find shows two
  rows, `_id` first (the second `_id` is the object `{"a":1}`), and
  `(txnId N)` on stderr.

- [ ] **Arguments: `$args` works, `:name` is rejected**
  ```bash
  dittosh server legacy find dittosh_scratch 'make == $args.m' -p m=Ford
  dittosh server legacy find dittosh_scratch 'make == :m' -p m=Ford; echo "exit: $?"
  ```
  Expect: one row; then `HTTP 400 … Invalid query: ParseError … — legacy
  queries reference arguments as $args.name, not :name`, exit 1.

- [ ] **findbyid and count**
  ```bash
  dittosh server legacy findbyid dittosh_scratch '{"a":1}' --types
  dittosh server legacy findbyid dittosh_scratch nope; echo "exit: $?"
  dittosh server legacy count dittosh_scratch
  ```
  Expect: the Kia row with `{"register": {"value": …}}` / `{"counter": …}`
  per field; `No document with id "nope" …`, exit 1; `2`.

- [ ] **Update, read back through DQL**
  ```bash
  dittosh server legacy write --update dittosh_scratch --query 'make == $args.m' -p m=Kia \
    --set color='"blue"' --increment views=2
  dittosh server execute "SELECT * FROM dittosh_scratch WHERE make = 'Kia'"
  ```
  Expect: `updated: 1, error: 0`; the DQL row has `color: "blue"`, `views: 2`.

- [ ] **A batch is not atomic**
  ```bash
  echo '[{"method":"upsert","collection":"dittosh_scratch","id":"a1","value":{"x":1}},
         {"method":"update","collection":"dittosh_scratch","query":"((","commands":[{"method":"set","path":"y","value":1}]}]' |
    dittosh server legacy write --commands -; echo "exit: $?"
  dittosh server legacy findbyid dittosh_scratch a1
  ```
  Expect: `HTTP 400 … Invalid query`, the "not atomic" warning, exit 1; the
  upsert before the failing command **was** committed (`a1` exists).

- [ ] **Remove confirms; clean up**
  ```bash
  dittosh server legacy write --remove dittosh_scratch --query true < /dev/null; echo "exit: $?"
  dittosh server legacy write --remove dittosh_scratch --query true -y
  dittosh server legacy count dittosh_scratch
  ```
  Expect: exit 2 (`pass -y/--yes`), nothing removed; then `deleted: 3`; `0`.
