import { type FetchLike, HttpApiError, HttpCore } from "../http/core.js";
import { type ApiVersion, type CredentialKind, jwtExpiry, relativeTime } from "./config.js";

/**
 * Minimal client for the Ditto Server (Big Peer) HTTP RPC API — the API the
 * portal's DQL editor talks to. Endpoint inventory from the public docs
 * (docs.ditto.live/cloud/http-api) and the portal's own client
 * (cloud-services/portal/core/src/api/rpcClient.ts).
 *
 * fetch is injectable for tests; nothing here touches the network by default
 * beyond the one request per method call.
 */

export type { FetchLike } from "../http/core.js";
// The shared HTTP error classes, under the names the server group has always used.
export {
  HttpApiError as PortalApiError,
  HttpConnectionError as PortalConnectionError,
  HttpTimeoutError as PortalTimeoutError,
} from "../http/core.js";

export interface PortalClientOptions {
  baseUrl: string;
  /** The Bearer credential (an API key, or a token when `credential` is "token"). */
  apiKey: string;
  /** What `apiKey` holds (default "api-key"); a token gets the expired-token 401 hint. */
  credential?: CredentialKind;
  fetchImpl?: FetchLike;
  /** Per-request timeout (default 30s, matching the portal's token exchange bound). */
  timeoutMs?: number;
}

export interface ExecuteResponse {
  transactionId?: number;
  queryType?: string;
  items?: unknown[];
  mutatedDocumentIds?: unknown[];
  error?: { description?: string };
  warnings?: { description: string; _id?: unknown }[];
  totalWarningsCount?: number;
}

export interface RemoteExecutePeerResult {
  peer?: unknown;
  items?: unknown[];
  elapsedMilliseconds?: unknown;
  error?: { description?: string };
  warnings?: unknown[];
  totalWarningsCount?: unknown;
}

export interface RemoteExecuteResponse {
  result?: RemoteExecutePeerResult[];
  error?: { description?: string };
}

export interface RoleDoc {
  _id: { name: string; version: string };
  roles_version?: string;
  description?: string;
  collection_permissions?: unknown;
  grant_remote_query?: boolean;
}

export interface PortalUser {
  userId: string;
  roles?: string[];
  identityVersion?: string;
}

export interface Revocation {
  _id: string;
  filter?: string;
  reason?: string;
  createdAt?: string;
  transactionId?: number;
}

export interface RevocationsPage {
  revocations: Revocation[];
  hasMore?: boolean;
  cursor?: string;
}

/** Attachment endpoints exist under v4 (portal) and v5 (public docs); same wire. */
export type AttachmentApiVersion = "v4" | "v5";

export interface WebhookSecret {
  secret: string;
  notBefore: string;
  notAfter: string;
  rotated?: string;
}

// ---- Legacy (pre-DQL) store API: specs/ditto-server.openapi.json ----------

/** One document from the legacy find/findbyid endpoints. */
export interface LegacyDocument {
  id: unknown;
  fields: Record<string, unknown>;
}

export interface LegacySort {
  property: string;
  direction: "asc" | "desc";
}

/** FindRequest minus `collection`/`query` (the server rejects unknown fields). */
export interface LegacyFindOptions {
  args?: Record<string, unknown>;
  sort?: LegacySort[];
  limit?: number;
  offset?: number;
  describe?: boolean;
  serializedAs?: "latestValues" | "latestValuesAndTypes";
  formatAttachment?: boolean;
}

export interface LegacyFindResponse {
  documents: LegacyDocument[];
  txnId?: number;
}

/** A missing document answers `{txnId}` alone (no id/fields). */
export interface LegacyFindByIdResponse {
  id?: unknown;
  fields?: Record<string, unknown>;
  txnId?: number;
}

export interface LegacyCountResponse {
  count: number;
  txnId?: number;
}

/** WriteCommand (update | upsert | remove), sent as-is. */
export type LegacyWriteCommand = Record<string, unknown> & {
  method: "update" | "upsert" | "remove";
  collection: string;
};

/** WriteCommandResult: transactionId plus per-method counters. */
export type LegacyWriteResult = Record<string, unknown> & {
  method?: string;
  transactionId?: number;
};

export interface LegacyReadOptions {
  txnId?: number;
  timeoutMs?: number;
}

export class PortalClient {
  private readonly http: HttpCore;

  constructor(opts: PortalClientOptions) {
    this.http = new HttpCore({
      baseUrl: opts.baseUrl,
      bearer: opts.apiKey,
      service: "Ditto Server",
      fetchImpl: opts.fetchImpl,
      timeoutMs: opts.timeoutMs,
      errorHint: (status, code, method, path, body) =>
        PortalClient.errorHint(status, code, method, path, body) ??
        (opts.credential === "token" ? PortalClient.tokenHint(status, opts.apiKey) : undefined),
    });
  }

  /**
   * A 401 while authenticating with a `server login` token: the usual cause is
   * that it expired (they are short-lived; the auth webhook sets the expiry).
   */
  static tokenHint(status: number, token: string, now: Date = new Date()): string | undefined {
    if (status !== 401) return undefined;
    const exp = jwtExpiry(token);
    const when =
      exp && exp.getTime() <= now.getTime()
        ? `the token expired ${relativeTime(exp, now)} (${exp.toISOString()})`
        : "the token was rejected (expired, revoked, or for another app)";
    return `${when}; run "dittosh server login" again`;
  }

  /**
   * What to do about an RBAC (roles/users) error, per the portal's PORT-1016
   * contract. A 404 with an empty body means role/user management is not
   * enabled on this deployment (versioned RBAC off, or the app not opted in);
   * a JSON 404 is an ordinary "no such role/user". Listings have nothing to be
   * missing, so any 404 on them means the same thing.
   */
  static errorHint(
    status: number,
    code: string | undefined,
    method: string,
    path: string,
    body: string,
  ): string | undefined {
    if (code === "ROLE_ASSIGNED") {
      return "users still hold this role; remove it from them first (server users set-roles)";
    }
    if (code === "ADMIN_REQUIRED") {
      return "this API key is not allowed to manage roles and users for the app";
    }
    if (code === "ADMIN_GATE_UNAVAILABLE") {
      return "the deployment cannot verify an administrator for role/user management (server configuration, not your key)";
    }
    // The legacy query language has no :name placeholders (verified live on
    // SaaS and Big Peer 1.59): the parser fails at the colon.
    if (
      status === 400 &&
      /^\/api\/v[34]\/store\/(find|findbyid|count|write)$/.test(path) &&
      /Error while parsing: `[^`]*:\w/.test(body)
    ) {
      return "legacy queries reference arguments as $args.name, not :name";
    }
    // Older Big Peers (e.g. 1.59 self-managed) have no route at all: empty 404.
    if (status === 404 && !body.trim()) {
      if (path.startsWith("/api/v4/auth/revocations")) {
        return "revocations are not available on this deployment (older Big Peers and the vNext API server do not serve them)";
      }
      if (path.startsWith("/api/v4/auth/webhook/secret")) {
        return "webhook secrets are not available on this deployment (the Big Peer predates them)";
      }
    }
    // Verified live on SaaS: a condition on any field other than _id fails
    // the role's permission compile with a bare "permissions_invalid".
    if (
      status === 400 &&
      method === "POST" &&
      path === "/api/v4/auth/roles" &&
      body.includes("permissions_invalid")
    ) {
      return "permission conditions may only reference the document ID, such as \"_id = 'car-1'\" or \"_id.owner = 'fleet-1'\"";
    }
    const m = /^\/api\/v4\/auth\/(roles|users)(\/|$)/.exec(path);
    if (status === 404 && m) {
      // SaaS (December 2026) lists and creates roles but has no DELETE route
      // for roles or users yet: an empty 404 there doesn't mean RBAC is off.
      if (method === "DELETE" && !body.trim()) {
        return m[1] === "roles"
          ? "this deployment does not serve role deletes (listing and creating may still work); to retire the role, replace it: server roles create <name> --permissions none"
          : "this deployment does not serve user deletes (listing may still work); to strip a user's access, clear their roles: server users set-roles <user-id>";
      }
      const listing = method === "GET" && m[2] === "";
      if (listing || !body.trim()) {
        return "role/user management is not enabled for this app on this deployment";
      }
    }
    return undefined;
  }

  private request(
    method: string,
    path: string,
    opts: {
      body?: unknown;
      form?: FormData;
      query?: Record<string, string | number | undefined>;
      txnId?: number;
      timeoutMs?: number;
    } = {},
  ): Promise<{ status: number; data: unknown; text: string }> {
    const { txnId, ...rest } = opts;
    return this.http.request(method, path, {
      ...rest,
      ...(txnId !== undefined ? { headers: { "X-DITTO-TXN-ID": String(txnId) } } : {}),
    });
  }

  // ---- DQL ---------------------------------------------------------------

  /** POST /api/{v4,v5}/store/execute — the primary DQL endpoint. Fails closed on a non-DQL 2xx body. */
  async execute(
    statement: string,
    args?: Record<string, unknown>,
    opts: { version?: ApiVersion; txnId?: number; timeoutMs?: number } = {},
  ): Promise<ExecuteResponse> {
    const { status, data } = await this.request(
      "POST",
      `/api/${opts.version ?? "v5"}/store/execute`,
      {
        body: { statement, ...(args ? { args } : {}) },
        txnId: opts.txnId,
        timeoutMs: opts.timeoutMs,
      },
    );
    // A DQL response always carries at least one of these (portal: isDQLHTTPResponse).
    const obj = this.http.assertResponseShape(status, data, "a DQL execute response", (o) =>
      ["queryType", "items", "mutatedDocumentIds", "error", "warnings"].some((k) => k in o),
    );
    if (obj.items !== undefined && !Array.isArray(obj.items)) {
      throw new HttpApiError(status, "Invalid response from Ditto Server (items is not an array)");
    }
    return obj as ExecuteResponse;
  }

  /** POST /api/v5/sync/remote_execute — run a DQL statement on connected peers (needs SYNC CONTEXT). */
  async remoteExecute(
    statement: string,
    args?: Record<string, unknown>,
    opts: { timeoutMs?: number } = {},
  ): Promise<RemoteExecuteResponse> {
    const { status, data } = await this.request("POST", "/api/v5/sync/remote_execute", {
      body: { statement, ...(args ? { args } : {}) },
      timeoutMs: opts.timeoutMs,
    });
    const obj = this.http.assertResponseShape(
      status,
      data,
      "a remote_execute response (result array or error)",
      (o) => Array.isArray(o.result) || o.error !== undefined,
    );
    return obj as RemoteExecuteResponse;
  }

  // ---- Legacy store API (v4 find/findbyid/write, v3 count, as the portal sends) ----

  /** POST /api/v4/store/find. Fails closed unless `documents` is an array of {id, fields}. */
  async legacyFind(
    collection: string,
    query: string,
    opts: LegacyFindOptions = {},
    read: LegacyReadOptions = {},
  ): Promise<LegacyFindResponse> {
    const { status, data } = await this.request("POST", "/api/v4/store/find", {
      body: { collection, query, ...opts },
      txnId: read.txnId,
      timeoutMs: read.timeoutMs,
    });
    const obj = this.http.assertResponseShape(
      status,
      data,
      "a find response ({documents: [{id, fields}]})",
      (o) => Array.isArray(o.documents) && o.documents.every(isLegacyDocument),
    );
    return obj as unknown as LegacyFindResponse;
  }

  /** POST /api/v4/store/findbyid. `{txnId}` alone means no such document. */
  async legacyFindById(
    collection: string,
    id: unknown,
    opts: Pick<LegacyFindOptions, "serializedAs" | "formatAttachment"> = {},
    read: LegacyReadOptions = {},
  ): Promise<LegacyFindByIdResponse> {
    const { status, data } = await this.request("POST", "/api/v4/store/findbyid", {
      body: { collection, id, ...opts },
      txnId: read.txnId,
      timeoutMs: read.timeoutMs,
    });
    // Portal's isLegacyFindByIdResponse: txnId always; fields only with an id.
    const obj = this.http.assertResponseShape(
      status,
      data,
      "a findbyid response ({txnId} or {id, fields, txnId})",
      (o) => "txnId" in o && (!("fields" in o) || isLegacyDocument(o)),
    );
    return obj as LegacyFindByIdResponse;
  }

  /** POST /api/v3/store/count (v3, as the portal sends it). */
  async legacyCount(
    collection: string,
    query: string,
    args?: Record<string, unknown>,
    read: LegacyReadOptions = {},
  ): Promise<LegacyCountResponse> {
    const { status, data } = await this.request("POST", "/api/v3/store/count", {
      body: { collection, query, ...(args ? { args } : {}) },
      txnId: read.txnId,
      timeoutMs: read.timeoutMs,
    });
    const obj = this.http.assertResponseShape(
      status,
      data,
      "a count response ({count, txnId})",
      (o) => typeof o.count === "number" && Number.isFinite(o.count),
    );
    return obj as unknown as LegacyCountResponse;
  }

  /**
   * POST /api/v4/store/write. The server runs the commands in order, each in
   * its own transaction, and stops at the first failure: earlier commands stay
   * committed (verified live), so a batch is NOT atomic.
   */
  async legacyWrite(
    commands: LegacyWriteCommand[],
    opts: { timeoutMs?: number } = {},
  ): Promise<LegacyWriteResult[]> {
    const { status, data } = await this.request("POST", "/api/v4/store/write", {
      body: { commands },
      timeoutMs: opts.timeoutMs,
    });
    const obj = this.http.assertResponseShape(
      status,
      data,
      "a write response ({results: [...]})",
      (o) =>
        Array.isArray(o.results) &&
        o.results.every((r) => typeof r === "object" && r !== null && !Array.isArray(r)),
    );
    return obj.results as LegacyWriteResult[];
  }

  // ---- Attachments (v5 per the docs; v4 as the portal sends) ---------------

  /** POST /api/{v5,v4}/attachments/upload — multipart; returns {id, len}. */
  async uploadAttachment(
    form: FormData,
    version: AttachmentApiVersion = "v5",
  ): Promise<{ id?: string; len?: number }> {
    const { status, data } = await this.request("POST", `/api/${version}/attachments/upload`, {
      form,
    });
    HttpCore.assertNoErrorBody(status, data);
    const obj = this.http.assertResponseShape(
      status,
      data,
      "an attachment upload response ({id, len})",
      (o) => typeof o.id === "string",
    );
    return obj as { id?: string; len?: number };
  }

  /** GET /api/{v5,v4}/attachments/{id} — raw bytes (arrayBuffer path; never text-decode binary). */
  async getAttachment(id: string, version: AttachmentApiVersion = "v5"): Promise<Buffer> {
    return this.http.requestBytes("GET", `/api/${version}/attachments/${encodeURIComponent(id)}`);
  }

  // ---- Revocations (v4, docs.ditto.live/cloud/revocations) -----------------

  /** POST /api/v4/auth/revocations — permanent; there is no delete endpoint. */
  async createRevocation(filter: string, reason: string): Promise<Revocation> {
    const { status, data } = await this.request("POST", "/api/v4/auth/revocations", {
      body: { filter, reason },
    });
    HttpCore.assertNoErrorBody(status, data);
    const obj = this.http.assertResponseShape(
      status,
      data,
      "a revocation ({_id, transactionId, …})",
      (o) => typeof o._id === "string",
    );
    return obj as unknown as Revocation;
  }

  /** GET /api/v4/auth/revocations?filter_contains&cursor&limit — cursor-paged. */
  async listRevocations(
    opts: { filterContains?: string; cursor?: string; limit?: number } = {},
  ): Promise<RevocationsPage> {
    const { status, data } = await this.request("GET", "/api/v4/auth/revocations", {
      query: { filter_contains: opts.filterContains, cursor: opts.cursor, limit: opts.limit },
    });
    HttpCore.assertNoErrorBody(status, data);
    const obj = this.http.assertResponseShape(
      status,
      data,
      "a revocations response ({revocations: [...], hasMore})",
      (o) => Array.isArray(o.revocations),
    );
    return obj as unknown as RevocationsPage;
  }

  // ---- RBAC: roles & users (v4, as used by the portal) ---------------------

  /** GET /api/v4/auth/roles — both known wire shapes share the `roles` key; `cursor` continues a paged listing. */
  async listRoles(opts: { cursor?: string } = {}): Promise<unknown> {
    const { status, data } = await this.request("GET", "/api/v4/auth/roles", {
      query: { cursor: opts.cursor },
    });
    HttpCore.assertNoErrorBody(status, data);
    // Portal parity: the reference throws on a roles-less envelope.
    this.http.assertResponseShape(status, data, "a roles response ({roles: …})", (o) =>
      Object.hasOwn(o, "roles"),
    );
    return data;
  }

  /** POST /api/v4/auth/roles — create OR REPLACE a role (server assigns the version). */
  async createRole(input: {
    name: string;
    description?: string;
    collectionPermissions?: unknown;
    grantRemoteQuery?: boolean;
  }): Promise<unknown> {
    const { status, data } = await this.request("POST", "/api/v4/auth/roles", {
      body: {
        name: input.name,
        doc: {
          roles_version: "v1-preview",
          description: input.description ?? "",
          // The portal always sends both (and POST replaces the role) — explicit
          // defaults make a bare `roles create` predictably "no permissions".
          collection_permissions: input.collectionPermissions ?? "none",
          grant_remote_query: input.grantRemoteQuery ?? false,
        },
      },
    });
    HttpCore.assertNoErrorBody(status, data);
    return data;
  }

  async deleteRole(name: string): Promise<void> {
    const { status, data } = await this.request(
      "DELETE",
      `/api/v4/auth/roles/${encodeURIComponent(name)}`,
    );
    HttpCore.assertNoErrorBody(status, data);
  }

  /** GET /api/v4/auth/users?userId&cursor&limit */
  async listUsers(
    opts: { userId?: string; cursor?: string; limit?: number } = {},
  ): Promise<{ users?: PortalUser[]; hasMore?: boolean; cursor?: string }> {
    const { status, data } = await this.request("GET", "/api/v4/auth/users", {
      query: { userId: opts.userId, cursor: opts.cursor, limit: opts.limit },
    });
    HttpCore.assertNoErrorBody(status, data);
    // Portal parity: normalizeUsersResponse throws on a malformed envelope.
    const obj = this.http.assertResponseShape(
      status,
      data,
      "a users response ({users: [...], hasMore: bool})",
      (o) => Array.isArray(o.users) && typeof o.hasMore === "boolean",
    );
    return obj as { users?: PortalUser[]; hasMore?: boolean; cursor?: string };
  }

  /** PATCH /api/v4/auth/users/{id} — replace the user's whole role set. */
  async setUserRoles(
    userId: string,
    roles: string[],
  ): Promise<{ identityVersion?: string; transactionId?: number }> {
    const { status, data } = await this.request(
      "PATCH",
      `/api/v4/auth/users/${encodeURIComponent(userId)}`,
      { body: { roles } },
    );
    HttpCore.assertNoErrorBody(status, data);
    return (data ?? {}) as { identityVersion?: string; transactionId?: number };
  }

  async deleteUser(userId: string): Promise<void> {
    const { status, data } = await this.request(
      "DELETE",
      `/api/v4/auth/users/${encodeURIComponent(userId)}`,
    );
    HttpCore.assertNoErrorBody(status, data);
  }

  // ---- Auth webhook secrets (v4, as used by the portal) ---------------------

  /** GET /api/v4/auth/webhook/secret?provider= — returns [] when none exist (incl. 404 deployments, matching the portal). */
  async listWebhookSecrets(provider: string): Promise<WebhookSecret[]> {
    let status: number;
    let data: unknown;
    try {
      ({ status, data } = await this.request("GET", "/api/v4/auth/webhook/secret", {
        query: { provider },
      }));
    } catch (err) {
      // The portal maps 404 → "no secrets" (rpcClient getWebhookSecrets).
      if (err instanceof HttpApiError && err.status === 404) return [];
      throw err;
    }
    HttpCore.assertNoErrorBody(status, data);
    // The backend's shape varies: {} when empty, {secret: [...]}, a bare array,
    // or a single secret object (portal client normalizes the same way).
    if (!data || typeof data !== "object") return [];
    if (Array.isArray(data)) return data as WebhookSecret[];
    const obj = data as Record<string, unknown>;
    if (Object.keys(obj).length === 0) return [];
    if (Array.isArray(obj.secret)) return obj.secret as WebhookSecret[];
    if (typeof obj.secret === "string") return [obj as unknown as WebhookSecret];
    return [];
  }

  /** POST /api/v4/auth/webhook/secret — generate a secret valid [notBefore (default now), notAfter]. */
  async createWebhookSecret(
    provider: string,
    notAfter: string,
    notBefore: string = new Date().toISOString(),
  ): Promise<WebhookSecret> {
    const { status, data } = await this.request("POST", "/api/v4/auth/webhook/secret", {
      body: { provider, notBefore, notAfter },
    });
    HttpCore.assertNoErrorBody(status, data);
    return (data ?? {}) as WebhookSecret;
  }

  /**
   * PATCH /api/v4/auth/webhook/secret — mark `rotate` rotated, issue a new secret.
   * The docs say POST …/secret/rotate; live (2026-12-16) that route is a 404 and
   * PATCH is what the server and the portal use.
   */
  async rotateWebhookSecret(
    provider: string,
    rotate: { secret: string; notBefore: string; notAfter: string },
    notAfter: string,
    notBefore: string = new Date().toISOString(),
  ): Promise<WebhookSecret> {
    const { status, data } = await this.request("PATCH", "/api/v4/auth/webhook/secret", {
      body: { provider, rotate, new: { notBefore, notAfter } },
    });
    HttpCore.assertNoErrorBody(status, data);
    return (data ?? {}) as WebhookSecret;
  }

  /**
   * DELETE /api/v4/auth/webhook/secret — the server wants exactly these four
   * fields, flat. (The docs nest them under "secret"; live, that fails to parse.)
   */
  async deleteWebhookSecret(secret: WebhookSecret & { provider: string }): Promise<void> {
    const { status, data } = await this.request("DELETE", "/api/v4/auth/webhook/secret", {
      body: {
        provider: secret.provider,
        secret: secret.secret,
        notBefore: secret.notBefore,
        notAfter: secret.notAfter,
      },
    });
    HttpCore.assertNoErrorBody(status, data);
  }
}

/** A legacy `Document`: an object with an `id` and a `fields` object. */
function isLegacyDocument(d: unknown): boolean {
  if (typeof d !== "object" || d === null || Array.isArray(d)) return false;
  const o = d as Record<string, unknown>;
  return "id" in o && typeof o.fields === "object" && o.fields !== null && !Array.isArray(o.fields);
}
