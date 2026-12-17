/**
 * Shared HTTP transport for the remote APIs the CLI talks to: Ditto Server
 * (`src/server/client.ts`) and the Ditto Operator. One place for fetch
 * injection, timeouts, connection/timeout/API error mapping, secret redaction,
 * error-body parsing, and fail-closed response checks, so every client maps
 * failures to the same exit codes and messages.
 */

export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string | FormData;
    signal?: AbortSignal;
  },
) => Promise<{
  status: number;
  statusText: string;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  /** Present on real fetch Responses; needed for binary downloads. */
  arrayBuffer?(): Promise<ArrayBuffer>;
}>;

/** The server answered, but the request failed (bad DQL, auth, …). */
export class HttpApiError extends Error {
  readonly status: number;
  readonly exitCode: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpApiError";
    this.status = status;
    // 401/403 → auth/config family (3, like token errors). Everything else the
    // server actively rejected → query/API error (1).
    this.exitCode = status === 401 || status === 403 ? 3 : 1;
  }
}

/** No answer at all: DNS, refused, TLS. Treated as platform (exit 3). */
export class HttpConnectionError extends Error {
  readonly exitCode = 3;
  constructor(message: string) {
    super(message);
    this.name = "HttpConnectionError";
  }
}

/**
 * The request's own timeout fired. NOT a connection error (exit 3): the server
 * was reached and a mutation may still commit — the user must not assume
 * failure. Query/API class (exit 1) with an honest message.
 */
export class HttpTimeoutError extends Error {
  readonly exitCode = 1;
  constructor(baseUrl: string, timeoutMs: number) {
    super(
      `No response within ${Math.round(timeoutMs / 1000)}s from ${baseUrl} — ` +
        "the server may still be running the statement (raise with --timeout)",
    );
    this.name = "HttpTimeoutError";
  }
}

/**
 * The code and message from an error response body. Known shapes:
 * - `{message}` (gateways, attachments)
 * - `{error: {description}}` (DQL)
 * - `{error: {code, message, data?}}` (documented HTTP API errors; `code` is
 *   the HTTP status there, so a numeric code is not reported)
 * - `{code, message?}` (RBAC contract)
 * - `{error: "<text>", message?}` (Operator API)
 * - `{result: "failure", reason, description, additionalDebugDescription?}`
 *   (auth endpoints such as `/_ditto/auth/http_login`; `reason` is the code)
 * Anything else falls back to the raw body text, unless a code was found.
 */
export function parseErrorBody(data: unknown, text: string): { code?: string; message: string } {
  const obj = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
  const nested =
    typeof obj.error === "object" && obj.error !== null
      ? (obj.error as Record<string, unknown>)
      : undefined;
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  if (obj.result === "failure" && (str(obj.description) || str(obj.reason))) {
    const debug = str(obj.additionalDebugDescription);
    const description = str(obj.description);
    const reason = str(obj.reason);
    return {
      ...(reason ? { code: reason } : {}),
      message: [description, debug].filter(Boolean).join(": "),
    };
  }
  const code = str(obj.code) ?? str(nested?.code);
  const message =
    str(obj.message) ??
    str(nested?.description) ??
    str(nested?.message) ??
    str(obj.error) ??
    (code ? "" : text.trim());
  return { ...(code ? { code } : {}), message };
}

export type ErrorHint = (
  status: number,
  code: string | undefined,
  method: string,
  path: string,
  body: string,
) => string | undefined;

export interface HttpCoreOptions {
  baseUrl: string;
  /** Bearer token sent as `Authorization: Bearer …` (API key, JWT, operator token). Empty: no header. */
  bearer: string;
  /** Other secrets this client sends (e.g. a login token in a form body), redacted from messages too. */
  secrets?: string[];
  /** Human name of the service for messages ("Ditto Server", "the Ditto Operator"). */
  service: string;
  fetchImpl?: FetchLike;
  /** Per-request timeout (default 30s). */
  timeoutMs?: number;
  /** Extra advice appended to API error messages, by status/code/route. */
  errorHint?: ErrorHint;
  /** Shorten a server's error message before it is shown (the hint still sees the raw body). */
  messageFilter?: (message: string) => string;
}

export interface RequestOptions {
  body?: unknown;
  form?: FormData;
  /** An `application/x-www-form-urlencoded` body. */
  urlEncoded?: Record<string, string>;
  query?: Record<string, string | number | undefined>;
  headers?: Record<string, string>;
  /** Per-call timeout override (DQL statements legitimately run long). */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;

export class HttpCore {
  readonly baseUrl: string;
  readonly service: string;
  private readonly bearer: string;
  private readonly secrets: string[];
  private readonly fetchImpl: FetchLike;
  readonly timeoutMs: number;
  private readonly errorHint?: ErrorHint;
  private readonly messageFilter?: (message: string) => string;

  constructor(opts: HttpCoreOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.bearer = opts.bearer;
    this.secrets = [opts.bearer, ...(opts.secrets ?? [])]
      .filter((v) => v.length >= 8)
      .sort((a, b) => b.length - a.length);
    this.service = opts.service;
    this.fetchImpl = opts.fetchImpl ?? (fetch as unknown as FetchLike);
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.errorHint = opts.errorHint;
    this.messageFilter = opts.messageFilter;
  }

  /** Redact the credentials if they ever leak into a server/transport message (long values only — short ones mangle English words). */
  redact(message: string): string {
    let out = message;
    for (const secret of this.secrets) out = out.split(secret).join("***");
    return out;
  }

  /** Best-effort reason from a fetch failure: undici puts it in `cause` ("fetch failed" alone is useless); ECONNREFUSED on multi-address hosts yields an AggregateError with an empty message — dig one level. */
  static failureReason(err: unknown): string {
    const e = err as Error & { cause?: unknown };
    const cause = e.cause as (Error & { errors?: Error[]; code?: string }) | undefined;
    return cause?.message || cause?.errors?.[0]?.message || cause?.code || e.message;
  }

  /** Our AbortSignal is the only abort source — an AbortError/TimeoutError IS the timeout. */
  static isTimeout(err: unknown): boolean {
    const name = (err as Error).name;
    return name === "TimeoutError" || name === "AbortError";
  }

  /** A 2xx body can still carry a DQL-style error envelope — check before trusting data. */
  static assertNoErrorBody(status: number, data: unknown): void {
    const desc = (data as { error?: { description?: unknown } } | undefined)?.error?.description;
    if (typeof desc === "string" && desc) throw new HttpApiError(status, desc);
  }

  /**
   * Fail closed on a 2xx whose body isn't the shape the endpoint contract
   * promises (SSO/captive-portal HTML page, proxy error page, shape drift).
   * Only call where the response MUST be a JSON object.
   */
  assertResponseShape(
    status: number,
    data: unknown,
    requirement: string,
    ok: (obj: Record<string, unknown>) => boolean,
  ): Record<string, unknown> {
    if (typeof data !== "object" || data === null || !ok(data as Record<string, unknown>)) {
      throw new HttpApiError(
        status,
        `Invalid response from ${this.service} (expected ${requirement}) — ` +
          "if this URL goes through a proxy/SSO, it may have answered instead",
      );
    }
    return data as Record<string, unknown>;
  }

  private url(path: string, query?: RequestOptions["query"]): string {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
    }
    return url.toString();
  }

  private transportError(err: unknown, timeoutMs: number): Error {
    if (HttpCore.isTimeout(err)) return new HttpTimeoutError(this.baseUrl, timeoutMs);
    return new HttpConnectionError(
      this.redact(`Cannot reach ${this.baseUrl} — ${HttpCore.failureReason(err)}`),
    );
  }

  private apiError(status: number, method: string, path: string, data: unknown, text: string) {
    const parsed = parseErrorBody(data, text);
    const code = parsed.code;
    const message = this.messageFilter ? this.messageFilter(parsed.message) : parsed.message;
    const hint = this.errorHint?.(status, code, method, path, text);
    return new HttpApiError(
      status,
      this.redact(
        `HTTP ${status} from ${this.service}${code ? ` (${code})` : ""}${message ? `: ${message}` : ""}${hint ? ` — ${hint}` : ""}`,
      ),
    );
  }

  private async send(
    method: string,
    path: string,
    opts: RequestOptions,
  ): Promise<{ res: Awaited<ReturnType<FetchLike>>; timeoutMs: number }> {
    const headers: Record<string, string> = {
      ...opts.headers,
      ...(this.bearer ? { Authorization: `Bearer ${this.bearer}` } : {}),
    };
    let body: string | FormData | undefined;
    if (opts.form) {
      body = opts.form; // fetch sets the multipart boundary itself
    } else if (opts.urlEncoded) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(opts.urlEncoded).toString();
    } else if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.body);
    }
    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
    try {
      const res = await this.fetchImpl(this.url(path, opts.query), {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      return { res, timeoutMs };
    } catch (err) {
      throw this.transportError(err, timeoutMs);
    }
  }

  /** A JSON (or empty) request. Non-2xx → HttpApiError; the body is parsed when it is JSON. */
  async request(
    method: string,
    path: string,
    opts: RequestOptions = {},
  ): Promise<{ status: number; data: unknown; text: string }> {
    const { res, timeoutMs } = await this.send(method, path, opts);
    // The body read can ALSO fail (mid-body timeout, connection reset while
    // streaming) — same mapping.
    let text: string;
    try {
      text = await res.text();
    } catch (err) {
      throw this.transportError(err, timeoutMs);
    }
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = undefined;
    }
    if (res.status < 200 || res.status >= 300) {
      throw this.apiError(res.status, method, path, data, text);
    }
    return { status: res.status, data, text };
  }

  /** A binary GET (arrayBuffer path; never text-decode binary). Errors as in request(). */
  async requestBytes(method: string, path: string, opts: RequestOptions = {}): Promise<Buffer> {
    const { res, timeoutMs } = await this.send(method, path, opts);
    let errText = "";
    let bytes: Buffer | undefined;
    try {
      if (res.status < 200 || res.status >= 300) {
        errText = await res.text();
      } else if (res.arrayBuffer) {
        bytes = Buffer.from(await res.arrayBuffer());
      } else {
        bytes = Buffer.from(await res.text(), "binary"); // test doubles without arrayBuffer
      }
    } catch (err) {
      throw this.transportError(err, timeoutMs);
    }
    if (bytes === undefined) {
      let data: unknown;
      try {
        data = JSON.parse(errText);
      } catch {
        data = undefined;
      }
      throw this.apiError(res.status, method, path, data, errText);
    }
    return bytes;
  }
}
