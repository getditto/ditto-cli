import { type FetchLike, HttpApiError, HttpCore } from "../http/core.js";

/**
 * JWT exchange for the Ditto Server HTTP API
 * (docs.ditto.live/cloud/http-api/auth-and-params, "JWT Token"):
 *
 *   POST {auth-url}/_ditto/auth/http_login
 *   Content-Type: application/x-www-form-urlencoded
 *   appId=<app id>&token=<app's auth token>&provider=<auth webhook provider>
 *   → 200 {httpToken, tokenExpiry}
 *
 * The app token is forwarded to the provider's auth webhook; the returned
 * httpToken is then used as `Authorization: Bearer` like an API key. Only
 * Auth Webhook providers can log in this way: an anonymous provider (such as
 * the playground's `__playgroundProvider`) answers 500 "The stored config
 * isn't a TokenWebhook".
 *
 * The response is validated fail-closed, like the portal's rpcLogin
 * (cloud-services 90fb352c): a non-empty string token and a parseable expiry.
 */

export interface LoginRequest {
  /** Auth URL (scheme + host); default: the server URL's origin. */
  authUrl: string;
  appId: string;
  provider: string;
  /** The app's own auth token (sent to the auth webhook). Never printed. */
  appToken: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

export interface LoginResult {
  httpToken: string;
  tokenExpiry: string;
}

/** The auth URL defaults to the server URL's origin (`https://xxxx.cloud.dittolive.app`). */
export function defaultAuthUrl(serverBaseUrl: string): string {
  return new URL(serverBaseUrl).origin;
}

/** Advice for the failures http_login is known to return. */
function loginHint(provider: string) {
  return (status: number, code: string | undefined, _m: string, _p: string, body: string) => {
    if (/isn't a TokenWebhook/i.test(body)) {
      return (
        `provider "${provider}" is not an Auth Webhook provider; ` +
        "only those can issue HTTP tokens (anonymous providers such as __playgroundProvider cannot)"
      );
    }
    if (/Auth provider '.*' not found/i.test(body)) {
      return "check --provider against the app's auth providers (portal → app → Auth)";
    }
    if (status === 401 || status === 403 || code === "InvalidCredentials") {
      return "the auth webhook rejected the app token";
    }
    if (status === 404 && !body.trim().startsWith("{")) {
      return "no login endpoint at this auth URL; pass --auth-url if your app's auth service lives elsewhere";
    }
    return undefined;
  };
}

/** POST the form to http_login and return the validated `{httpToken, tokenExpiry}`. */
export async function httpLogin(req: LoginRequest): Promise<LoginResult> {
  const http = new HttpCore({
    baseUrl: req.authUrl,
    bearer: "", // http_login is unauthenticated: the app token is the credential
    secrets: [req.appToken],
    service: "the Ditto auth service",
    fetchImpl: req.fetchImpl,
    timeoutMs: req.timeoutMs,
    errorHint: loginHint(req.provider),
  });
  const { status, data } = await http.request("POST", "/_ditto/auth/http_login", {
    urlEncoded: { appId: req.appId, token: req.appToken, provider: req.provider },
  });
  const obj = http.assertResponseShape(
    status,
    data,
    "{httpToken, tokenExpiry}",
    (o) =>
      typeof o.httpToken === "string" &&
      o.httpToken.trim() !== "" &&
      typeof o.tokenExpiry === "string" &&
      Number.isFinite(Date.parse(o.tokenExpiry)),
  );
  const httpToken = obj.httpToken as string;
  if (/\s/.test(httpToken.trim())) {
    // A bearer with inner whitespace would corrupt the Authorization header.
    throw new HttpApiError(
      status,
      "Invalid response from the Ditto auth service (malformed httpToken)",
    );
  }
  return { httpToken: httpToken.trim(), tokenExpiry: obj.tokenExpiry as string };
}
