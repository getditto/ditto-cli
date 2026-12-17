import chalk from "chalk";
import type { Command } from "commander";
import {
  ParamError,
  parseParams,
  parsePositiveInt,
  resolveArgsSource,
} from "../../../query/params.js";
import { FormatError, resolveFormat } from "../../../render/output.js";
import {
  type LegacyFindOptions,
  type LegacyWriteCommand,
  PortalApiError,
} from "../../../server/client.js";
import {
  buildUpdateCommands,
  documentsToRows,
  parseDocumentId,
  parseSort,
  parseTypeOverrides,
  transactionNote,
  validateWriteCommands,
  writeFailures,
} from "../../../server/legacy.js";
import { emitRows, type ServerRunOptions } from "../../../server/run.js";
import { note, validateOutPath } from "../dql/run.js";
import {
  addServerOpts,
  confirmDestructive,
  connect,
  parseJsonFlag,
  type ServerDeps,
  stripEq,
  withServerErrors,
} from "./common.js";

/**
 * `dittosh server legacy`: the pre-DQL store API (find / findbyid / count /
 * write), for apps and scripts still written against it. Request bodies follow
 * specs/ditto-server.openapi.json; versions follow the portal (count = v3,
 * the rest v4). Logic lives in src/server/legacy.ts.
 */

interface LegacyOpts {
  url?: string;
  apiKey?: string;
  token?: string;
  param?: string[];
  args?: string;
  txnId?: string;
  timeout?: string;
  format?: string;
  out?: string;
  maxRows?: string;
  pager?: boolean;
  time?: boolean;
  // find
  sort?: string[];
  limit?: string;
  offset?: string;
  types?: boolean;
  formatAttachment?: boolean;
  describe?: boolean;
  // write
  upsert?: string;
  update?: string;
  remove?: string;
  commands?: string;
  query?: string;
  value?: string;
  id?: string;
  type?: string[];
  set?: string[];
  increment?: string[];
  yes?: boolean;
}

const collect = (value: string, previous: string[]) => [...previous, value];

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** Print a usage error (exit 2); true when handled. */
function usageError(err: unknown): boolean {
  if (err instanceof ParamError || err instanceof FormatError) {
    console.error(chalk.red(err.message));
    process.exitCode = err.exitCode;
    return true;
  }
  return false;
}

/** Only one flag can consume stdin per invocation. */
function assertOneStdin(opts: LegacyOpts): void {
  const readers = (["args", "value", "commands"] as const).filter((k) => opts[k] === "-");
  if (readers.length > 1) {
    throw new ParamError(`only one of --${readers.join(", --")} can read stdin ("-")`);
  }
  if (readers.length === 1 && process.stdin.isTTY) {
    throw new ParamError(`--${readers[0]} - reads stdin, but stdin is a terminal`);
  }
}

async function queryArgs(opts: LegacyOpts): Promise<Record<string, unknown> | undefined> {
  const argsJson = await resolveArgsSource(opts.args, readStdinText);
  return parseParams(
    opts.param?.map((p) => p.replace(/^=/, "")),
    argsJson,
  );
}

function parseTxnId(raw: string | undefined): number | undefined {
  return raw === undefined ? undefined : parsePositiveInt(raw, "--txn-id", 0, { min: 0 });
}

function timeoutMs(raw: string | undefined): number {
  return parsePositiveInt(raw, "--timeout", 30) * 1000;
}

/** Rendering options shared by find/findbyid (same pipeline as `server execute`). */
function renderOpts(opts: LegacyOpts, command: Command): ServerRunOptions {
  const out = stripEq(opts.out);
  if (out) {
    const outError = validateOutPath(out);
    if (outError) throw new ParamError(outError);
  }
  return {
    format: opts.format === undefined ? undefined : resolveFormat(opts.format),
    maxRows: parsePositiveInt(opts.maxRows, "--max-rows", 10_000),
    maxRowsExplicit: command.getOptionValueSource("maxRows") === "cli",
    out,
    pager: opts.pager,
    time: opts.time,
  };
}

function addReadOutputOpts(cmd: Command): Command {
  return cmd
    .option("--txn-id <n>", "X-DITTO-TXN-ID: wait until the server reaches this transaction")
    .option("--timeout <seconds>", "request timeout (default 30)")
    .option("-o, --out <path>", "write results to a file (format from extension or --format)")
    .option("--format <format>", "table | json | csv | markdown | html | vertical")
    .option("--max-rows <n>", "maximum rows to display", "10000")
    .option("--no-pager", "never pipe results through $PAGER/less")
    .option("--time", "print timing after the results", false);
}

function addArgsOpts(cmd: Command): Command {
  return cmd
    .option(
      "-p, --param <name=value>",
      "set $args.name (repeatable; values JSON-parsed, string fallback)",
      collect,
      [] as string[],
    )
    .option("--args <json>", "the args object ('-' reads stdin, '@file' reads a file)");
}

const LEGACY_HELP = `
LEGACY API. These commands use the pre-DQL store endpoints
(POST /api/v4/store/{find,findbyid,write}, /api/v3/store/count). They exist for
apps and scripts still written against them. For new work use
"dittosh server execute", which runs full DQL (SELECT/INSERT/UPDATE/DELETE).

Queries use the legacy query language, not DQL:
  name == "Ada" && age >= 21          true (everything)
  Arguments are $args.<name>, NOT :name. A :name placeholder is rejected by
  the server (HTTP 400 "Invalid query: ParseError").

Docs: https://docs.ditto.live/cloud/http-api (legacy store endpoints)
`;

export function registerLegacyCommands(server: Command, deps: ServerDeps = {}): void {
  const legacy = server
    .command("legacy")
    .description("Legacy pre-DQL store API: find, findbyid, count, write (prefer execute)")
    .addHelpText("after", LEGACY_HELP);

  // ---- find --------------------------------------------------------------

  addServerOpts(
    addReadOutputOpts(
      addArgsOpts(
        legacy
          .command("find")
          .description("Query a collection (POST /api/v4/store/find)")
          .argument("<collection>", "collection name")
          .argument("[query]", 'legacy query expression (default "true": every document)')
          .option(
            "--sort <property[:asc|desc]>",
            "sort by a property (repeatable, in priority order)",
            collect,
            [] as string[],
          )
          .option("--limit <n>", "maximum documents to return (server default 1000)")
          .option("--offset <n>", "documents to skip (with --limit, for paging)")
          .option("--types", "show each field's CRDT type (serializedAs latestValuesAndTypes)")
          .option("--format-attachment", "format attachment fields for display")
          .option("--describe", "return the query plan instead of documents"),
      ),
    ),
  )
    .addHelpText(
      "after",
      `
Rows are shaped like DQL results: _id first, then the document's fields.
The transaction the read ran at is printed on stderr as (txnId N).

Examples:
  dittosh server legacy find cars
  dittosh server legacy find cars 'color == $args.c' -p c=blue --sort year:desc --limit 10
  dittosh server legacy find cars --types --format json | jq '.[0]'
`,
    )
    .action(
      withServerErrors(
        async (
          collection: string,
          query: string | undefined,
          opts: LegacyOpts,
          command: Command,
        ) => {
          let render: ServerRunOptions;
          let body: LegacyFindOptions;
          let read: { txnId?: number; timeoutMs: number };
          try {
            assertOneStdin(opts);
            render = renderOpts(opts, command);
            const args = await queryArgs(opts);
            const sort = parseSort(opts.sort);
            body = {
              ...(args ? { args } : {}),
              ...(sort ? { sort } : {}),
              ...(opts.limit !== undefined
                ? { limit: parsePositiveInt(opts.limit, "--limit", 1000) }
                : {}),
              ...(opts.offset !== undefined
                ? { offset: parsePositiveInt(opts.offset, "--offset", 0, { min: 0 }) }
                : {}),
              ...(opts.describe ? { describe: true } : {}),
              ...(opts.types ? { serializedAs: "latestValuesAndTypes" as const } : {}),
              ...(opts.formatAttachment ? { formatAttachment: true } : {}),
            };
            read = { txnId: parseTxnId(opts.txnId), timeoutMs: timeoutMs(opts.timeout) };
            if (!collection.trim()) throw new ParamError("<collection> must not be empty");
          } catch (err) {
            if (usageError(err)) return;
            throw err;
          }
          const conn = connect(opts, deps);
          if (!conn) return;
          const started = performance.now();
          const res = await conn.client.legacyFind(collection, query ?? "true", body, read);
          const r = emitRows(documentsToRows(res.documents), render, performance.now() - started);
          if (res.txnId !== undefined) note(`(txnId ${res.txnId})`);
          if (!r.ok) process.exitCode = 1;
        },
      ),
    );

  // ---- findbyid ----------------------------------------------------------

  addServerOpts(
    addReadOutputOpts(
      legacy
        .command("findbyid")
        .description("Get one document by id (POST /api/v4/store/findbyid)")
        .argument("<collection>", "collection name")
        .argument("<id>", "document id; JSON-parsed like -p values (42, '{\"a\":1}', '\"42\"')")
        .option("--types", "show each field's CRDT type (serializedAs latestValuesAndTypes)")
        .option("--format-attachment", "format attachment fields for display"),
    ),
  )
    .addHelpText(
      "after",
      `
The id is JSON-parsed with a string fallback: abc and "abc" are the string
abc, 42 is the number 42 ('"42"' for the string), '{"a":1,"b":"x"}' is an
object id. No such document → a message on stderr and exit 1.

Examples:
  dittosh server legacy findbyid cars c1
  dittosh server legacy findbyid orders '{"store":7,"n":1}' --format json
`,
    )
    .action(
      withServerErrors(
        async (collection: string, rawId: string, opts: LegacyOpts, command: Command) => {
          let render: ServerRunOptions;
          let id: unknown;
          let read: { txnId?: number; timeoutMs: number };
          try {
            render = renderOpts(opts, command);
            id = parseDocumentId(rawId, "<id>");
            read = { txnId: parseTxnId(opts.txnId), timeoutMs: timeoutMs(opts.timeout) };
          } catch (err) {
            if (usageError(err)) return;
            throw err;
          }
          const conn = connect(opts, deps);
          if (!conn) return;
          const started = performance.now();
          const res = await conn.client.legacyFindById(
            collection,
            id,
            {
              ...(opts.types ? { serializedAs: "latestValuesAndTypes" as const } : {}),
              ...(opts.formatAttachment ? { formatAttachment: true } : {}),
            },
            read,
          );
          if (res.fields === undefined) {
            console.error(
              chalk.red(`No document with id ${JSON.stringify(id)} in ${collection}`) +
                (res.txnId !== undefined ? chalk.dim(` (txnId ${res.txnId})`) : ""),
            );
            process.exitCode = 1;
            return;
          }
          const rows = documentsToRows([{ id: res.id, fields: res.fields }]);
          const r = emitRows(rows, render, performance.now() - started);
          if (res.txnId !== undefined) note(`(txnId ${res.txnId})`);
          if (!r.ok) process.exitCode = 1;
        },
      ),
    );

  // ---- count -------------------------------------------------------------

  addServerOpts(
    addArgsOpts(
      legacy
        .command("count")
        .description("Count matching documents (POST /api/v3/store/count)")
        .argument("<collection>", "collection name")
        .argument("[query]", 'legacy query expression (default "true": every document)')
        .option("--txn-id <n>", "X-DITTO-TXN-ID: wait until the server reaches this transaction")
        .option("--timeout <seconds>", "request timeout (default 30)")
        .option("--format <format>", "text (default: the number alone) or json ({count, txnId})"),
    ),
  )
    .addHelpText(
      "after",
      `
Examples:
  dittosh server legacy count cars
  dittosh server legacy count cars 'year >= $args.y' -p y=2020
  dittosh server legacy count cars --format json      # {"count": 12, "txnId": 9000}
`,
    )
    .action(
      withServerErrors(async (collection: string, query: string | undefined, opts: LegacyOpts) => {
        let args: Record<string, unknown> | undefined;
        let read: { txnId?: number; timeoutMs: number };
        try {
          if (opts.format !== undefined && opts.format !== "text" && opts.format !== "json") {
            throw new ParamError(`--format must be text or json — got "${opts.format}"`);
          }
          assertOneStdin(opts);
          args = await queryArgs(opts);
          read = { txnId: parseTxnId(opts.txnId), timeoutMs: timeoutMs(opts.timeout) };
        } catch (err) {
          if (usageError(err)) return;
          throw err;
        }
        const conn = connect(opts, deps);
        if (!conn) return;
        const res = await conn.client.legacyCount(collection, query ?? "true", args, read);
        if (opts.format === "json") {
          process.env.DITTOSH_JSON_OUT = "1";
          console.log(JSON.stringify({ count: res.count, txnId: res.txnId }, null, 2));
        } else {
          console.log(String(res.count));
          if (res.txnId !== undefined) note(`(txnId ${res.txnId})`);
        }
      }),
    );

  // ---- write -------------------------------------------------------------

  addServerOpts(
    addArgsOpts(
      legacy
        .command("write")
        .description("Upsert, update, or remove documents (POST /api/v4/store/write)")
        .option("--upsert <collection>", "insert or replace one document (--value, optional --id)")
        .option(
          "--update <collection>",
          "change fields of documents matching --query (--set/--increment)",
        )
        .option("--remove <collection>", "remove documents matching --query (confirms)")
        .option(
          "--commands <json>",
          "a raw WriteRequest batch: JSON array or {commands: [...]} ('-' stdin, '@file')",
        )
        .option("--query <query>", "legacy query for --update/--remove ($args.name for arguments)")
        .option("--value <json>", "the document for --upsert ('-' stdin, '@file')")
        .option(
          "--id <id>",
          "document id for --upsert (JSON-parsed like -p values; default: generated)",
        )
        .option(
          "--type <path=counter|register|attachment>",
          "--upsert: CRDT type override for a field (repeatable)",
          collect,
          [] as string[],
        )
        .option(
          "--set <path=value>",
          "--update: set a field (repeatable; value JSON-parsed)",
          collect,
          [] as string[],
        )
        .option(
          "--increment <path=n>",
          "--update: add n to a counter field (repeatable)",
          collect,
          [] as string[],
        )
        .option("--timeout <seconds>", "request timeout (default 30)")
        .option("--format <format>", "results as table | json | csv | markdown | html | vertical")
        .option("--no-pager", "never pipe results through $PAGER/less")
        .option("-y, --yes", "confirm removes without prompting", false),
    ),
  )
    .addHelpText(
      "after",
      `
Pass exactly one of --upsert, --update, --remove, or --commands.

  dittosh server legacy write --upsert cars --id c1 --value '{"make":"Ford","year":2020}'
  dittosh server legacy write --upsert cars --value @car.json --type views=counter
  dittosh server legacy write --update cars --query 'make == $args.m' -p m=Ford \\
    --set color='"blue"' --increment views=1
  dittosh server legacy write --remove cars --query 'year < 2000' -y
  dittosh server legacy write --commands @batch.json      # [{"method":"upsert",…}, …]

Prints one result row per command (method, transactionId, updated/deleted, and
failure counters). Exit 1 when any command reports failed documents (error,
permissionDenied, internalError).

A batch is NOT atomic: the server runs the commands in order, one transaction
each, and stops at the first failure. Commands before the failing one stay
committed. --commands is checked client-side before anything is sent.

Exit codes: 0 ok · 1 API error or failed documents · 2 usage (incl. a remove
without -y when not interactive) · 3 config/auth/connection.
`,
    )
    .action(
      withServerErrors(async (opts: LegacyOpts) => {
        let commands: LegacyWriteCommand[];
        let format: string | undefined;
        try {
          assertOneStdin(opts);
          format = opts.format === undefined ? undefined : resolveFormat(opts.format);
          commands = await buildWrite(opts);
        } catch (err) {
          if (usageError(err)) return;
          throw err;
        }

        const removes = commands.filter((c) => c.method === "remove");
        if (removes.length > 0) {
          const what =
            removes.length === 1
              ? `Remove documents matching ${JSON.stringify(removes[0]!.query)} from ${removes[0]!.collection}?`
              : `Run a batch with ${removes.length} remove commands?`;
          if (!(await confirmDestructive(what, opts.yes))) {
            if (process.exitCode === undefined) console.error("Cancelled.");
            return;
          }
        }

        const conn = connect(opts, deps);
        if (!conn) return;
        const started = performance.now();
        let results: Awaited<ReturnType<typeof conn.client.legacyWrite>>;
        try {
          results = await conn.client.legacyWrite(commands, { timeoutMs: timeoutMs(opts.timeout) });
        } catch (err) {
          // The server stops at the failing command; earlier ones are committed.
          if (err instanceof PortalApiError && err.exitCode === 1 && commands.length > 1) {
            console.error(chalk.red(err.message));
            console.error(
              chalk.yellow(
                "The batch is not atomic: commands before the failing one may already be committed " +
                  '(check with "server legacy find").',
              ),
            );
            process.exitCode = 1;
            return;
          }
          throw err;
        }
        emitRows(
          results as Record<string, unknown>[],
          { format, maxRows: 10_000, maxRowsExplicit: false, pager: opts.pager },
          performance.now() - started,
        );
        const txn = transactionNote(results);
        if (txn) note(`(${txn})`);
        const failures = writeFailures(results);
        for (const f of failures) console.error(chalk.yellow(`warning: ${f}`));
        if (failures.length > 0) process.exitCode = 1;
      }),
    );
}

/** The WriteRequest commands from the write flags; ParamError on misuse. */
async function buildWrite(opts: LegacyOpts): Promise<LegacyWriteCommand[]> {
  const modes = (["upsert", "update", "remove", "commands"] as const).filter(
    (k) => opts[k] !== undefined,
  );
  if (modes.length !== 1) {
    throw new ParamError(
      modes.length === 0
        ? "pass one of --upsert <collection>, --update <collection>, --remove <collection>, or --commands <json>"
        : `pass only one of --${modes.join(", --")}`,
    );
  }
  const mode = modes[0]!;
  const used = (keys: (keyof LegacyOpts)[]) =>
    keys.filter((k) => {
      const v = opts[k];
      return Array.isArray(v) ? v.length > 0 : v !== undefined;
    });
  const reject = (keys: (keyof LegacyOpts)[]) => {
    const bad = used(keys);
    if (bad.length) {
      const flag = (k: string) => `--${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
      throw new ParamError(`${bad.map(flag).join(", ")} cannot be used with --${mode}`);
    }
  };

  if (mode === "commands") {
    reject(["query", "value", "id", "type", "set", "increment", "param", "args"]);
    const raw = await resolveArgsSource(opts.commands, readStdinText, "--commands");
    return validateWriteCommands(parseJsonFlag(raw ?? "", "--commands"));
  }

  const collection = opts[mode]!.trim();
  if (!collection) throw new ParamError(`--${mode} needs a collection name`);

  if (mode === "upsert") {
    reject(["query", "set", "increment", "param", "args"]);
    if (opts.value === undefined) throw new ParamError("--upsert needs --value <json>");
    const raw = await resolveArgsSource(opts.value, readStdinText, "--value");
    const value = parseJsonFlag(raw ?? "", "--value");
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new ParamError("--value must be a JSON object (the document)");
    }
    const overrides = parseTypeOverrides(opts.type);
    return [
      {
        method: "upsert",
        collection,
        ...(opts.id !== undefined ? { id: parseDocumentId(opts.id, "--id") } : {}),
        value,
        ...(overrides ? { valueTypeOverrides: overrides } : {}),
      },
    ];
  }

  // update / remove
  reject(["value", "id", "type", ...(mode === "remove" ? (["set", "increment"] as const) : [])]);
  const query = opts.query?.trim();
  if (!query) {
    throw new ParamError(`--${mode} needs --query <query> (use --query true for every document)`);
  }
  const args = await queryArgs(opts);
  const base = { collection, query, ...(args ? { args } : {}) };
  if (mode === "remove") return [{ method: "remove", ...base }];
  return [{ method: "update", ...base, commands: buildUpdateCommands(opts) }];
}
