import chalk from "chalk";
import type { Command } from "commander";
import { ParamError, parsePositiveInt } from "../../../query/params.js";
import { FormatError, resolveFormat } from "../../../render/output.js";
import { emitRows } from "../../../server/run.js";
import { note } from "../dql/run.js";
import {
  addServerOpts,
  confirmDestructive,
  connect,
  type ServerDeps,
  withServerErrors,
} from "./common.js";

/**
 * Certificate revocations (docs.ditto.live/cloud/revocations):
 *   POST /api/v4/auth/revocations  {filter, reason} → {_id, filter, reason, createdAt, transactionId}
 *   GET  /api/v4/auth/revocations?filter_contains&cursor&limit → {revocations, hasMore, cursor?}
 * Revocations are permanent: there is no delete endpoint.
 */

interface ServerOnlyOpts {
  url?: string;
  apiKey?: string;
  token?: string;
}

/** The server's documented limit for both fields. */
export const REVOCATION_FIELD_MAX = 16_384;

/** Client-side copy of the server's 400 checks, so a bad value never reaches a permanent write. */
export function requireRevocationField(raw: string | undefined, flag: string): string {
  const value = raw?.trim();
  if (!value) throw new ParamError(`${flag} is required and must not be empty`);
  if (value.length > REVOCATION_FIELD_MAX) {
    throw new ParamError(
      `${flag} must be at most ${REVOCATION_FIELD_MAX.toLocaleString()} characters, got ${value.length.toLocaleString()}`,
    );
  }
  return value;
}

function printUsageError(err: unknown): boolean {
  if (err instanceof ParamError || err instanceof FormatError) {
    console.error(chalk.red(err.message));
    process.exitCode = err.exitCode;
    return true;
  }
  return false;
}

export function registerRevocationCommands(server: Command, deps: ServerDeps = {}): void {
  const revocations = server
    .command("revocations")
    .description("Revoke peer certificates by identity filter (permanent)")
    .addHelpText(
      "after",
      `
A revocation invalidates certificates Ditto Server issued to peers whose
identity matches a DQL filter over userID and identityServiceMetadata (the
fields your auth webhook returns). It propagates to connected peers and across
the mesh. It only affects certificates issued before it was created.

Revocations are permanent: there is no delete endpoint and no un-revoke.

Docs: https://docs.ditto.live/cloud/revocations
`,
    );

  addServerOpts(
    revocations
      .command("create")
      .description("Create a permanent revocation (POST /api/v4/auth/revocations)")
      .requiredOption("--filter <dql>", "DQL filter over userID / identityServiceMetadata")
      .requiredOption("--reason <text>", "why access was revoked (stored with the entry)")
      .option("-y, --yes", "confirm without prompting", false),
  )
    .addHelpText(
      "after",
      `
FIRST make your auth webhook reject the matching identities. Peers refresh
their tokens automatically, and a revocation only matches certificates issued
before it. If the webhook still answers "authenticate: true", the peer gets a
fresh certificate the revocation does not match, and keeps its access.

Filters may use only userID and identityServiceMetadata; anything else, an
empty value, or more than 16,384 characters is rejected (HTTP 400).

This cannot be undone: the command always asks (-y to skip; piped without -y
is a usage error, exit 2).

Request body: { "filter": "<dql>", "reason": "<text>" }
Prints:       { "_id": "<uuidv7>", "transactionId": n }

Examples:
  dittosh server revocations create --filter "userID == 'alice'" --reason "Employee offboarded"
  dittosh server revocations create \\
    --filter "identityServiceMetadata.storeID == 'store-456'" --reason "Store closed" -y
`,
    )
    .action(
      withServerErrors(
        async (opts: ServerOnlyOpts & { filter?: string; reason?: string; yes?: boolean }) => {
          let filter: string;
          let reason: string;
          try {
            filter = requireRevocationField(opts.filter, "--filter");
            reason = requireRevocationField(opts.reason, "--reason");
          } catch (err) {
            if (printUsageError(err)) return;
            throw err;
          }
          const conn = connect(opts, deps);
          if (!conn) return;
          if (
            !(await confirmDestructive(
              `Permanently revoke certificates matching: ${filter}? (cannot be undone)`,
              opts.yes,
            ))
          ) {
            return;
          }
          const rev = await conn.client.createRevocation(filter, reason);
          console.log(JSON.stringify({ _id: rev._id, transactionId: rev.transactionId }, null, 2));
        },
      ),
    );

  addServerOpts(
    revocations
      .command("list")
      .description("List revocations (GET /api/v4/auth/revocations)")
      .option("--filter-contains <text>", "case-sensitive substring of the filter")
      .option("--limit <n>", "page size (the server's default when omitted)")
      .option("--cursor <cursor>", "continue from a previous page")
      .option("--format <format>", "table | json | csv | markdown | html | vertical")
      .option("--max-rows <n>", "maximum rows to display", "10000")
      .option("--no-pager", "never pipe results through $PAGER/less"),
  )
    .addHelpText(
      "after",
      `
Rows: _id, filter, reason, createdAt. When more pages exist, the cursor for the
next one is printed on stderr.

Examples:
  dittosh server revocations list
  dittosh server revocations list --filter-contains alice --limit 50
  dittosh server revocations list --cursor <from-previous-page>
`,
    )
    .action(
      withServerErrors(
        async (
          opts: ServerOnlyOpts & {
            filterContains?: string;
            limit?: string;
            cursor?: string;
            format?: string;
            maxRows?: string;
            pager?: boolean;
          },
        ) => {
          let maxRows: number;
          let limit: number | undefined;
          try {
            if (opts.format !== undefined) resolveFormat(opts.format);
            maxRows = parsePositiveInt(opts.maxRows, "--max-rows", 10_000);
            limit =
              opts.limit === undefined ? undefined : parsePositiveInt(opts.limit, "--limit", 0);
          } catch (err) {
            if (printUsageError(err)) return;
            throw err;
          }
          const conn = connect(opts, deps);
          if (!conn) return;
          const page = await conn.client.listRevocations({
            filterContains: opts.filterContains,
            cursor: opts.cursor,
            limit,
          });
          const rows = page.revocations.map((r) => ({
            _id: r._id,
            filter: r.filter ?? "",
            reason: r.reason ?? "",
            createdAt: r.createdAt ?? "",
          }));
          const r = emitRows(
            rows,
            { format: opts.format, maxRows, maxRowsExplicit: false, pager: opts.pager },
            0,
          );
          if (!r.ok) process.exitCode = 1;
          if (page.hasMore && page.cursor) {
            note(`(more pages — continue with --cursor ${page.cursor})`);
          }
        },
      ),
    );
}
