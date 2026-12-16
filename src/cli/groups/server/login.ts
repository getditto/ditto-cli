import chalk from "chalk";
import type { Command } from "commander";
import { ParamError, parsePositiveInt } from "../../../query/params.js";
import {
  APP_TOKEN_ENV,
  appIdFromUrl,
  type ConfigSource,
  normalizeBaseUrl,
  pick,
  readDotEnv,
  relativeTime,
  resolveServerUrl,
  ServerConfigError,
} from "../../../server/config.js";
import { defaultAuthUrl, httpLogin } from "../../../server/login.js";
import { type ServerDeps, withServerErrors } from "./common.js";

/**
 * `dittosh server login`: exchange the app's own auth token for a Ditto
 * Server HTTP token (POST {auth-url}/_ditto/auth/http_login). The token is
 * printed, never cached (no credentials on disk); use it as
 * DITTOSH_SERVER_TOKEN or --token.
 */

export type AppTokenSource = ConfigSource | "stdin" | "prompt";

export interface AppTokenInput {
  /** --app-token value: a token, or "-" to read stdin. */
  flag?: string;
  env?: NodeJS.ProcessEnv;
  dotEnv?: Record<string, string>;
  /** Both stdin and stderr are terminals (a hidden prompt is possible). */
  interactive: boolean;
  readStdin: () => Promise<string>;
  prompt: () => Promise<string>;
}

/**
 * Where the app token comes from, in order: `--app-token -` (stdin),
 * `--app-token <value>`, DITTOSH_SERVER_APP_TOKEN (shell env, then cwd .env),
 * a hidden prompt on a terminal. Nothing usable → ParamError (exit 2).
 */
export async function resolveAppToken(
  input: AppTokenInput,
): Promise<{ token: string; source: AppTokenSource }> {
  const env = input.env ?? process.env;
  if (input.flag === "-") {
    const token = (await input.readStdin()).trim();
    if (!token) throw new ParamError("--app-token -: stdin was empty");
    return { token, source: "stdin" };
  }
  const picked = pick(input.flag, [APP_TOKEN_ENV], env, input.dotEnv ?? {});
  if (picked) return { token: picked.value, source: picked.source };
  if (input.interactive) {
    const token = (await input.prompt()).trim();
    if (!token) throw new ParamError("No app token entered");
    return { token, source: "prompt" };
  }
  throw new ParamError(
    `No app token. Pipe it in with --app-token - (e.g. from a secret manager), set ${APP_TOKEN_ENV} ` +
      "(shell or .env), or run in a terminal to be prompted.",
  );
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function promptHidden(): Promise<string> {
  const { password } = await import("@inquirer/prompts");
  return password(
    { message: "App token (sent to your auth webhook)" },
    { input: process.stdin, output: process.stderr },
  );
}

interface LoginOpts {
  url?: string;
  provider: string;
  authUrl?: string;
  appToken?: string;
  format?: string;
  timeout?: string;
}

export function registerLoginCommand(server: Command, deps: ServerDeps = {}): void {
  server
    .command("login")
    .description("Exchange your app's auth token for a Ditto Server HTTP token (JWT)")
    .requiredOption("--provider <name>", "the app's Auth Webhook provider name")
    .option(
      "--url <url>",
      "Ditto Server URL; the app ID comes from it (env: DITTOSH_SERVER_URL, or .env)",
    )
    .option(
      "--auth-url <url>",
      "where /_ditto/auth/http_login lives (default: the server URL's origin)",
    )
    .option(
      "--app-token <token>",
      `the app's auth token, or "-" to read it from stdin (env: ${APP_TOKEN_ENV}, or .env; else a hidden prompt)`,
    )
    .option(
      "--format <format>",
      "text (default: the token alone) or json ({httpToken, tokenExpiry})",
    )
    .option("--timeout <seconds>", "request timeout (default 30)")
    .addHelpText(
      "after",
      `
Sends your app's auth token to the provider's auth webhook through Ditto
Server, and prints the HTTP token it issues. Use that token instead of an API
key, for access scoped to the identity your webhook returns:

  export DITTOSH_SERVER_TOKEN=$(dittosh server login --provider my-webhook --app-token -  < token.txt)
  dittosh server execute "SELECT * FROM cars LIMIT 5"

Request (docs.ditto.live/cloud/http-api/auth-and-params, "JWT Token"):
  POST <auth-url>/_ditto/auth/http_login   (form-encoded: appId, token, provider)
  → {"httpToken": "…", "tokenExpiry": "2026-…Z"}

  - Only Auth Webhook providers can log in. Anonymous providers (such as the
    playground's __playgroundProvider) are rejected by the server.
  - The token expires when your webhook says; then requests fail with 401 and
    you run "server login" again. Nothing is saved to disk.
  - An API key and a token cannot both be set: unset DITTOSH_SERVER_API_KEY
    (or run from a directory whose .env has none) when using the token.
  - Prefer --app-token - (stdin), ${APP_TOKEN_ENV}, or the prompt over
    --app-token <value>: argv is visible in ps and your shell history.

Exit codes: 0 ok · 1 server error · 2 usage (no token, bad flag)
            3 no URL, token rejected (401), or connection failure.
`,
    )
    .action(
      withServerErrors(async (opts: LoginOpts) => {
        let format: "text" | "json";
        let timeoutMs: number;
        try {
          if (opts.format !== undefined && opts.format !== "text" && opts.format !== "json") {
            throw new ParamError(`--format must be text or json — got "${opts.format}"`);
          }
          format = (opts.format as "text" | "json" | undefined) ?? "text";
          timeoutMs = parsePositiveInt(opts.timeout, "--timeout", 30) * 1000;
          if (!opts.provider.trim()) throw new ParamError("--provider must not be empty");
        } catch (err) {
          if (err instanceof ParamError) {
            console.error(chalk.red(err.message));
            process.exitCode = err.exitCode;
            return;
          }
          throw err;
        }

        let baseUrl: string;
        let authUrl: string;
        let appId: string;
        const dotEnv = readDotEnv();
        try {
          baseUrl = resolveServerUrl(opts.url, process.env, process.cwd(), dotEnv).baseUrl;
          appId = appIdFromUrl(baseUrl);
          authUrl = opts.authUrl ? normalizeBaseUrl(opts.authUrl) : defaultAuthUrl(baseUrl);
        } catch (err) {
          if (err instanceof ServerConfigError) {
            console.error(chalk.red(err.message));
            process.exitCode = err.exitCode;
            return;
          }
          throw err;
        }

        let appToken: string;
        try {
          const resolved = await resolveAppToken({
            flag: opts.appToken,
            dotEnv,
            interactive: Boolean(process.stdin.isTTY && process.stderr.isTTY),
            readStdin: readStdinText,
            prompt: promptHidden,
          });
          appToken = resolved.token;
          if (resolved.source === "flag") {
            console.error(
              chalk.yellow(
                `warning: --app-token <value> is visible in ps and your shell history; prefer --app-token - or ${APP_TOKEN_ENV}`,
              ),
            );
          }
        } catch (err) {
          if (err instanceof ParamError) {
            console.error(chalk.red(err.message));
            process.exitCode = err.exitCode;
            return;
          }
          throw err;
        }

        const result = await httpLogin({
          authUrl,
          appId,
          provider: opts.provider.trim(),
          appToken,
          fetchImpl: deps.fetchImpl,
          timeoutMs,
        });

        if (format === "json") {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(result.httpToken);
        }
        const expiry = new Date(result.tokenExpiry);
        console.error(
          chalk.dim(
            `Token expires ${expiry.toISOString()} (${relativeTime(expiry)}). ` +
              "Use it as DITTOSH_SERVER_TOKEN or --token; it is not saved.",
          ),
        );
      }),
    );
}
