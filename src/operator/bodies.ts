import { ParamError } from "../query/params.js";
import type { OperatorApiKey, Permission, PermissionRules, Replication } from "./client.js";
import { isDns1123Label } from "./config.js";

/**
 * Request bodies for `dittosh operator`, from flags or a `--body` file, checked
 * against the operator's schemas before anything is sent (the operator's own
 * errors are terse plain text, and some failures leave half-applied state).
 * Wire forms follow what the operator accepts live, not the spec where they
 * differ (auth providers are externally tagged; see client.ts).
 */

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** A Kubernetes resource name (RFC 1123 label), checked before it goes into a URL. */
export function requireName(raw: string | undefined, what: string): string {
  const name = raw?.trim() ?? "";
  if (!isDns1123Label(name)) {
    throw new ParamError(
      `${what} "${name}" is not a valid name: lowercase letters, digits, and '-', starting and ending alphanumeric, at most 63`,
    );
  }
  return name;
}

/**
 * `--expires`: an ISO date/date-time, or a duration from now (`90d`, `12h`,
 * `1y`). Must be in the future (the operator rejects past dates with 400).
 */
export function parseExpiry(raw: string, now: Date = new Date()): string {
  const rel = /^(\d+)\s*([hdwy])$/i.exec(raw.trim());
  let when: Date;
  if (rel) {
    const n = Number(rel[1]);
    const hours = { h: 1, d: 24, w: 24 * 7, y: 24 * 365 }[
      rel[2]!.toLowerCase() as "h" | "d" | "w" | "y"
    ];
    when = new Date(now.getTime() + n * hours * 3_600_000);
  } else {
    const t = Date.parse(raw.trim());
    if (!Number.isFinite(t)) {
      throw new ParamError(
        `--expires must be an ISO date (2027-06-30) or a duration (90d, 12h, 1y), got "${raw}"`,
      );
    }
    when = new Date(t);
  }
  if (when.getTime() <= now.getTime()) {
    throw new ParamError(`--expires must be in the future, got ${when.toISOString()}`);
  }
  return `${when.toISOString().slice(0, 19)}Z`;
}

/** `collection=query` pairs (repeatable) → queriesByCollection. */
export function parseCollectionQueries(
  values: string[] | undefined,
  flag: string,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const raw of values ?? []) {
    const eq = raw.indexOf("=");
    const coll = eq > 0 ? raw.slice(0, eq).trim() : "";
    const query = eq > 0 ? raw.slice(eq + 1).trim() : "";
    if (!coll || !query)
      throw new ParamError(`${flag} expects <collection>=<DQL query>, got "${raw}"`);
    out[coll] = [...(out[coll] ?? []), query];
  }
  return out;
}

export interface PermissionFlags {
  read?: string;
  write?: string;
  readQuery?: string[];
  writeQuery?: string[];
  remoteQuery?: boolean;
  qlVersion?: string;
}

function rules(
  all: string | undefined,
  queries: string[] | undefined,
  flag: string,
  dflt: "all" | "none",
): PermissionRules {
  const mode = all ?? dflt;
  if (mode !== "all" && mode !== "none")
    throw new ParamError(`--${flag} must be all or none, got "${mode}"`);
  return {
    everything: mode === "all",
    queriesByCollection: parseCollectionQueries(queries, `--${flag}-query`),
  };
}

/** Permission from flags. Defaults: read all, write none (least privilege for writes). */
export function buildPermission(f: PermissionFlags): Permission {
  const perm: Permission = {
    read: rules(f.read, f.readQuery, "read", "all"),
    write: rules(f.write, f.writeQuery, "write", "none"),
    remoteQuery: Boolean(f.remoteQuery),
  };
  if (f.qlVersion !== undefined) {
    if (f.qlVersion !== "0" && f.qlVersion !== "1") {
      throw new ParamError(
        `--ql-version must be 0 (legacy queries) or 1 (DQL), got "${f.qlVersion}"`,
      );
    }
    perm.qlVersion = Number(f.qlVersion) as 0 | 1;
  }
  return perm;
}

function checkRules(v: unknown, where: string): void {
  if (!isObj(v) || typeof v.everything !== "boolean" || !isObj(v.queriesByCollection)) {
    throw new ParamError(
      `${where} must be {everything: boolean, queriesByCollection: {collection: [queries]}}`,
    );
  }
  for (const [coll, qs] of Object.entries(v.queriesByCollection)) {
    if (!Array.isArray(qs) || !qs.every((q) => typeof q === "string")) {
      throw new ParamError(
        `${where}.queriesByCollection.${coll} must be an array of query strings`,
      );
    }
  }
}

export function validatePermission(v: unknown, where: string): Permission {
  if (!isObj(v)) throw new ParamError(`${where} must be an object with read and write`);
  checkRules(v.read, `${where}.read`);
  checkRules(v.write, `${where}.write`);
  if (v.remoteQuery !== undefined && typeof v.remoteQuery !== "boolean") {
    throw new ParamError(`${where}.remoteQuery must be a boolean`);
  }
  if (v.qlVersion !== undefined && v.qlVersion !== 0 && v.qlVersion !== 1) {
    throw new ParamError(`${where}.qlVersion must be 0 or 1`);
  }
  return v as unknown as Permission;
}

/** A full ApiKey body from --body. */
export function validateApiKey(v: unknown, now: Date = new Date()): OperatorApiKey {
  if (!isObj(v)) throw new ParamError("--body must be a JSON object (an ApiKey)");
  requireName(typeof v.name === "string" ? v.name : "", "--body name");
  if (typeof v.expiresAt !== "string")
    throw new ParamError("--body expiresAt must be a date-time string");
  parseExpiry(v.expiresAt, now);
  validatePermission(v.permissions, "--body permissions");
  if (v.description !== undefined && v.description !== null && typeof v.description !== "string") {
    throw new ParamError("--body description must be a string");
  }
  return v as unknown as OperatorApiKey;
}

/** One auth provider config: `{tokenWebhook: {url, version?}}` or `{anonymous: {...}}`. */
export function validateProviderConfig(v: unknown, where: string): Record<string, unknown> {
  if (!isObj(v) || Object.keys(v).length !== 1) {
    throw new ParamError(`${where} must be {"tokenWebhook": {...}} or {"anonymous": {...}}`);
  }
  if (isObj(v.tokenWebhook)) {
    const url = v.tokenWebhook.url;
    if (typeof url !== "string" || !/^https?:\/\/\S+$/.test(url)) {
      throw new ParamError(`${where}.tokenWebhook.url must be an http(s) URL`);
    }
    if (v.tokenWebhook.version !== undefined && typeof v.tokenWebhook.version !== "string") {
      throw new ParamError(`${where}.tokenWebhook.version must be a string`);
    }
    return v;
  }
  if (isObj(v.anonymous)) {
    const a = v.anonymous;
    if (typeof a.sharedToken !== "string" || !a.sharedToken) {
      throw new ParamError(`${where}.anonymous.sharedToken must be a non-empty string`);
    }
    if (!Number.isInteger(a.sessionLength) || (a.sessionLength as number) < 1) {
      throw new ParamError(`${where}.anonymous.sessionLength must be an integer ≥ 1 (seconds)`);
    }
    validatePermission(a.permission, `${where}.anonymous.permission`);
    return v;
  }
  throw new ParamError(`${where} must be {"tokenWebhook": {...}} or {"anonymous": {...}}`);
}

/** `{name: providerConfig}` for apps update/replace. */
export function validateAuthProviders(
  v: unknown,
  where = "--auth-providers",
): Record<string, unknown> {
  if (!isObj(v)) throw new ParamError(`${where} must be a JSON object {providerName: config}`);
  for (const [name, cfg] of Object.entries(v)) {
    if (!name.trim()) throw new ParamError(`${where} has an empty provider name`);
    validateProviderConfig(cfg, `${where}.${name}`);
  }
  return v;
}

export interface ProviderFlags {
  webhookUrl?: string;
  webhookVersion?: string;
  anonymous?: boolean;
  sharedToken?: string;
  sessionLength?: string;
  permission?: unknown;
}

/** Provider config from flags: --webhook-url, or --anonymous with --shared-token. */
export function buildProviderConfig(f: ProviderFlags): Record<string, unknown> {
  if (Boolean(f.webhookUrl) === Boolean(f.anonymous)) {
    throw new ParamError("pass either --webhook-url <url> or --anonymous (with --shared-token)");
  }
  if (f.webhookUrl) {
    return validateProviderConfig(
      {
        tokenWebhook: {
          url: f.webhookUrl,
          ...(f.webhookVersion ? { version: f.webhookVersion } : {}),
        },
      },
      "provider",
    );
  }
  if (!f.sharedToken) throw new ParamError("--anonymous needs --shared-token <token>");
  const sessionLength = f.sessionLength === undefined ? 86_400 : Number(f.sessionLength);
  if (!Number.isInteger(sessionLength) || sessionLength < 1) {
    throw new ParamError(
      `--session-length must be an integer ≥ 1 (seconds), got "${f.sessionLength}"`,
    );
  }
  return validateProviderConfig(
    {
      anonymous: {
        sharedToken: f.sharedToken,
        sessionLength,
        permission: f.permission ?? buildPermission({}),
      },
    },
    "provider",
  );
}

/** A replication body: connections (URIs) and queriesByCollection. */
export function validateReplication(v: unknown, opts: { requireName: boolean }): Replication {
  if (!isObj(v)) throw new ParamError("--body must be a JSON object (a replication)");
  if (opts.requireName) requireName(typeof v.name === "string" ? v.name : "", "--body name");
  if (v.connections !== undefined && v.connections !== null) {
    if (
      !Array.isArray(v.connections) ||
      !v.connections.every((c) => typeof c === "string" && c.trim())
    ) {
      throw new ParamError("connections must be an array of addresses (host:port)");
    }
    if (new Set(v.connections).size !== v.connections.length) {
      throw new ParamError("connections must not repeat an address");
    }
  }
  if (v.queriesByCollection !== undefined && v.queriesByCollection !== null) {
    checkRules(
      { everything: false, queriesByCollection: v.queriesByCollection },
      "queriesByCollection",
    );
  }
  return v as unknown as Replication;
}

/** A data bridge body: exactly one of kafka / mongoConnector. */
export function validateDataBridge(v: unknown): Record<string, unknown> {
  if (!isObj(v)) throw new ParamError("--body must be a JSON object (a data bridge)");
  requireName(typeof v.name === "string" ? v.name : "", "--body name");
  const b = v.bridge;
  if (!isObj(b) || Object.keys(b).length !== 1 || !(isObj(b.kafka) || isObj(b.mongoConnector))) {
    throw new ParamError('--body bridge must be {"kafka": {...}} or {"mongoConnector": {...}}');
  }
  if (isObj(b.kafka)) {
    const k = b.kafka;
    if (k.source !== undefined) {
      if (
        !Array.isArray(k.source) ||
        !k.source.every(
          (s) => isObj(s) && typeof s.collection === "string" && typeof s.query === "string",
        )
      ) {
        throw new ParamError("bridge.kafka.source must be an array of {collection, query}");
      }
    }
    if (
      k.streamType !== undefined &&
      !["heartbeat", "typed", "untyped"].includes(k.streamType as string)
    ) {
      throw new ParamError("bridge.kafka.streamType must be heartbeat, typed, or untyped");
    }
    if (
      k.topicPartitions !== undefined &&
      (!Number.isInteger(k.topicPartitions) ||
        (k.topicPartitions as number) < 1 ||
        (k.topicPartitions as number) > 1000)
    ) {
      throw new ParamError("bridge.kafka.topicPartitions must be an integer from 1 to 1000");
    }
  } else {
    const m = b.mongoConnector as Record<string, unknown>;
    if (!isObj(m.connectionSecret) || typeof m.database !== "string" || !isObj(m.collections)) {
      throw new ParamError(
        "bridge.mongoConnector needs connectionSecret, database, and collections",
      );
    }
  }
  return v;
}

export interface KafkaBridgeFlags {
  source?: string[];
  streamType?: string;
  partitions?: string;
  displayName?: string;
  description?: string;
}

/** A Kafka data bridge from flags (Mongo connectors take --body). */
export function buildKafkaBridge(name: string, f: KafkaBridgeFlags): Record<string, unknown> {
  const sources = Object.entries(parseCollectionQueries(f.source, "--source")).flatMap(
    ([collection, qs]) => qs.map((query) => ({ collection, query })),
  );
  const kafka: Record<string, unknown> = {
    ...(sources.length ? { source: sources } : {}),
    ...(f.streamType ? { streamType: f.streamType } : {}),
    ...(f.partitions !== undefined ? { topicPartitions: Number(f.partitions) } : {}),
  };
  return validateDataBridge({
    name,
    ...(f.displayName ? { displayName: f.displayName } : {}),
    ...(f.description ? { description: f.description } : {}),
    bridge: { kafka },
  });
}
