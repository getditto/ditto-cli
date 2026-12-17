import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";

/**
 * Configuration for `dittosh server` (Ditto Server / portal HTTP API).
 *
 * Precedence (highest wins):
 *   1. CLI flags (--url / --api-key / --token)
 *   2. Shell environment (DITTOSH_SERVER_URL / DITTOSH_SERVER_API_KEY / DITTOSH_SERVER_TOKEN)
 *   3. `.env` in the current working directory (never overrides real env)
 *
 * The bearer is either an API key or a token from `dittosh server login`
 * (a JWT). Both set, in any layers, is a usage error: the CLI never guesses
 * which identity a request should run as.
 *
 * Aliases (for users coming from the Ditto docs): DITTO_CLOUD_URL, DITTO_API_KEY.
 */

export class ServerConfigError extends Error {
  readonly exitCode = 3;
  constructor(message: string) {
    super(message);
    this.name = "ServerConfigError";
  }
}

/** Both an API key and a token are configured — usage error: pick one. */
export class CredentialConflictError extends Error {
  readonly exitCode = 2;
  constructor(message: string) {
    super(message);
    this.name = "CredentialConflictError";
  }
}

/** A bad flag VALUE (e.g. --api-version v9) — usage error, not a config absence. */
export class ApiVersionError extends Error {
  readonly exitCode = 2;
  constructor(message: string) {
    super(message);
    this.name = "ApiVersionError";
  }
}

/** Loopback hosts where cleartext http is fine (local dev servers, e2e mocks). */
export function isLoopback(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === "localhost" ||
    h === "[::1]" ||
    h === "::1" ||
    h === "0:0:0:0:0:0:0:1" ||
    h.startsWith("127.") ||
    h.endsWith(".localhost")
  );
}

export type ApiVersion = "v4" | "v5";

export type ConfigSource = "flag" | "env" | "dotenv";

/** Which kind of bearer a request runs with. */
export type CredentialKind = "api-key" | "token";

export interface ServerConfig {
  /** Base URL with scheme, no trailing slash — e.g. https://abc.cloud.dittolive.app/<app-id> */
  baseUrl: string;
  /** The Bearer credential: an API key or a `server login` token. Never printed. */
  bearer: string;
  /** What `bearer` is. */
  credential: CredentialKind;
  /** API version for /store/execute (v5 default; v4 = legacy strict mode). */
  apiVersion: ApiVersion;
  /** Which layer each value came from (reported by `server doctor`; never the values). */
  sources: { url: ConfigSource; credential: ConfigSource };
}

export interface ServerConfigFlags {
  url?: string;
  apiKey?: string;
  token?: string;
  apiVersion?: string;
}

export const SOURCE_LABELS: Record<ConfigSource, string> = {
  flag: "flag",
  env: "shell env",
  dotenv: "cwd .env",
};

/** Env names per credential kind (primary first, then the Ditto docs' aliases). */
const URL_ENV = ["DITTOSH_SERVER_URL", "DITTO_CLOUD_URL"];
const API_KEY_ENV = ["DITTOSH_SERVER_API_KEY", "DITTO_API_KEY"];
const TOKEN_ENV = ["DITTOSH_SERVER_TOKEN"];
/** The app's own auth token for `server login` (sent to the auth webhook). */
export const APP_TOKEN_ENV = "DITTOSH_SERVER_APP_TOKEN";

/** Parse a cwd `.env` file without touching process.env. Missing/unreadable → {}. */
export function readDotEnv(cwd: string = process.cwd()): Record<string, string> {
  try {
    const file = path.join(cwd, ".env");
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return {};
    // Strip a UTF-8 BOM — parseEnv would otherwise glue it onto the FIRST key
    // ("\uFEFFDITTOSH_SERVER_URL"), silently losing that variable.
    const parsed = parseEnv(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    return Object.fromEntries(
      Object.entries(parsed).filter((e): e is [string, string] => e[1] !== undefined),
    );
  } catch {
    return {};
  }
}

/** First non-empty value from a list of candidate keys across flag/env/dotenv layers. */
export function pick(
  flag: string | undefined,
  names: string[],
  env: NodeJS.ProcessEnv,
  dotEnv: Record<string, string>,
): { value: string; source: ConfigSource } | undefined {
  if (flag?.trim()) return { value: flag.trim(), source: "flag" };
  for (const name of names) {
    const v = env[name]?.trim();
    if (v) return { value: v, source: "env" };
  }
  for (const name of names) {
    const v = dotEnv[name]?.trim();
    if (v) return { value: v, source: "dotenv" };
  }
  return undefined;
}

/** Normalize the cloud URL endpoint: add https:// when scheme-less, drop trailing slashes, validate. */
export function normalizeBaseUrl(raw: string): string {
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ? raw : `https://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new ServerConfigError(
      `Invalid server URL "${raw}" — expected something like xxxx.cloud.dittolive.app/<app-id>`,
    );
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ServerConfigError(`Invalid server URL "${raw}" — only http(s) URLs are supported`);
  }
  // Cleartext http is only legitimate for loopback (local dev/test servers):
  // the real cloud 308-redirects http→https, and the FIRST request would carry
  // the API key unencrypted (the redirect then strips it → a misleading 401).
  if (url.protocol === "http:" && !isLoopback(url.hostname)) {
    throw new ServerConfigError(
      `Refusing cleartext http:// for a non-local host (${url.hostname}) — the API key would be sent unencrypted. ` +
        "Use https:// (loopback addresses are exempt for local testing).",
    );
  }
  // Reject anything that would corrupt request paths or leak secrets into
  // printed URLs: userinfo, query strings, fragments.
  if (url.username || url.password) {
    throw new ServerConfigError(
      "Invalid server URL — credentials must not be embedded in the URL (use --api-key / DITTOSH_SERVER_API_KEY)",
    );
  }
  if (url.search || url.hash) {
    throw new ServerConfigError(
      "Invalid server URL — expected just the Cloud URL Endpoint (host + app id), no query string or fragment",
    );
  }
  // A bare trailing "?" or "#" parses as empty search/hash but survives in the
  // serialized URL and would misroute every request — strip unconditionally.
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/+$/, "");
}

export function resolveApiVersion(raw: string | undefined): ApiVersion {
  if (raw === undefined) return "v5";
  if (raw === "v4" || raw === "v5") return raw;
  throw new ApiVersionError(`--api-version must be v4 or v5 — got "${raw}"`);
}

/** Hint when a .env exists but the missing value wasn't in it (unreadable, or wrong variable names). */
function dotEnvHint(cwd: string, missing: string): string {
  return fs.existsSync(path.join(cwd, ".env"))
    ? `\n(Note: a .env exists in the current directory but provided no usable ${missing} — unreadable, or wrong variable name.)`
    : "";
}

/**
 * Resolve only the server URL (what `server login` needs: the app ID and the
 * default auth URL come from it). ServerConfigError (exit 3) when missing.
 */
export function resolveServerUrl(
  flagUrl: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  dotEnv: Record<string, string> = readDotEnv(cwd),
): { baseUrl: string; source: ConfigSource } {
  const rawUrl = pick(flagUrl, URL_ENV, env, dotEnv);
  if (!rawUrl) {
    throw new ServerConfigError(
      "No Ditto Server URL configured. Set DITTOSH_SERVER_URL (shell or .env) or pass --url.\n" +
        'Find it in the portal: your app → "Connecting via HTTP" → Cloud URL Endpoint ' +
        `(looks like xxxx.cloud.dittolive.app/<app-id>).${dotEnvHint(cwd, "DITTOSH_SERVER_URL")}`,
    );
  }
  return { baseUrl: normalizeBaseUrl(rawUrl.value), source: rawUrl.source };
}

/** The app ID is the server URL's last path segment (`…/<app-id>`). */
export function appIdFromUrl(baseUrl: string): string {
  const segments = new URL(baseUrl).pathname.split("/").filter(Boolean);
  const appId = segments[segments.length - 1];
  if (!appId) {
    throw new ServerConfigError(
      `The server URL ${baseUrl} has no app ID — expected the Cloud URL Endpoint, xxxx.cloud.dittolive.app/<app-id>`,
    );
  }
  return decodeURIComponent(appId);
}

/**
 * Resolve the effective server config or throw ServerConfigError (exit 3)
 * with a message that names exactly what to set, or CredentialConflictError
 * (exit 2) when both an API key and a token are set.
 */
export function resolveServerConfig(
  flags: ServerConfigFlags,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): ServerConfig {
  // Usage errors (bad flag VALUES) beat config-absence errors.
  const apiVersion = resolveApiVersion(flags.apiVersion);

  const dotEnv = readDotEnv(cwd);
  const apiKey = pick(flags.apiKey, API_KEY_ENV, env, dotEnv);
  const token = pick(flags.token, TOKEN_ENV, env, dotEnv);
  if (apiKey && token) {
    throw new CredentialConflictError(
      `Both an API key (${SOURCE_LABELS[apiKey.source]}) and a token (${SOURCE_LABELS[token.source]}) are set — ` +
        "use one. Unset DITTOSH_SERVER_API_KEY / --api-key to run with the token from " +
        '"dittosh server login", or unset DITTOSH_SERVER_TOKEN / --token to use the API key.',
    );
  }

  const url = resolveServerUrl(flags.url, env, cwd, dotEnv);

  const credential = apiKey ?? token;
  if (!credential) {
    throw new ServerConfigError(
      "No Ditto Server API key configured. Set DITTOSH_SERVER_API_KEY (shell or .env) or pass --api-key.\n" +
        "Create one in the portal: your app → Auth → New API key. " +
        `Or use a token from "dittosh server login" (DITTOSH_SERVER_TOKEN).${dotEnvHint(cwd, "DITTOSH_SERVER_API_KEY")}`,
    );
  }

  return {
    baseUrl: url.baseUrl,
    bearer: credential.value,
    credential: apiKey ? "api-key" : "token",
    apiVersion,
    sources: { url: url.source, credential: credential.source },
  };
}

/**
 * The `exp` claim of a JWT, read WITHOUT verifying it (display only: doctor,
 * the expired-token hint). Undefined when the value is not a JWT with a
 * numeric `exp`.
 */
export function jwtExpiry(token: string): Date | undefined {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as unknown;
    const exp = (payload as { exp?: unknown } | null)?.exp;
    if (typeof exp !== "number" || !Number.isFinite(exp)) return undefined;
    return new Date(exp * 1000);
  } catch {
    return undefined;
  }
}

/** "in 54 min" / "3 h ago": a coarse relative time for expiry messages. */
export function relativeTime(target: Date, now: Date = new Date()): string {
  const deltaMs = target.getTime() - now.getTime();
  const abs = Math.abs(deltaMs);
  const span =
    abs < 60_000
      ? `${Math.round(abs / 1000)} s`
      : abs < 3_600_000
        ? `${Math.round(abs / 60_000)} min`
        : abs < 172_800_000
          ? `${Math.round(abs / 3_600_000)} h`
          : `${Math.round(abs / 86_400_000)} days`;
  return deltaMs >= 0 ? `in ${span}` : `${span} ago`;
}
