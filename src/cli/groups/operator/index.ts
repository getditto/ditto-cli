import chalk from "chalk";
import type { Command } from "commander";
import {
  buildKafkaBridge,
  buildPermission,
  buildProviderConfig,
  parseCollectionQueries,
  parseExpiry,
  requireName,
  validateApiKey,
  validateAuthProviders,
  validateDataBridge,
  validatePermission,
  validateProviderConfig,
  validateReplication,
} from "../../../operator/bodies.js";
import type { OperatorApiKey, OperatorClient, Replication } from "../../../operator/client.js";
import { ParamError } from "../../../query/params.js";
import { resolveFormat } from "../../../render/output.js";
import { normalizeBaseUrl, ServerConfigError } from "../../../server/config.js";
import { emitRows } from "../../../server/run.js";
import { confirmDestructive, withServerErrors } from "../server/common.js";
import {
  addOperatorOpts,
  collect,
  connectOperator,
  type OperatorDeps,
  type OperatorOpts,
  printJson,
  readJsonOption,
  usageError,
} from "./common.js";
import { collectOperatorDoctorChecks } from "./doctor.js";

/**
 * `dittosh operator`: the Ditto Operator management API on a self-managed
 * cluster (apps, API keys, auth providers, Big Peer replications, data
 * bridges). Different server and credentials from `dittosh server`. Logic and
 * body validation live in src/operator/.
 */

const GROUP_HELP = `
Manage Big Peer apps on a self-managed Kubernetes cluster through the Ditto
Operator's management API (the API the self-managed portal uses).

Configuration (first hit wins, per value):
  1. flags:        --operator-url / --operator-token / --namespace / --big-peer
  2. shell env:    DITTOSH_OPERATOR_URL / DITTOSH_OPERATOR_TOKEN /
                   DITTOSH_OPERATOR_NAMESPACE / DITTOSH_OPERATOR_BIG_PEER
  3. .env in cwd:  the same names
  4. defaults:     URL http://localhost:8080, namespace ditto

The operator API is not exposed outside the cluster; port-forward it:
  kubectl -n ditto port-forward svc/ditto-operator 8080:80

The token is a Kubernetes service-account token with the portal-self-managed
audience (any other audience gets 401 even though kubectl accepts it):
  export DITTOSH_OPERATOR_TOKEN=$(kubectl create token ditto-portal-admin -n ditto \\
    --audience=portal-self-managed --duration=24h)

Prefer env/.env over --operator-token: argv is visible in ps and your shell
history. Cleartext http:// is accepted only for loopback (a port-forward).

Commands:
  apps            list / get / create / update (PATCH) / replace (PUT) / delete
  api-keys        list / get / create (prints the key once; --server-env) / delete
  providers       add / delete auth providers (webhook or anonymous)
  replications    get / create / update (PATCH) / replace (PUT) / delete
  data-bridges    list / get / create (Kafka by flags, Mongo by --body) / delete
  doctor          check the URL, token, and Big Peer before scripting

Known operator limitation (0.18.1 through 1.0.0-experimental.4): updating an existing resource (apps
update/replace, providers add, replications update/replace) fails with HTTP 500
"metadata.managedFields must be nil". Delete and recreate, or upgrade.

Exit codes: 0 ok · 1 API error · 2 usage · 3 config/auth/connection.`;

const confirmHint = "-y, --yes";

function app(raw: string): string {
  return requireName(raw, "<app>");
}

/** Run an action: usage errors (exit 2) first, then connect, then the call. */
function action<A extends unknown[]>(
  deps: OperatorDeps,
  build: (
    ...args: A
  ) =>
    | Promise<(client: OperatorClient) => Promise<void>>
    | ((client: OperatorClient) => Promise<void>),
) {
  return withServerErrors(async (...args: A) => {
    let run: (client: OperatorClient) => Promise<void>;
    try {
      run = await build(...args);
    } catch (err) {
      if (usageError(err)) return;
      throw err;
    }
    // Commander passes (...arguments, opts, command).
    const opts = args[args.length - 2] as OperatorOpts;
    const client = connectOperator(opts, deps);
    if (!client) return;
    await run(client);
  });
}

/** List output: rows through the same renderers as `server` (table on a TTY, JSON when piped). */
function emitList(rows: unknown[], format: string | undefined): void {
  emitRows(
    rows as Record<string, unknown>[],
    {
      format: format === undefined ? undefined : resolveFormat(format),
      maxRows: 10_000,
      maxRowsExplicit: false,
    },
    0,
  );
}

function formatOpt(cmd: Command): Command {
  return cmd.option("--format <format>", "table | json | csv | markdown | html | vertical");
}

export function registerOperatorGroup(operator: Command, deps: OperatorDeps = {}): void {
  operator
    .description("Manage Big Peer apps on a self-managed cluster through the Ditto Operator API")
    .addHelpText("after", GROUP_HELP)
    .action(() => operator.help());

  // ---- doctor ------------------------------------------------------------

  addOperatorOpts(
    operator
      .command("doctor")
      .description("Check the operator URL, token, and Big Peer (GET …/app)"),
  )
    .addHelpText(
      "after",
      `
Checks, in order:
  config      URL, token (and its expiry), namespace, Big Peer resolvable, and from where
  connection  the operator answers (is the port-forward running?)
  auth        the token is accepted; lists the Big Peer's apps

Exit codes: 0 all checks pass · 3 any check failed.
`,
    )
    .action(async (opts: OperatorOpts) => {
      const checks = await collectOperatorDoctorChecks({ ...opts, fetchImpl: deps.fetchImpl });
      for (const c of checks) {
        console.log(`${c.ok ? chalk.green("✓") : chalk.red("✗")} ${c.label} — ${c.detail}`);
      }
      process.exitCode = checks.every((c) => c.ok) ? 0 : 3;
    });

  registerApps(operator, deps);
  registerApiKeys(operator, deps);
  registerProviders(operator, deps);
  registerReplications(operator, deps);
  registerDataBridges(operator, deps);
}

// ---- apps ----------------------------------------------------------------

interface AppOpts extends OperatorOpts {
  format?: string;
  appId?: string;
  authProviders?: string;
  body?: string;
  yes?: boolean;
}

function registerApps(operator: Command, deps: OperatorDeps): void {
  const apps = operator.command("apps").description("Big Peer apps (BigPeerApp resources)");

  addOperatorOpts(formatOpt(apps.command("list").description("List the Big Peer's apps"))).action(
    action(deps, (opts: AppOpts) => {
      if (opts.format !== undefined) resolveFormat(opts.format);
      return async (c) => {
        const res = await c.listApps();
        emitList(res.data, opts.format);
      };
    }),
  );

  addOperatorOpts(
    apps.command("get").description("Show one app").argument("<app>", "app name"),
  ).action(
    action(deps, (name: string, _opts: AppOpts) => {
      const a = app(name);
      return async (c) => printJson(await c.getApp(a));
    }),
  );

  addOperatorOpts(
    apps
      .command("create")
      .description("Create an app (POST …/app); the operator generates the app ID unless --app-id")
      .argument("[app]", "app name (lowercase letters, digits, '-')")
      .option("--app-id <uuid>", "use this app ID instead of a generated one")
      .option("--auth-providers <json>", "initial auth providers {name: config} ('@file', '-')")
      .option("--body <json>", "the full App object instead of flags ('@file', '-')"),
  )
    .addHelpText(
      "after",
      `
Examples:
  dittosh operator apps create my-app
  dittosh operator apps create --body @app.json
  dittosh operator apps create my-app --auth-providers '{"hook":{"tokenWebhook":{"url":"https://auth.example/ditto"}}}'

Auth provider configs are {"tokenWebhook": {"url", "version"?}} or
{"anonymous": {"permission", "sessionLength", "sharedToken"}} (as the operator
accepts them; the spec's {"type": …} form is rejected).
`,
    )
    .action(
      action(deps, async (name: string | undefined, opts: AppOpts) => {
        let body: Record<string, unknown>;
        if (opts.body !== undefined) {
          if (name || opts.appId || opts.authProviders) {
            throw new ParamError("--body replaces [app], --app-id, and --auth-providers");
          }
          const v = await readJsonOption(opts.body, "--body");
          if (typeof v !== "object" || v === null || Array.isArray(v)) {
            throw new ParamError("--body must be a JSON object (an App)");
          }
          body = v as Record<string, unknown>;
          requireName(typeof body.name === "string" ? body.name : "", "--body name");
          if (body.authProviders != null)
            validateAuthProviders(body.authProviders, "--body authProviders");
        } else {
          if (!name) throw new ParamError("pass the app name, or --body");
          body = { name: app(name) };
          if (opts.appId) {
            if (
              !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(opts.appId)
            ) {
              throw new ParamError(`--app-id must be a UUID, got "${opts.appId}"`);
            }
            body.appId = opts.appId.toLowerCase();
          }
          if (opts.authProviders) {
            body.authProviders = validateAuthProviders(
              await readJsonOption(opts.authProviders, "--auth-providers"),
            );
          }
        }
        return async (c) => printJson(await c.createApp(body as never));
      }),
    );

  for (const [verb, replace] of [
    ["update", false],
    ["replace", true],
  ] as const) {
    addOperatorOpts(
      apps
        .command(verb)
        .description(
          replace
            ? "Replace an app's auth providers (PUT …/app/{app})"
            : "Update an app's auth providers (PATCH …/app/{app})",
        )
        .argument("<app>", "app name")
        .requiredOption("--auth-providers <json>", "{name: config} ('@file', '-')"),
    ).action(
      action(deps, async (name: string, opts: AppOpts) => {
        const a = app(name);
        const authProviders = validateAuthProviders(
          await readJsonOption(opts.authProviders!, "--auth-providers"),
        );
        return async (c) => printJson(await c.updateApp(a, { authProviders }, replace));
      }),
    );
  }

  addOperatorOpts(
    apps
      .command("delete")
      .description("Delete an app and everything the operator manages for it (DELETE …/app/{app})")
      .argument("<app>", "app name")
      .option(confirmHint, "confirm without prompting", false),
  ).action(
    action(deps, (name: string, opts: AppOpts) => {
      const a = app(name);
      return async (c) => {
        if (
          !(await confirmDestructive(
            `Delete app "${a}" from ${c.namespace}/${c.bigPeer}?`,
            opts.yes,
          ))
        )
          return;
        await c.deleteApp(a);
        console.error(chalk.dim(`App "${a}" deleted`));
      };
    }),
  );
}

// ---- API keys --------------------------------------------------------------

interface KeyOpts extends OperatorOpts {
  format?: string;
  expires?: string;
  read?: string;
  write?: string;
  readQuery?: string[];
  writeQuery?: string[];
  remoteQuery?: boolean;
  qlVersion?: string;
  description?: string;
  body?: string;
  serverEnv?: string | boolean;
  yes?: boolean;
}

export const DEFAULT_SERVER_BASE = "http://localhost:8081";

function registerApiKeys(operator: Command, deps: OperatorDeps): void {
  const keys = operator
    .command("api-keys")
    .description("HTTP API keys for an app (BigPeerApiKey resources)");

  addOperatorOpts(
    formatOpt(
      keys
        .command("list")
        .description("List an app's API keys (never the key values)")
        .argument("<app>", "app name"),
    ),
  ).action(
    action(deps, (name: string, opts: KeyOpts) => {
      const a = app(name);
      if (opts.format !== undefined) resolveFormat(opts.format);
      return async (c) => emitList((await c.listApiKeys(a)).data, opts.format);
    }),
  );

  addOperatorOpts(
    keys
      .command("get")
      .description("Show one API key's settings")
      .argument("<app>", "app name")
      .argument("<name>", "key name"),
  ).action(
    action(deps, (appName: string, keyName: string, _opts: KeyOpts) => {
      const a = app(appName);
      const k = requireName(keyName, "<name>");
      return async (c) => printJson(await c.getApiKey(a, k));
    }),
  );

  addOperatorOpts(
    keys
      .command("create")
      .description("Create an API key; prints the key once (POST …/apiKey)")
      .argument("<app>", "app name")
      .argument("[name]", "key name (lowercase letters, digits, '-')")
      .option("--expires <when>", "ISO date or duration from now: 90d, 12h, 1y (default 90d)")
      .option("--read <all|none>", "read everything (default all)")
      .option("--write <all|none>", "write everything (default none)")
      .option(
        "--read-query <collection=query>",
        "allow reads matching a DQL query (repeatable)",
        collect,
        [] as string[],
      )
      .option(
        "--write-query <collection=query>",
        "allow writes matching a DQL query (repeatable)",
        collect,
        [] as string[],
      )
      .option("--remote-query", "allow remote queries on peers", false)
      .option(
        "--ql-version <0|1>",
        "query language of the permission queries: 1 DQL, 0 legacy (operator default 0)",
      )
      .option("--description <text>", "stored with the key")
      .option("--body <json>", "the full ApiKey object instead of flags ('@file', '-')")
      .option(
        "--server-env [base-url]",
        `print DITTOSH_SERVER_URL / DITTOSH_SERVER_API_KEY lines for dittosh server (base default ${DEFAULT_SERVER_BASE})`,
      ),
  )
    .addHelpText(
      "after",
      `
The key is printed once on stdout and cannot be shown again (the operator
stores only a hash). Defaults: read everything, write nothing, 90 days.

Examples:
  dittosh operator api-keys create my-app ci-reader
  dittosh operator api-keys create my-app ops --write all --expires 30d
  dittosh operator api-keys create my-app orders-only --read none \\
    --read-query "orders=true" --ql-version 1
  dittosh operator api-keys create my-app local --write all --server-env >> .env
      # DITTOSH_SERVER_URL=http://localhost:8081/<app-id>
      # DITTOSH_SERVER_API_KEY=<key>      (then: dittosh server doctor)
`,
    )
    .action(
      action(
        deps,
        async (appName: string, keyName: string | undefined, opts: KeyOpts, command: Command) => {
          const a = app(appName);
          let body: OperatorApiKey;
          if (opts.body !== undefined) {
            const flagsUsed = ["expires", "read", "write", "qlVersion", "description"].filter(
              (k) => command.getOptionValueSource(k) === "cli",
            );
            if (
              keyName ||
              flagsUsed.length ||
              opts.readQuery?.length ||
              opts.writeQuery?.length ||
              opts.remoteQuery
            ) {
              throw new ParamError("--body replaces [name] and the permission/expiry flags");
            }
            body = validateApiKey(await readJsonOption(opts.body, "--body"));
          } else {
            if (!keyName) throw new ParamError("pass the key name, or --body");
            body = {
              name: requireName(keyName, "<name>"),
              expiresAt: parseExpiry(opts.expires ?? "90d"),
              permissions: buildPermission(opts),
              ...(opts.description ? { description: opts.description } : {}),
            };
          }
          let serverBase: string | undefined;
          if (opts.serverEnv !== undefined) {
            try {
              serverBase = normalizeBaseUrl(
                opts.serverEnv === true ? DEFAULT_SERVER_BASE : String(opts.serverEnv),
              );
            } catch (err) {
              if (err instanceof ServerConfigError)
                throw new ParamError(`--server-env: ${err.message}`);
              throw err;
            }
          }
          return async (c) => {
            // Fetch the app first for --server-env: fail before a key exists.
            const appId = serverBase ? (await c.getApp(a)).appId : undefined;
            if (serverBase && !appId)
              throw new ParamError(
                `app "${a}" has no appId yet; omit --server-env and retry later`,
              );
            const key = await c.createApiKey(a, body);
            if (serverBase) {
              console.log(`DITTOSH_SERVER_URL=${serverBase}/${appId}`);
              console.log(`DITTOSH_SERVER_API_KEY=${key}`);
            } else {
              console.log(key);
            }
            console.error(
              chalk.dim(
                `API key "${body.name}" created (expires ${body.expiresAt}). It is shown once: store it now.`,
              ),
            );
          };
        },
      ),
    );

  addOperatorOpts(
    keys
      .command("delete")
      .description("Delete an API key (DELETE …/apiKey/{name})")
      .argument("<app>", "app name")
      .argument("<name>", "key name")
      .option(confirmHint, "confirm without prompting", false),
  ).action(
    action(deps, (appName: string, keyName: string, opts: KeyOpts) => {
      const a = app(appName);
      const k = requireName(keyName, "<name>");
      return async (c) => {
        if (
          !(await confirmDestructive(
            `Delete API key "${k}" of app "${a}"? Clients using it stop working.`,
            opts.yes,
          ))
        )
          return;
        await c.deleteApiKey(a, k);
        console.error(
          chalk.dim(
            `API key "${k}" deleted (the server may still accept it for about 30 s while its key cache expires)`,
          ),
        );
      };
    }),
  );
}

// ---- auth providers ----------------------------------------------------------

interface ProviderOpts extends OperatorOpts {
  webhookUrl?: string;
  webhookVersion?: string;
  anonymous?: boolean;
  sharedToken?: string;
  sessionLength?: string;
  permission?: string;
  body?: string;
  yes?: boolean;
}

function registerProviders(operator: Command, deps: OperatorDeps): void {
  const providers = operator
    .command("providers")
    .description("Auth providers of an app (webhook or anonymous)");

  addOperatorOpts(
    providers
      .command("add")
      .description("Add an auth provider (POST …/provider)")
      .argument("<app>", "app name")
      .argument("<name>", "provider name (what clients pass as the provider)")
      .option("--webhook-url <url>", "an Auth Webhook provider calling this URL")
      .option("--webhook-version <v>", "the webhook protocol version")
      .option("--anonymous", "an anonymous provider (with --shared-token)")
      .option("--shared-token <token>", "anonymous: the token clients must present")
      .option("--session-length <seconds>", "anonymous: session length (default 86400)")
      .option(
        "--permission <json>",
        "anonymous: {read, write} permissions (default read all, write none; '@file')",
      )
      .option("--body <json>", "the provider config instead of flags ('@file', '-')"),
  )
    .addHelpText(
      "after",
      `
Examples:
  dittosh operator providers add my-app my-webhook --webhook-url https://auth.example/ditto
  dittosh operator providers add my-app playground --anonymous --shared-token "$SHARED"
  dittosh operator providers add my-app hook --body '{"tokenWebhook":{"url":"https://auth.example/ditto"}}'

Then log in through it with: dittosh server login --provider <name>
(operators 0.18.1 through 1.0.0-experimental.4: adding a provider fails with HTTP 500 "metadata.managedFields
must be nil"; pass --auth-providers to "apps create" instead.)
`,
    )
    .action(
      action(deps, async (appName: string, providerName: string, opts: ProviderOpts) => {
        const a = app(appName);
        const name = providerName.trim();
        if (!name) throw new ParamError("<name> must not be empty");
        let config: Record<string, unknown>;
        if (opts.body !== undefined) {
          if (opts.webhookUrl || opts.anonymous)
            throw new ParamError("--body replaces --webhook-url / --anonymous");
          config = validateProviderConfig(await readJsonOption(opts.body, "--body"), "--body");
        } else {
          config = buildProviderConfig({
            ...opts,
            permission:
              opts.permission === undefined
                ? undefined
                : validatePermission(
                    await readJsonOption(opts.permission, "--permission"),
                    "--permission",
                  ),
          });
        }
        return async (c) => printJson(await c.addProvider(a, name, config));
      }),
    );

  addOperatorOpts(
    providers
      .command("delete")
      .description("Remove an auth provider (DELETE …/provider/{name}, as the portal sends it)")
      .argument("<app>", "app name")
      .argument("<name>", "provider name")
      .option(confirmHint, "confirm without prompting", false),
  ).action(
    action(deps, (appName: string, providerName: string, opts: ProviderOpts) => {
      const a = app(appName);
      const name = providerName.trim();
      if (!name) throw new ParamError("<name> must not be empty");
      return async (c) => {
        if (
          !(await confirmDestructive(
            `Remove provider "${name}" from app "${a}"? Its clients can no longer log in.`,
            opts.yes,
          ))
        )
          return;
        await c.deleteProvider(a, name);
        console.error(chalk.dim(`Provider "${name}" removed`));
      };
    }),
  );
}

// ---- replications ---------------------------------------------------------------

interface ReplOpts extends OperatorOpts {
  connection?: string[];
  query?: string[];
  body?: string;
  yes?: boolean;
}

async function replicationBody(
  opts: ReplOpts,
  requireName_: boolean,
): Promise<Omit<Replication, "name">> {
  if (opts.body !== undefined) {
    if (opts.connection?.length || opts.query?.length)
      throw new ParamError("--body replaces --connection / --query");
    const v = validateReplication(await readJsonOption(opts.body, "--body"), {
      requireName: false,
    });
    const { name: _n, ...rest } = v;
    return rest;
  }
  const body: Omit<Replication, "name"> = {};
  if (opts.connection?.length) body.connections = opts.connection;
  if (opts.query?.length) body.queriesByCollection = parseCollectionQueries(opts.query, "--query");
  if (!requireName_ && Object.keys(body).length === 0) {
    throw new ParamError("pass --connection and/or --query (or --body)");
  }
  validateReplication(body, { requireName: false });
  return body;
}

function registerReplications(operator: Command, deps: OperatorDeps): void {
  const repl = operator
    .command("replications")
    .description(
      "Big Peer replications of an app (BigPeerReplication resources; no list endpoint)",
    );
  const replFlags = (cmd: Command) =>
    cmd
      .option(
        "--connection <host:port>",
        "replication server of another Big Peer (repeatable)",
        collect,
        [] as string[],
      )
      .option(
        "--query <collection=query>",
        "DQL subscription to replicate (repeatable)",
        collect,
        [] as string[],
      )
      .option(
        "--body <json>",
        "{connections, queriesByCollection} instead of flags ('@file', '-')",
      );

  addOperatorOpts(
    repl
      .command("get")
      .description("Show one replication")
      .argument("<app>", "app name")
      .argument("<name>", "replication name"),
  ).action(
    action(deps, (appName: string, name: string, _opts: ReplOpts) => {
      const a = app(appName);
      const r = requireName(name, "<name>");
      return async (c) => printJson(await c.getReplication(a, r));
    }),
  );

  addOperatorOpts(
    replFlags(
      repl
        .command("create")
        .description("Create a replication (POST …/bigPeerReplication)")
        .argument("<app>", "app name")
        .argument("<name>", "replication name"),
    ),
  )
    .addHelpText(
      "after",
      `
Example:
  dittosh operator replications create my-app to-edge \\
    --connection big-peer-2.ditto.svc.cluster.local:4040 --query "cars=true"
`,
    )
    .action(
      action(deps, async (appName: string, name: string, opts: ReplOpts) => {
        const a = app(appName);
        const r = requireName(name, "<name>");
        const body = await replicationBody(opts, true);
        return async (c) => printJson(await c.createReplication(a, { name: r, ...body }));
      }),
    );

  for (const [verb, replace] of [
    ["update", false],
    ["replace", true],
  ] as const) {
    addOperatorOpts(
      replFlags(
        repl
          .command(verb)
          .description(replace ? "Replace a replication (PUT)" : "Update a replication (PATCH)")
          .argument("<app>", "app name")
          .argument("<name>", "replication name"),
      ),
    ).action(
      action(deps, async (appName: string, name: string, opts: ReplOpts) => {
        const a = app(appName);
        const r = requireName(name, "<name>");
        const body = await replicationBody(opts, false);
        return async (c) => printJson(await c.updateReplication(a, r, body, replace));
      }),
    );
  }

  addOperatorOpts(
    repl
      .command("delete")
      .description("Delete a replication")
      .argument("<app>", "app name")
      .argument("<name>", "replication name")
      .option(confirmHint, "confirm without prompting", false),
  ).action(
    action(deps, (appName: string, name: string, opts: ReplOpts) => {
      const a = app(appName);
      const r = requireName(name, "<name>");
      return async (c) => {
        if (!(await confirmDestructive(`Delete replication "${r}" of app "${a}"?`, opts.yes)))
          return;
        await c.deleteReplication(a, r);
        console.error(chalk.dim(`Replication "${r}" deleted`));
      };
    }),
  );
}

// ---- data bridges ---------------------------------------------------------------

interface BridgeOpts extends OperatorOpts {
  format?: string;
  source?: string[];
  streamType?: string;
  partitions?: string;
  displayName?: string;
  description?: string;
  body?: string;
  yes?: boolean;
}

function registerDataBridges(operator: Command, deps: OperatorDeps): void {
  const bridges = operator
    .command("data-bridges")
    .description("Data bridges of an app (Kafka streams, Mongo connectors)");

  addOperatorOpts(
    formatOpt(
      bridges
        .command("list")
        .description("List an app's data bridges")
        .argument("<app>", "app name"),
    ),
  ).action(
    action(deps, (appName: string, opts: BridgeOpts) => {
      const a = app(appName);
      if (opts.format !== undefined) resolveFormat(opts.format);
      return async (c) => emitList((await c.listDataBridges(a)).data, opts.format);
    }),
  );

  addOperatorOpts(
    bridges
      .command("get")
      .description("Show one data bridge (with its status)")
      .argument("<app>", "app name")
      .argument("<name>", "bridge name"),
  ).action(
    action(deps, (appName: string, name: string, _opts: BridgeOpts) => {
      const a = app(appName);
      const b = requireName(name, "<name>");
      return async (c) => printJson(await c.getDataBridge(a, b));
    }),
  );

  addOperatorOpts(
    bridges
      .command("create")
      .description("Create a data bridge (POST …/dataBridge); Kafka by flags, anything by --body")
      .argument("<app>", "app name")
      .argument("[name]", "bridge name")
      .option(
        "--source <collection=query>",
        "Kafka: stream documents matching a DQL query (repeatable; none = everything)",
        collect,
        [] as string[],
      )
      .option("--stream-type <type>", "Kafka: untyped (default), typed, or heartbeat")
      .option("--partitions <n>", "Kafka: topic partitions, 1 to 1000 (default 10)")
      .option("--display-name <text>", "name shown in the portal")
      .option("--description <text>", "stored with the bridge")
      .option("--body <json>", "the full data bridge object instead of flags ('@file', '-')"),
  )
    .addHelpText(
      "after",
      `
Examples:
  dittosh operator data-bridges create my-app orders-stream --source "orders=status = 'done'"
  dittosh operator data-bridges create my-app --body @mongo-bridge.json
`,
    )
    .action(
      action(
        deps,
        async (appName: string, name: string | undefined, opts: BridgeOpts, command: Command) => {
          const a = app(appName);
          let body: Record<string, unknown>;
          if (opts.body !== undefined) {
            const used = ["streamType", "partitions", "displayName", "description"].filter(
              (k) => command.getOptionValueSource(k) === "cli",
            );
            if (name || used.length || opts.source?.length)
              throw new ParamError("--body replaces [name] and the bridge flags");
            body = validateDataBridge(await readJsonOption(opts.body, "--body"));
          } else {
            if (!name) throw new ParamError("pass the bridge name, or --body");
            body = buildKafkaBridge(requireName(name, "<name>"), opts);
          }
          return async (c) => printJson(await c.createDataBridge(a, body as never));
        },
      ),
    );

  addOperatorOpts(
    bridges
      .command("delete")
      .description("Delete a data bridge")
      .argument("<app>", "app name")
      .argument("<name>", "bridge name")
      .option(confirmHint, "confirm without prompting", false),
  ).action(
    action(deps, (appName: string, name: string, opts: BridgeOpts) => {
      const a = app(appName);
      const b = requireName(name, "<name>");
      return async (c) => {
        if (!(await confirmDestructive(`Delete data bridge "${b}" of app "${a}"?`, opts.yes)))
          return;
        await c.deleteDataBridge(a, b);
        console.error(chalk.dim(`Data bridge "${b}" deleted`));
      };
    }),
  );
}
