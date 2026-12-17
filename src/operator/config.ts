import { type ConfigSource, isLoopback, jwtExpiry, pick, readDotEnv } from "../server/config.js";

/**
 * Configuration for `dittosh operator` (the Ditto Operator management API on
 * a self-managed Kubernetes cluster). Different server and credentials from
 * `dittosh server`.
 *
 * Precedence (highest wins), per value:
 *   1. flags: --operator-url / --operator-token / --namespace / --big-peer
 *   2. shell env: DITTOSH_OPERATOR_URL / _TOKEN / _NAMESPACE / _BIG_PEER
 *   3. `.env` in the current working directory
 *   4. defaults: URL http://localhost:8080 (a port-forward), namespace "ditto"
 *
 * The token is a Kubernetes service-account token with the
 * `portal-self-managed` audience (the operator rejects any other audience
 * with 401 even though kubectl accepts it).
 */

export class OperatorConfigError extends Error {
  readonly exitCode = 3;
  constructor(message: string) {
    super(message);
    this.name = "OperatorConfigError";
  }
}

export const OPERATOR_ENV = {
  url: "DITTOSH_OPERATOR_URL",
  token: "DITTOSH_OPERATOR_TOKEN",
  namespace: "DITTOSH_OPERATOR_NAMESPACE",
  bigPeer: "DITTOSH_OPERATOR_BIG_PEER",
} as const;

export const DEFAULT_OPERATOR_URL = "http://localhost:8080";
export const DEFAULT_NAMESPACE = "ditto";

export type OperatorSource = ConfigSource | "default";

export interface OperatorConfigFlags {
  operatorUrl?: string;
  operatorToken?: string;
  namespace?: string;
  bigPeer?: string;
}

export interface OperatorConfig {
  baseUrl: string;
  token: string;
  namespace: string;
  bigPeer: string;
  sources: {
    url: OperatorSource;
    token: OperatorSource;
    namespace: OperatorSource;
    bigPeer: OperatorSource;
  };
}

export const TOKEN_HELP =
  "kubectl create token <service-account> -n <namespace> --audience=portal-self-managed --duration=24h";

/** RFC 1123 label: what Kubernetes (and the operator) require for resource names. */
export const DNS1123 = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

export function isDns1123Label(s: string): boolean {
  return s.length >= 1 && s.length <= 63 && DNS1123.test(s);
}

/** Normalize the operator URL: http(s) only, cleartext only to loopback, no userinfo/query/fragment. */
export function normalizeOperatorUrl(raw: string): string {
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ? raw : `https://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new OperatorConfigError(
      `Invalid operator URL "${raw}" — expected something like ${DEFAULT_OPERATOR_URL}`,
    );
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new OperatorConfigError(
      `Invalid operator URL "${raw}" — only http(s) URLs are supported`,
    );
  }
  if (url.protocol === "http:" && !isLoopback(url.hostname)) {
    throw new OperatorConfigError(
      `Refusing cleartext http:// for a non-local host (${url.hostname}) — the operator token would be sent unencrypted. ` +
        "Use https://, or a port-forward to localhost.",
    );
  }
  if (url.username || url.password) {
    throw new OperatorConfigError(
      "Invalid operator URL — credentials must not be embedded in the URL (use --operator-token / DITTOSH_OPERATOR_TOKEN)",
    );
  }
  if (url.search || url.hash) {
    throw new OperatorConfigError("Invalid operator URL — no query string or fragment");
  }
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/+$/, "");
}

/** Resolve every operator setting; throws OperatorConfigError (exit 3) with guidance. */
export function resolveOperatorConfig(
  flags: OperatorConfigFlags,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  dotEnv: Record<string, string> = readDotEnv(cwd),
): OperatorConfig {
  const url = pick(flags.operatorUrl, [OPERATOR_ENV.url], env, dotEnv);
  const token = pick(flags.operatorToken, [OPERATOR_ENV.token], env, dotEnv);
  const namespace = pick(flags.namespace, [OPERATOR_ENV.namespace], env, dotEnv);
  const bigPeer = pick(flags.bigPeer, [OPERATOR_ENV.bigPeer], env, dotEnv);

  const baseUrl = normalizeOperatorUrl(url?.value ?? DEFAULT_OPERATOR_URL);
  if (!token) {
    throw new OperatorConfigError(
      `No operator token. Set --operator-token or ${OPERATOR_ENV.token} (shell or .env), e.g.\n` +
        `  export ${OPERATOR_ENV.token}=$(${TOKEN_HELP})`,
    );
  }
  if (!bigPeer) {
    throw new OperatorConfigError(
      `No Big Peer name. Set --big-peer or ${OPERATOR_ENV.bigPeer} (shell or .env); ` +
        "list them with: kubectl get bigpeer -A",
    );
  }
  const ns = namespace?.value ?? DEFAULT_NAMESPACE;
  for (const [label, value] of [
    ["--namespace", ns],
    ["--big-peer", bigPeer.value],
  ] as const) {
    if (!isDns1123Label(value)) {
      throw new OperatorConfigError(
        `${label} "${value}" is not a valid Kubernetes name (lowercase letters, digits, '-'; at most 63)`,
      );
    }
  }
  return {
    baseUrl,
    token: token.value,
    namespace: ns,
    bigPeer: bigPeer.value,
    sources: {
      url: url?.source ?? "default",
      token: token.source,
      namespace: namespace?.source ?? "default",
      bigPeer: bigPeer.source,
    },
  };
}

/** A Kubernetes token is a JWT: its `exp`, for doctor (display only, never verified). */
export const operatorTokenExpiry = jwtExpiry;
