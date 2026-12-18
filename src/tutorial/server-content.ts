import {
  channelName,
  renderSections,
  type Section,
  sh,
  shManual,
  TMPDIR_DEFAULT,
  type TutorialContext,
  text,
} from "./content.js";

/**
 * `dittosh tutorial --topic server`: a walkthrough of `dittosh server`, the
 * Ditto Server (Big Peer) HTTP API client. Same block model as the main
 * tutorial. Runnable blocks touch only the scratch collection
 * `dittosh_tutorial` and run in tests/e2e/tutorial.test.ts against a mock
 * Ditto Server; every `dittosh server|operator|cluster` line in any block is
 * checked against the real command tree in tests/unit/tutorial-server.test.ts.
 */

/** The scratch collection every write in this tutorial goes to. */
export const SERVER_TUTORIAL_COLLECTION = "dittosh_tutorial";

const C = SERVER_TUTORIAL_COLLECTION;

export function serverTutorialSections(_ctx: TutorialContext): Section[] {
  return [
    {
      title: "Before you start",
      blocks: [
        text(`
\`dittosh server\` talks to **Ditto Server**, the Big Peer behind your Ditto app,
over its HTTP API: the same API the portal's DQL editor uses. Nothing runs
locally and nothing syncs; every command is one or more HTTPS requests.

It reads and writes your app's **real data**. Use a development app. Every write
in this tutorial goes to a scratch collection, \`${C}\`, which the last section
deletes. Sections marked **optional** need more than an API key (an Auth Webhook
provider, a connected device, or admin access) and change things outside that
collection, so read them before you run them.

You need:

- the app's **Cloud URL Endpoint**: in the portal, open the app, then
  "Connecting via HTTP" (it looks like \`xxxx.cloud.dittolive.app/<app-id>\`);
- an **API key**: in the portal, open the app, then **Auth → New API key**.
  Give it read and write access for this tutorial;
- \`jq\` for two optional examples.

See what the command group covers (this needs no account):
`),
        sh(
          `
dittosh server --help
`,
          ["execute", "doctor", "login", "legacy"],
        ),
      ],
    },
    {
      title: "Connect to your app",
      blocks: [
        text("Make a practice directory and work from it:"),
        sh(`
DITTOSH_SERVER_TUTORIAL="$(mktemp -d "${TMPDIR_DEFAULT}/dittosh-server-tutorial.XXXXXX")"
cd "$DITTOSH_SERVER_TUTORIAL"
export DITTOSH_CONFIG_DIR="$DITTOSH_SERVER_TUTORIAL/config"
export DITTOSH_DATA_DIR="$DITTOSH_SERVER_TUTORIAL/store"
printf 'Practice directory: %s\\n' "$DITTOSH_SERVER_TUTORIAL"
`),
        text(`
Enter the URL and API key. \`read -s\` keeps the key off the screen and out of
your shell history:
`),
        shManual(`
printf 'Cloud URL Endpoint: '; read -r DITTOSH_SERVER_URL
printf 'API key (hidden): '; read -rs DITTOSH_SERVER_API_KEY; echo
export DITTOSH_SERVER_URL DITTOSH_SERVER_API_KEY
`),
        text(`
dittosh looks for the URL and key in three places, and the first one wins:

1. the flags \`--url\` and \`--api-key\` (avoid \`--api-key\` outside scripts: anyone
   on the machine can see a command line in \`ps\`, and it lands in your history);
2. the shell environment: \`DITTOSH_SERVER_URL\` and \`DITTOSH_SERVER_API_KEY\`
   (the names from the Ditto docs, \`DITTO_CLOUD_URL\` and \`DITTO_API_KEY\`, also work);
3. a \`.env\` file in the current directory.

To keep the settings for this directory instead of exporting them each time,
write a \`.env\` that only you can read:
`),
        shManual(`
(umask 077; printf 'DITTOSH_SERVER_URL=%s\\nDITTOSH_SERVER_API_KEY=%s\\n' \\
  "$DITTOSH_SERVER_URL" "$DITTOSH_SERVER_API_KEY" > .env)
`),
        text(`
The URL must use \`https://\` (dittosh adds it when you leave it out). Plain
\`http://\` is allowed only for \`localhost\`, for a Big Peer behind a
port-forward. Now check everything:
`),
        sh(
          `
dittosh server doctor
`,
          ["API key accepted"],
        ),
        text(`
\`doctor\` checks three things in order: the **config** (and where each value came
from), the **connection**, and the **auth** (it runs
\`SELECT * FROM system:collections LIMIT 1\`). Each line starts with ✓ or ✗. It
exits 0 when all pass and 3 when one fails, so scripts can run it first. The key
itself is never printed, by \`doctor\` or by any error message.
`),
      ],
    },
    {
      title: "Write documents to a scratch collection",
      blocks: [
        text(`
\`server execute\` (or \`exec\`) runs one DQL statement per HTTP request. Bind
values with \`:name\` placeholders: \`--param name=value\` (\`-p\`) for one value,
\`--args\` for a JSON object, \`--args @file\` to read the object from a file, or
\`--args -\` to read it from stdin. Seed three documents:
`),
        sh(
          `
cat > people.json <<'EOF'
{"a": {"_id": "t1", "name": "Ada", "tier": "gold", "visits": 12},
 "b": {"_id": "t2", "name": "Grace", "tier": "silver", "visits": 3},
 "c": {"_id": "t3", "name": "Linus", "tier": "gold", "visits": 7}}
EOF
dittosh server execute "INSERT INTO ${C} DOCUMENTS (:a), (:b), (:c) ON ID CONFLICT DO UPDATE" --args @people.json
`,
        ),
        text(`
A mutation prints \`OK\`, then the transaction ID and the number of documents
changed, for example \`(transactionId 68990774 · 3 documents mutated)\`. Both go
to stderr; \`OK\` moves to stdout only in a terminal, so piped stdout holds only
query results.
\`ON ID CONFLICT DO UPDATE\` makes the insert safe to run again.
`),
      ],
    },
    {
      title: "Query, filter, and explain",
      blocks: [
        text(`
Results look the same as \`dittosh dql\`: a table in a terminal, JSON when you
pipe or redirect them.
`),
        sh(
          `
dittosh server execute "SELECT * FROM ${C} ORDER BY _id"
dittosh server execute "SELECT name, visits FROM ${C} WHERE tier = :tier ORDER BY visits DESC" -p tier=gold
dittosh server execute "SELECT tier, count(*) AS people FROM ${C} GROUP BY tier"
`,
          ["Ada"],
        ),
        text(`
Every read prints the transaction it ran at on stderr, like \`(transactionId N)\`.
Your app's collections are in \`system:collections\`, and \`EXPLAIN\` shows the plan
the server picked (an \`indexScan\` means it used an index):
`),
        sh(`
dittosh server execute "SELECT name FROM system:collections ORDER BY name LIMIT 10"
dittosh server execute "EXPLAIN SELECT * FROM ${C} WHERE tier = 'gold'"
`),
        text(`
\`SELECT\` needs a \`FROM\` on Ditto Server: \`SELECT 1\` is an error there, though it
works in the local store.
`),
      ],
    },
    {
      title: "Choose an output format",
      blocks: [
        text(`
\`--format\` picks \`table\`, \`json\`, \`csv\`, \`markdown\`, \`html\`, or \`vertical\`.
\`-o\` writes a file (the format comes from the extension) and prints a one-line
summary instead of the rows. \`--time\` adds how long the request took.
`),
        sh(
          `
dittosh server execute "SELECT * FROM ${C} ORDER BY _id" --format csv
dittosh server execute "SELECT * FROM ${C} ORDER BY _id" -o people.csv
dittosh server execute "SELECT * FROM ${C}" --format vertical --time
`,
          ["name"],
        ),
        text(`
Long results open in your pager (\`$PAGER\`, or \`less\`); \`--no-pager\` turns that
off and \`--max-rows\` caps the rows shown. Because stdout carries only results,
the JSON pipes straight into other tools (needs \`jq\`):
`),
        shManual(`
dittosh server execute "SELECT * FROM ${C}" | jq -r '.[] | "\\(.name): \\(.visits)"'
`),
      ],
    },
    {
      title: "Update and delete, and read your own writes",
      blocks: [
        text(`
Ditto Server computes \`SET\` values before it reads the document, so
\`SET visits = visits + 1\` is rejected ("Document references in mutation values").
Set a literal value instead, or read, compute, and write it back:
`),
        sh(
          `
dittosh server execute "UPDATE ${C} SET visits = 13, tier = 'platinum' WHERE _id = 't1'"
dittosh server execute "SELECT _id, tier, visits FROM ${C} WHERE _id = 't1'"
`,
          ["platinum"],
        ),
        text(`
A write and a later read can reach different server nodes. To make sure a read
sees a write, pass the write's transaction ID with \`--txn-id\`: the server
waits until it has applied that transaction (it gives up with HTTP 408 after
about 3 seconds if it never gets there). The ID is on stderr:
`),
        sh(
          `
TXN=$(dittosh server execute "UPDATE ${C} SET visits = 4 WHERE _id = 't2'" 2>&1 >/dev/null |
  sed -n 's/.*transactionId \\([0-9]*\\).*/\\1/p')
dittosh server execute "SELECT _id, visits FROM ${C} WHERE _id = 't2'" --txn-id "$TXN"
`,
          ["t2"],
        ),
        text(`
\`DELETE\` on the server removes a document for **every device** that syncs with
the app (\`EVICT\` only exists in the local store):
`),
        sh(
          `
dittosh server execute "DELETE FROM ${C} WHERE _id = 't3'"
`,
        ),
        text(`
Each statement has 120 seconds by default (\`--timeout <seconds>\`). A timeout
does not mean the statement failed: a mutation may still commit on the server,
so check before you run it again.
`),
      ],
    },
    {
      title: "Run a file of statements",
      blocks: [
        text(`
\`-f\` runs a file and piped stdin runs what you pipe, one HTTP request per
statement, with statements separated by \`;\`. dittosh stops at the first failure;
\`--continue-on-error\` keeps going and prints a summary. Each statement's rows
print as they arrive.
`),
        sh(
          `
cat > batch.dql <<'EOF'
INSERT INTO ${C} DOCUMENTS ({'_id': 't4', 'name': 'Lin', 'tier': 'silver', 'visits': 1}) ON ID CONFLICT DO UPDATE;
UPDATE ${C} SET tier = 'gold' WHERE _id = 't4';
SELECT _id, name, tier FROM ${C} WHERE _id = 't4'
EOF
dittosh server execute -f batch.dql
printf "SELECT count(*) AS n FROM ${C};\\nSELECT nope FROM;\\nSELECT name FROM ${C} WHERE _id = 't4';\\n" |
  dittosh server execute --continue-on-error || echo "exit code $?"
`,
          ["Lin", "exit code 1"],
        ),
        text(`
The second batch exits 1 because one statement failed, after running the other
two. A rejected key or an unreachable server stops a batch at once, even with
\`--continue-on-error\`: the next statement would fail the same way.
`),
      ],
    },
    {
      title: "Read the exit codes",
      blocks: [
        text(`
dittosh exits **0** on success, **1** when the server rejects a statement or
request, **2** for a usage mistake (nothing is sent), and **3** when the
configuration is missing, the key is rejected, or the server can't be reached.
Errors go to stderr and stdout stays empty:
`),
        sh(
          `
dittosh server execute "SELECT nope FROM ${C} WHERE" || echo "exit code $?"
DITTOSH_SERVER_API_KEY=not-a-real-key dittosh server execute "SELECT * FROM ${C}" || echo "exit code $?"
dittosh server execute --format nonsense "SELECT * FROM ${C}" || echo "exit code $?"
`,
          ["exit code 1", "exit code 3", "exit code 2"],
        ),
        text(`
When a command fails, dittosh saves it, with any secrets replaced by
\`[redacted]\`, so \`dittosh doctor --report\` can include it in a bug report.
`),
      ],
    },
    {
      title: "Move data between the local store and the server",
      blocks: [
        text(`
The local store (\`dittosh dql\`) and Ditto Server never sync with each other, but
stdout and files connect them. Copy the server's documents into a local
collection (this opens a store in the practice directory):
`),
        shManual(`
dittosh server execute "SELECT * FROM ${C}" -o people-export.json
dittosh dql import people-export.json people
dittosh dql "SELECT name, tier FROM people ORDER BY name"
`),
        text(`
And the other way: send one local document to the server, with \`--args -\`
reading the parameters from stdin (needs \`jq\`):
`),
        shManual(`
dittosh dql "INSERT INTO people DOCUMENTS ({'_id': 't5', 'name': 'Barbara', 'tier': 'gold', 'visits': 2}) ON ID CONFLICT DO UPDATE"
dittosh dql "SELECT * FROM people WHERE _id = 't5'" | jq '{doc: .[0]}' |
  dittosh server execute "INSERT INTO ${C} DOCUMENTS (:doc) ON ID CONFLICT DO UPDATE" --args -
`),
      ],
    },
    {
      title: "Upload and download attachments",
      blocks: [
        text(`
\`server attachment upload\` sends a file and prints \`{"id", "len"}\`. Store the
ID in a document to reference the blob. \`get\` downloads it: \`-o\` writes a
file, and piped output is the raw bytes (it refuses to print binary to a
terminal).
`),
        shManual(`
printf 'hello from dittosh\\n' > note.txt
ATT=$(dittosh server attachment upload note.txt | jq -r .id)
dittosh server attachment get "$ATT" -o note-copy.txt && cat note-copy.txt
dittosh server attachment get "$ATT" | wc -c
`),
        text(`
When a device adds an attachment, the document often reaches the server before
the blob does, and \`get\` answers 404 until it arrives. \`--wait 30\` retries for up
to 30 seconds. An ID that never existed looks the same, so it then fails after
the wait. These commands use the v5 API by default; \`--api-version v4\` uses the
paths the portal uses.
`),
      ],
    },
    {
      title: "Query connected devices (optional)",
      blocks: [
        text(`
**Optional: needs a device that is online and syncing with the app.**
\`server remote-execute\` runs a statement on connected peers rather than on the
server. The statement must start with \`SYNC CONTEXT\`, which picks the peers. The
output is always JSON, one entry per peer that answered:
`),
        shManual(`
dittosh server remote-execute "SYNC CONTEXT ( PEERS WHERE peerKeyString = '<peer-key>' ) SELECT * FROM ${C} LIMIT 5"
`),
        text(`
Find peer keys in the portal's device list. A statement without \`SYNC CONTEXT\`
is a usage error (exit 2), and nothing is sent.
`),
      ],
    },
    {
      title: "Log in as a user instead of an API key (optional)",
      blocks: [
        text(`
**Optional: needs an Auth Webhook provider on the app and a token your webhook
accepts.** An API key acts for the whole app. \`server login\` trades one user's
app token for a short-lived HTTP token (a JWT) that carries that user's
permissions, through \`POST /_ditto/auth/http_login\`. Anonymous providers, such as
\`__playgroundProvider\`, cannot log in this way.

dittosh reads the app token from \`--app-token -\` (stdin), from
\`DITTOSH_SERVER_APP_TOKEN\`, or from a hidden prompt. It prints the HTTP token on
stdout and the expiry on stderr, and never saves either:
`),
        shManual(`
printf 'App token (hidden): '; read -rs DITTOSH_SERVER_APP_TOKEN; echo
export DITTOSH_SERVER_APP_TOKEN
TOKEN=$(dittosh server login --provider your-webhook-provider)
dittosh server login --provider your-webhook-provider --format json | jq .tokenExpiry
`),
        text(`
Use the token in place of the API key: with both set, dittosh stops with exit
code 2 instead of guessing. \`doctor\` shows the token's expiry:
`),
        shManual(`
DITTOSH_SERVER_API_KEY= DITTOSH_SERVER_TOKEN="$TOKEN" dittosh server doctor
DITTOSH_SERVER_API_KEY= DITTOSH_SERVER_TOKEN="$TOKEN" dittosh server execute "SELECT * FROM ${C}"
`),
        text(`
Writes the user isn't allowed to make come back as a warning ("Insufficient
permissions …") and change nothing. When the token expires, requests fail with
exit code 3 and a hint to run \`server login\` again. If the app's login service is
on another host, pass \`--auth-url\`. If \`.env\` holds the API key, put the token
in a separate directory's \`.env\`, or unset the key as above.
`),
      ],
    },
    {
      title: "Manage roles and users (optional)",
      blocks: [
        text(`
**Optional: changes who can do what in the app.** These are the calls the portal
makes for role-based access control. They aren't in the public API reference, so
each command's \`--help\` documents the request it sends. Listing is safe:
`),
        shManual(`
dittosh server roles list
dittosh server users list --limit 20
`),
        text(`
\`roles create\` creates **or replaces** a role. \`--permissions\` is
\`none\`, \`read_only\`, \`write_only\`, \`read_and_write\`, or a per-collection
map where each side is \`true\`, \`false\`, or a list of DQL conditions.
Conditions may only reference the document ID (for example
\`_id.owner = 'fleet-1'\`); a condition on any other field is rejected:
`),
        shManual(`
dittosh server roles create dittosh-tutorial-reader --description "Tutorial: read the scratch collection" \\
  --permissions '{"${C}": {"read": true, "write": false}}'
dittosh server users set-roles "<user-id>" dittosh-tutorial-reader
dittosh server roles delete dittosh-tutorial-reader -y
`),
        text(`
\`users set-roles\` **replaces** a user's whole role set; with no role names it
clears them. Deletes ask first. \`-y\` skips the question, and without a terminal
and without \`-y\` they exit 2 and send nothing. Some deployments (such as the
vNext API server) do not serve these endpoints and answer 404. Ditto Server
(SaaS) currently lists and creates roles but does not serve role or user
deletes; to retire a role there, replace it with \`--permissions none\`.
`),
      ],
    },
    {
      title: "Rotate auth webhook secrets (optional)",
      blocks: [
        text(`
**Optional: needs an Auth Webhook provider, and affects live logins.** Ditto
signs its calls to your auth webhook with HMAC secrets. The usual rotation is
to create a secret whose validity starts later (\`--not-before\`), deploy it to
the webhook, and then rotate or delete the old one:
`),
        shManual(`
dittosh server webhook-secrets list --provider your-webhook-provider
dittosh server webhook-secrets create --provider your-webhook-provider \\
  --not-before 2027-01-01T00:00:00Z --not-after 2028-01-01T00:00:00Z
OLD=$(dittosh server webhook-secrets list --provider your-webhook-provider --format json | jq -r '.[0].secret')
dittosh server webhook-secrets rotate --provider your-webhook-provider --secret "$OLD" --not-after 2028-01-01T00:00:00Z
dittosh server webhook-secrets delete --provider your-webhook-provider --secret "$OLD" -y
`),
        text(`
\`rotate\` and \`delete\` look up the existing secret's validity window for you; pass
only its value. Secrets are printed because you need them for your webhook, so
keep this output out of shared logs.
`),
      ],
    },
    {
      title: "Revoke a user's devices (optional, permanent)",
      blocks: [
        text(`
**Optional and permanent: a revocation cannot be deleted.** It cuts off
certificates issued to matching identities. First make your auth webhook
reject the user. Otherwise the device just gets a new certificate, which the
revocation does not match. Listing is safe:
`),
        shManual(`
dittosh server revocations list
dittosh server revocations list --filter-contains alice --limit 10
`),
        text(`
Try \`create\` only with a throwaway identity. Filters may use only \`userID\` and
\`identityServiceMetadata\`. The command always asks first:
`),
        shManual(`
dittosh server revocations create --filter "userID == 'dittosh-tutorial-nobody'" --reason "dittosh tutorial test"
`),
        text(`
When there are more pages, \`list\` prints the cursor for the next one on stderr;
pass it back with \`--cursor\`.
`),
      ],
    },
    {
      title: "Use the legacy store API (optional)",
      blocks: [
        text(`
**Optional: only for apps still written against the pre-DQL HTTP API.** Use
\`server execute\` for anything new. The legacy commands map to
\`/store/find\`, \`findbyid\`, \`count\`, and \`write\`. Their query language names
arguments \`$args.name\` rather than \`:name\`, which the server rejects with HTTP 400:
`),
        shManual(`
dittosh server legacy find ${C} 'tier == $args.t' -p t=gold --sort visits:desc --limit 10
dittosh server legacy findbyid ${C} t1 --types
dittosh server legacy count ${C} 'visits >= $args.v' -p v=4
dittosh server legacy write --update ${C} --query '_id == $args.id' -p id=t2 --set tier='"gold"'
`),
        text(`
\`--types\` shows each field's CRDT type, and \`--increment\` adds to a counter.
A \`--commands\` batch is **not atomic**: the server runs the commands in order,
each in its own transaction, and stops at the first failure, so the commands
before it stay applied. \`--remove\` asks first.
`),
      ],
    },
    {
      title: "Point dittosh server at your own Big Peer",
      blocks: [
        text(`
Everything above works against a Big Peer you run yourself. On a self-managed
cluster, \`dittosh operator\` creates the app and an API key, and \`--server-env\`
prints the two lines \`dittosh server\` needs:
`),
        shManual(`
dittosh operator api-keys create my-app tutorial --write all --server-env >> .env
dittosh server doctor
`),
        text(`
To try this on a laptop, \`dittosh cluster init --profile classic\` writes a
complete local setup (Kubernetes manifests and a \`.env\`) and prints the commands
to run. It installs nothing itself. See \`dittosh cluster --help\` and
\`docs/local-cluster.md\` in the CLI repository.
`),
      ],
    },
    {
      title: "Clean up",
      blocks: [
        text(
          `Delete the scratch collection's documents from the server, then remove the credentials from this terminal:`,
        ),
        sh(
          `
dittosh server execute "DELETE FROM ${C} WHERE true"
dittosh server execute "SELECT count(*) AS n FROM ${C}"
`,
        ),
        shManual(`
unset DITTOSH_SERVER_URL DITTOSH_SERVER_API_KEY DITTOSH_SERVER_TOKEN DITTOSH_SERVER_APP_TOKEN TOKEN TXN ATT OLD
`),
        text(`
The practice directory holds \`.env\` (if you made one), the exports, and a local
store. Delete it in your file manager when you no longer need it, and revoke
the tutorial API key in the portal.
`),
      ],
    },
  ];
}

const TROUBLESHOOTING = `
| What you see | What to do |
| --- | --- |
| Exit code 3, "No Ditto Server URL" or "No API key" | Export the variables or create \`.env\` in the directory you run from; \`dittosh server doctor\` shows what it found. |
| HTTP 401 | The key is wrong, deleted, or for another app (on a self-managed Big Peer a deleted key keeps working for about 30 s). With a token: it expired; run \`server login\` again. |
| Exit code 2, "both an API key and a token" | Set one: \`DITTOSH_SERVER_API_KEY=\` clears the key for one command. |
| "Refusing cleartext http://" | Use the \`https://\` Cloud URL. \`http://\` is only for \`localhost\`. |
| HTTP 400 "Invalid query" | A DQL error. The message gives the position. \`SELECT\` needs a \`FROM\`. |
| HTTP 500 "Document references in mutation values" | \`SET\` can't read the document: set a literal value. |
| HTTP 404 on roles, users, revocations, or webhook secrets | This deployment does not serve that endpoint (the vNext API server, older Big Peers). |
| HTTP 408 with \`--txn-id\` | The server never reached that transaction within ~3 s; check the ID. |
| A request timed out | The statement may still have committed. Check before running it again; raise \`--timeout\`. |
| Anything else | Run \`dittosh doctor --report\` and attach the file to a GitHub issue. |
`;

/** Render the server tutorial as Markdown. */
export function renderServerTutorial(ctx: TutorialContext): string {
  const sections = serverTutorialSections(ctx);
  const out: string[] = [];
  out.push("# Ditto Server from the command line: a dittosh tutorial", "");
  out.push(
    `**Release:** \`dittosh\` ${ctx.cliVersion} · **Time:** about 30 minutes, plus the optional sections · **Shell:** Bash or Zsh`,
    "",
  );
  out.push(
    `
Use \`dittosh server\` to run DQL on your Ditto app's server, move data between
it and the local store, work with attachments, and manage the app's
authentication: user logins, roles, webhook secrets, and revocations. You need
your own Ditto app's URL and an API key. Every write goes to one scratch
collection, \`${C}\`, which the last section deletes.
`.trim(),
    "",
  );
  out.push("## What you will try", "");
  sections.forEach((s, i) => {
    out.push(`${i + 1}. ${s.title}`);
  });
  out.push(
    "",
    "Run the numbered sections in order in the same terminal. Sections marked",
    "optional need more than an API key, or change things outside the scratch",
    "collection: read them before you run them.",
    "",
  );
  out.push(...renderSections(sections));
  out.push("## Quick troubleshooting", "", TROUBLESHOOTING.trim(), "");
  out.push(
    "Every command's `--help` shows the request it sends, with examples. Leave",
    "credentials and private documents out of bug reports.",
    "",
  );
  out.push(
    "## Useful links",
    "",
    "- [Ditto Server HTTP API](https://docs.ditto.live/cloud/http-api/getting-started)",
    "- [HTTP authentication and parameters](https://docs.ditto.live/cloud/http-api/auth-and-params)",
    "- [Revocations](https://docs.ditto.live/cloud/revocations)",
    "- [Webhook security](https://docs.ditto.live/cloud/webhook-security)",
    "- [DQL documentation](https://docs.ditto.live/dql/dql)",
    "- [CLI source and issues](https://github.com/getditto/ditto-cli)",
    "",
  );
  out.push(
    `_Generated by \`dittosh tutorial --topic server\` on ${ctx.generatedOn} for ${ctx.platform} (installed through ${channelName(ctx.channel)})._`,
    "",
  );
  return out.join("\n");
}
