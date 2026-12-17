import { type FetchLike, HttpApiError, HttpCore } from "../http/core.js";
import { TOKEN_HELP } from "./config.js";

/**
 * Client for the Ditto Operator management API (specs/operator.openapi.json),
 * the API the self-managed portal uses. Every path is under
 * /namespace/{ns}/bigPeer/{bigPeer}/app.
 *
 * Live facts (classic operator 0.18.1, 2026-12-17):
 * - Errors are plain text (`app not found`, `Failed to deserialize …`), 404 /
 *   400 / 422; Kubernetes API failures surface as 500 with the raw ApiError.
 * - Auth providers are externally tagged, as the portal sends them:
 *   `{"tokenWebhook": {url, version?}}` or `{"anonymous": {permission,
 *   sessionLength, sharedToken}}` (the spec's `{type: "webhookUrl", …}` is
 *   rejected with 422).
 * - Provider delete is `DELETE …/provider/{name}` (the spec's POST is 405).
 * - API key create answers the raw key as text/plain.
 * - Listing a Big Peer that does not exist answers an empty list, not 404.
 * - Updating an existing resource (app PATCH/PUT, provider add, replication
 *   PATCH/PUT) fails on 0.18.1 with 500 "metadata.managedFields must be nil".
 */

export interface OperatorClientOptions {
  baseUrl: string;
  token: string;
  namespace: string;
  bigPeer: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

export interface ListMeta {
  page: number;
  size: number;
  totalPages: number;
}

export interface ListResponse<T> {
  meta?: ListMeta;
  data: T[];
}

export interface OperatorApp {
  name: string;
  appId?: string;
  authProviders?: Record<string, unknown> | null;
}

export interface PermissionRules {
  everything: boolean;
  queriesByCollection: Record<string, string[]>;
}

export interface Permission {
  read: PermissionRules;
  write: PermissionRules;
  remoteQuery?: boolean;
  qlVersion?: 0 | 1;
}

export interface OperatorApiKey {
  name: string;
  expiresAt: string;
  permissions: Permission;
  description?: string | null;
}

export interface Replication {
  name: string;
  connections?: string[] | null;
  queriesByCollection?: Record<string, string[]> | null;
}

export interface DataBridge {
  name: string;
  bridge: Record<string, unknown>;
  displayName?: string | null;
  description?: string | null;
  status?: unknown;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const hasName = (o: unknown) => isObj(o) && typeof o.name === "string";

export class OperatorClient {
  readonly http: HttpCore;
  readonly namespace: string;
  readonly bigPeer: string;

  constructor(opts: OperatorClientOptions) {
    this.namespace = opts.namespace;
    this.bigPeer = opts.bigPeer;
    this.http = new HttpCore({
      baseUrl: opts.baseUrl,
      bearer: opts.token,
      service: "the Ditto Operator",
      fetchImpl: opts.fetchImpl,
      timeoutMs: opts.timeoutMs,
      errorHint: OperatorClient.errorHint,
      messageFilter: OperatorClient.shortenMessage,
    });
  }

  /**
   * Kubernetes API failures arrive as "failed api call … ApiError: <reason>
   * (Status { …debug dump… })": keep the reason, drop the dump.
   */
  static shortenMessage(message: string): string {
    return message.replace(/\s*\(Status \{[\s\S]*$/, "").trim();
  }

  /** Advice for the failures the operator is known to return. */
  static errorHint(
    status: number,
    _code: string | undefined,
    method: string,
    _path: string,
    body: string,
  ) {
    if (status === 401) {
      return `the operator rejected the token; it needs the portal-self-managed audience: ${TOKEN_HELP}`;
    }
    if (/managedFields must be nil/.test(body)) {
      return (
        "this operator version cannot update an existing resource (a known bug in operators 0.18.1 through 1.0.0-experimental.4); " +
        "delete and recreate it, or upgrade the operator"
      );
    }
    if (method === "POST" && /is immutable/.test(body)) {
      return "a resource with this name already exists";
    }
    return undefined;
  }

  private base(...parts: string[]): string {
    const segs = ["namespace", this.namespace, "bigPeer", this.bigPeer, "app", ...parts];
    return `/${segs.map(encodeURIComponent).join("/")}`;
  }

  private async json(method: string, path: string, body?: unknown) {
    return this.http.request(method, path, body === undefined ? {} : { body });
  }

  private list<T>(status: number, data: unknown, what: string, item: (o: unknown) => boolean) {
    const obj = this.http.assertResponseShape(
      status,
      data,
      `a list of ${what}s ({meta, data: [...]})`,
      (o) => Array.isArray(o.data) && o.data.every(item),
    );
    return obj as unknown as ListResponse<T>;
  }

  private one<T>(
    status: number,
    data: unknown,
    what: string,
    ok: (o: Record<string, unknown>) => boolean = hasName,
  ) {
    return this.http.assertResponseShape(status, data, what, ok) as unknown as T;
  }

  // ---- apps --------------------------------------------------------------

  async listApps(): Promise<ListResponse<OperatorApp>> {
    const { status, data } = await this.json("GET", this.base());
    return this.list(status, data, "app", hasName);
  }

  async getApp(app: string): Promise<OperatorApp> {
    const { status, data } = await this.json("GET", this.base(app));
    return this.one(status, data, "an app ({name, appId})");
  }

  async createApp(body: OperatorApp): Promise<OperatorApp> {
    const { status, data } = await this.json("POST", this.base(), body);
    return this.one(status, data, "an app ({name, appId})");
  }

  /** PATCH (`update`) or PUT (`replace`) the app's auth providers. */
  async updateApp(app: string, body: { authProviders: Record<string, unknown> }, replace = false) {
    const { status, data } = await this.json(replace ? "PUT" : "PATCH", this.base(app), body);
    return this.one<OperatorApp>(status, data, "an app ({name, appId})");
  }

  async deleteApp(app: string): Promise<void> {
    await this.json("DELETE", this.base(app));
  }

  // ---- API keys ----------------------------------------------------------

  async listApiKeys(app: string): Promise<ListResponse<OperatorApiKey>> {
    const { status, data } = await this.json("GET", this.base(app, "apiKey"));
    return this.list(status, data, "API key", hasName);
  }

  async getApiKey(app: string, name: string): Promise<OperatorApiKey> {
    const { status, data } = await this.json("GET", this.base(app, "apiKey", name));
    return this.one(status, data, "an API key ({name, expiresAt, permissions})");
  }

  /** Returns the raw key (text/plain; shown once, never stored by the operator in the clear). */
  async createApiKey(app: string, body: OperatorApiKey): Promise<string> {
    const { status, data, text } = await this.json("POST", this.base(app, "apiKey"), body);
    // text/plain normally; tolerate a JSON string too.
    const key = (typeof data === "string" ? data : text).trim();
    if (!key || /\s/.test(key) || key.startsWith("{") || key.startsWith("<")) {
      throw new HttpApiError(
        status,
        "Invalid response from the Ditto Operator (expected the new API key as text) — " +
          "if this URL goes through a proxy/SSO, it may have answered instead",
      );
    }
    return key;
  }

  async deleteApiKey(app: string, name: string): Promise<void> {
    await this.json("DELETE", this.base(app, "apiKey", name));
  }

  // ---- auth providers ----------------------------------------------------

  async addProvider(
    app: string,
    name: string,
    config: Record<string, unknown>,
  ): Promise<OperatorApp> {
    const { status, data } = await this.json("POST", this.base(app, "provider"), { name, config });
    return this.one(status, data, "an app ({name, appId})");
  }

  /** DELETE, as the portal sends it (the spec's POST answers 405). */
  async deleteProvider(app: string, name: string): Promise<void> {
    await this.json("DELETE", this.base(app, "provider", name));
  }

  // ---- Big Peer replications (no list endpoint) --------------------------

  async getReplication(app: string, name: string): Promise<Replication> {
    const { status, data } = await this.json("GET", this.base(app, "bigPeerReplication", name));
    return this.one(status, data, "a replication ({name, connections, queriesByCollection})");
  }

  async createReplication(app: string, body: Replication): Promise<Replication> {
    const { status, data } = await this.json("POST", this.base(app, "bigPeerReplication"), body);
    return this.one(status, data, "a replication ({name, connections, queriesByCollection})");
  }

  /** PATCH (`update`) or PUT (`replace`). */
  async updateReplication(
    app: string,
    name: string,
    body: Omit<Replication, "name">,
    replace = false,
  ): Promise<Replication> {
    const { status, data } = await this.json(
      replace ? "PUT" : "PATCH",
      this.base(app, "bigPeerReplication", name),
      body,
    );
    return this.one(status, data, "a replication ({name, connections, queriesByCollection})");
  }

  async deleteReplication(app: string, name: string): Promise<void> {
    await this.json("DELETE", this.base(app, "bigPeerReplication", name));
  }

  // ---- data bridges ------------------------------------------------------

  async listDataBridges(app: string): Promise<ListResponse<DataBridge>> {
    const { status, data } = await this.json("GET", this.base(app, "dataBridge"));
    return this.list(status, data, "data bridge", hasName);
  }

  async getDataBridge(app: string, name: string): Promise<DataBridge> {
    const { status, data } = await this.json("GET", this.base(app, "dataBridge", name));
    return this.one(status, data, "a data bridge ({name, bridge})");
  }

  async createDataBridge(app: string, body: Omit<DataBridge, "status">): Promise<DataBridge> {
    const { status, data } = await this.json("POST", this.base(app, "dataBridge"), body);
    return this.one(status, data, "a data bridge ({name, bridge})");
  }

  async deleteDataBridge(app: string, name: string): Promise<void> {
    await this.json("DELETE", this.base(app, "dataBridge", name));
  }
}
