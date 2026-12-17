import chalk from "chalk";
import type { Command } from "commander";
import type { FetchLike } from "../../../http/core.js";
import { OperatorClient } from "../../../operator/client.js";
import { OperatorConfigError, resolveOperatorConfig } from "../../../operator/config.js";
import { ParamError, parsePositiveInt, resolveArgsSource } from "../../../query/params.js";
import { FormatError } from "../../../render/output.js";
import { parseJsonFlag } from "../server/common.js";

/**
 * Shared wiring for every `dittosh operator` subcommand: connection flags,
 * config resolution (flags > shell env > cwd .env > defaults), usage errors.
 * HTTP failures map through the server group's withServerErrors (same
 * HttpCore error classes and exit codes).
 */

export interface OperatorOpts {
  operatorUrl?: string;
  operatorToken?: string;
  namespace?: string;
  bigPeer?: string;
  timeout?: string;
}

export interface OperatorDeps {
  fetchImpl?: FetchLike;
}

/** Connection flags on every operator subcommand. */
export function addOperatorOpts<T extends Command>(cmd: T): T {
  return cmd
    .option(
      "--operator-url <url>",
      "operator API URL (env: DITTOSH_OPERATOR_URL; default http://localhost:8080)",
    )
    .option(
      "--operator-token <token>",
      "Kubernetes token with the portal-self-managed audience (env: DITTOSH_OPERATOR_TOKEN)",
    )
    .option(
      "--namespace <ns>",
      "namespace of the Big Peer (env: DITTOSH_OPERATOR_NAMESPACE; default ditto)",
    )
    .option("--big-peer <name>", "BigPeer resource name (env: DITTOSH_OPERATOR_BIG_PEER)")
    .option("--timeout <seconds>", "request timeout (default 30)");
}

/** Resolve config and build a client; on failure print + set the exit code and return null. */
export function connectOperator(
  opts: OperatorOpts,
  deps: OperatorDeps = {},
): OperatorClient | null {
  try {
    const config = resolveOperatorConfig(opts);
    return new OperatorClient({
      baseUrl: config.baseUrl,
      token: config.token,
      namespace: config.namespace,
      bigPeer: config.bigPeer,
      fetchImpl: deps.fetchImpl,
      timeoutMs: parsePositiveInt(opts.timeout, "--timeout", 30) * 1000,
    });
  } catch (err) {
    if (err instanceof OperatorConfigError || err instanceof ParamError) {
      console.error(chalk.red(err.message));
      process.exitCode = err.exitCode;
      return null;
    }
    throw err;
  }
}

/** Print a usage error (exit 2); true when handled. */
export function usageError(err: unknown): boolean {
  if (err instanceof ParamError || err instanceof FormatError) {
    console.error(chalk.red(err.message));
    process.exitCode = err.exitCode;
    return true;
  }
  return false;
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** A JSON flag value: inline, '@file', or '-' (stdin). */
export async function readJsonOption(raw: string, flag: string): Promise<unknown> {
  if (raw === "-" && process.stdin.isTTY) {
    throw new ParamError(`${flag} - reads stdin, but stdin is a terminal`);
  }
  const text = await resolveArgsSource(raw, readStdinText, flag);
  return parseJsonFlag(text ?? "", flag);
}

/** Pretty JSON on stdout (created/fetched objects); keeps the update banner off it. */
export function printJson(value: unknown): void {
  process.env.DITTOSH_JSON_OUT = "1";
  console.log(JSON.stringify(value, null, 2));
}

export const collect = (value: string, previous: string[]) => [...previous, value];
