import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { collectServerDoctorChecks } from "../../src/cli/groups/server/doctor.js";
import { resolveAppToken } from "../../src/cli/groups/server/login.js";
import { HttpCore, parseErrorBody } from "../../src/http/core.js";
import { type FetchLike, PortalApiError, PortalClient } from "../../src/server/client.js";
import {
  appIdFromUrl,
  CredentialConflictError,
  jwtExpiry,
  relativeTime,
  resolveServerConfig,
  resolveServerUrl,
  ServerConfigError,
} from "../../src/server/config.js";
import { defaultAuthUrl, httpLogin } from "../../src/server/login.js";
import {
  isSecretEnv,
  makeRedactor,
  redactArgv,
  secretEnvValues,
} from "../../src/support/redact.js";
import { collectSettings } from "../../src/support/report.js";
import { rmrf, tmpDataDir } from "../helpers/credentials.js";

/** Phase B: `server login`, the --token bearer, and their secrets. No network. */

/** A JWT-shaped token (unsigned; only the payload matters to the CLI). */
function jwt(payload: Record<string, unknown>): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  return `${b64({ alg: "ES256", typ: "JWT" })}.${b64(payload)}.c2lnbmF0dXJl`;
}

const NOW = new Date("2026-12-16T12:00:00Z");
const LIVE_TOKEN = jwt({ exp: NOW.getTime() / 1000 + 3600, sub: "u" });
const EXPIRED_TOKEN = jwt({ exp: NOW.getTime() / 1000 - 600, sub: "u" });

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

function mockFetch(status: number, body: unknown, calls: Call[] = []): FetchLike {
  return async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    return {
      status,
      statusText: "",
      headers: { get: () => "application/json" },
      text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
    };
  };
}

function withCwd<T>(fn: (dir: string) => T): T {
  const dir = tmpDataDir("dittosh-login-");
  try {
    return fn(dir);
  } finally {
    rmrf(dir);
  }
}

describe("credential: API key or token", () => {
  it("a token alone is the bearer, with its source", () => {
    withCwd((dir) => {
      const cfg = resolveServerConfig(
        {},
        { DITTOSH_SERVER_URL: "x.example/app", DITTOSH_SERVER_TOKEN: "tok-123456" },
        dir,
      );
      expect(cfg).toMatchObject({ bearer: "tok-123456", credential: "token" });
      expect(cfg.sources).toEqual({ url: "env", credential: "env" });
    });
  });

  it("--token flag and a cwd .env token both work", () => {
    withCwd((dir) => {
      expect(resolveServerConfig({ url: "x.example/a", token: "flag-tok" }, {}, dir)).toMatchObject(
        { bearer: "flag-tok", credential: "token", sources: { credential: "flag" } },
      );
      fs.writeFileSync(
        path.join(dir, ".env"),
        "DITTOSH_SERVER_URL=x.example/a\nDITTOSH_SERVER_TOKEN=dotenv-tok\n",
      );
      expect(resolveServerConfig({}, {}, dir)).toMatchObject({
        bearer: "dotenv-tok",
        sources: { credential: "dotenv" },
      });
    });
  });

  it("an API key and a token together are a usage error (exit 2), in any layers", () => {
    withCwd((dir) => {
      fs.writeFileSync(path.join(dir, ".env"), "DITTOSH_SERVER_API_KEY=dotenv-key\n");
      const cases: [Parameters<typeof resolveServerConfig>[0], NodeJS.ProcessEnv][] = [
        [{ apiKey: "k", token: "t" }, {}],
        [{ token: "t" }, {}], // + the .env API key
        [{}, { DITTOSH_SERVER_TOKEN: "t" }],
        [{}, { DITTO_API_KEY: "k", DITTOSH_SERVER_TOKEN: "t" }],
      ];
      for (const [flags, env] of cases) {
        let err: unknown;
        try {
          resolveServerConfig({ url: "x.example/a", ...flags }, env, dir);
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(CredentialConflictError);
        expect((err as CredentialConflictError).exitCode).toBe(2);
        expect((err as Error).message).toMatch(/Both an API key \(.+\) and a token \(.+\)/);
      }
    });
  });

  it("the conflict beats a missing URL; a missing credential still names both options", () => {
    withCwd((dir) => {
      expect(() => resolveServerConfig({ apiKey: "k", token: "t" }, {}, dir)).toThrow(
        CredentialConflictError,
      );
      expect(() => resolveServerConfig({ url: "x.example/a" }, {}, dir)).toThrow(
        /DITTOSH_SERVER_API_KEY[\s\S]*DITTOSH_SERVER_TOKEN/,
      );
    });
  });
});

describe("URL helpers", () => {
  it("resolveServerUrl needs only the URL", () => {
    withCwd((dir) => {
      expect(resolveServerUrl(undefined, { DITTO_CLOUD_URL: "x.example/app-1" }, dir)).toEqual({
        baseUrl: "https://x.example/app-1",
        source: "env",
      });
      expect(() => resolveServerUrl(undefined, {}, dir)).toThrow(ServerConfigError);
    });
  });

  it("app ID = last path segment; none → config error", () => {
    expect(appIdFromUrl("https://x.cloud.dittolive.app/1e8347b2-aaaa")).toBe("1e8347b2-aaaa");
    expect(appIdFromUrl("http://localhost:8081/abc")).toBe("abc");
    expect(() => appIdFromUrl("https://x.example")).toThrow(ServerConfigError);
  });

  it("default auth URL is the server URL's origin", () => {
    expect(defaultAuthUrl("https://x.cloud.dittolive.app/app-id")).toBe(
      "https://x.cloud.dittolive.app",
    );
    expect(defaultAuthUrl("http://localhost:8081/app-id")).toBe("http://localhost:8081");
  });
});

describe("JWT expiry (display only, unverified)", () => {
  it("reads exp; anything else is unknown", () => {
    expect(jwtExpiry(LIVE_TOKEN)?.toISOString()).toBe("2026-12-16T13:00:00.000Z");
    expect(jwtExpiry("not-a-jwt")).toBeUndefined();
    expect(jwtExpiry("a..c")).toBeUndefined();
    expect(jwtExpiry("a.!!!.c")).toBeUndefined();
    expect(jwtExpiry(jwt({ exp: "soon" }))).toBeUndefined();
    expect(jwtExpiry(`a.${Buffer.from("null").toString("base64url")}.c`)).toBeUndefined();
  });

  it("relative times", () => {
    const at = (ms: number) => new Date(NOW.getTime() + ms);
    expect(relativeTime(at(30_000), NOW)).toBe("in 30 s");
    expect(relativeTime(at(-5 * 60_000), NOW)).toBe("5 min ago");
    expect(relativeTime(at(3 * 3_600_000), NOW)).toBe("in 3 h");
    expect(relativeTime(at(-4 * 86_400_000), NOW)).toBe("4 days ago");
  });
});

describe("httpLogin", () => {
  const base = {
    authUrl: "https://x.cloud.dittolive.app",
    appId: "app-1",
    provider: "my-webhook",
    appToken: "app-token-secret-value",
  };

  it("POSTs the form (no Authorization header) and returns the validated token", async () => {
    const calls: Call[] = [];
    const res = await httpLogin({
      ...base,
      appToken: "a&b=c d",
      fetchImpl: mockFetch(
        200,
        { httpToken: LIVE_TOKEN, tokenExpiry: "2026-12-16T13:00:00Z" },
        calls,
      ),
    });
    expect(res).toEqual({ httpToken: LIVE_TOKEN, tokenExpiry: "2026-12-16T13:00:00Z" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://x.cloud.dittolive.app/_ditto/auth/http_login");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.headers).toEqual({ "Content-Type": "application/x-www-form-urlencoded" });
    // Form-encoded like the portal (URLSearchParams), so & and = in a token survive.
    expect(Object.fromEntries(new URLSearchParams(calls[0]!.body as string))).toEqual({
      appId: "app-1",
      token: "a&b=c d",
      provider: "my-webhook",
    });
  });

  it("fails closed on a malformed 2xx (like the portal's rpcLogin)", async () => {
    for (const body of [
      "<html>SSO</html>",
      {},
      { httpToken: "", tokenExpiry: "2026-12-16T13:00:00Z" },
      { httpToken: "   ", tokenExpiry: "2026-12-16T13:00:00Z" },
      { httpToken: 42, tokenExpiry: "2026-12-16T13:00:00Z" },
      { httpToken: "t", tokenExpiry: "not a date" },
      { httpToken: "t" },
      { httpToken: "two words", tokenExpiry: "2026-12-16T13:00:00Z" },
    ]) {
      await expect(httpLogin({ ...base, fetchImpl: mockFetch(200, body) })).rejects.toThrow(
        /Invalid response from the Ditto auth service/,
      );
    }
  });

  it("maps the live error envelopes, with hints, and never echoes the app token", async () => {
    const notWebhook = {
      result: "failure",
      reason: "Internal",
      description: "Internal server error",
      additionalDebugDescription: "The stored config isn't a TokenWebhook",
    };
    const err1 = await httpLogin({ ...base, fetchImpl: mockFetch(500, notWebhook) }).catch(
      (e: unknown) => e,
    );
    expect(err1).toBeInstanceOf(PortalApiError);
    expect((err1 as PortalApiError).exitCode).toBe(1);
    expect((err1 as Error).message).toBe(
      "HTTP 500 from the Ditto auth service (Internal): Internal server error: The stored config isn't a TokenWebhook" +
        ' — provider "my-webhook" is not an Auth Webhook provider; only those can issue HTTP tokens' +
        " (anonymous providers such as __playgroundProvider cannot)",
    );

    const notFound = {
      result: "failure",
      reason: "InvalidCredentials",
      description: "Request did not contain valid credentials",
      additionalDebugDescription: "Auth provider 'nosuch' not found for app app-1.",
    };
    const err2 = (await httpLogin({ ...base, fetchImpl: mockFetch(401, notFound) }).catch(
      (e: unknown) => e,
    )) as PortalApiError;
    expect(err2.exitCode).toBe(3);
    expect(err2.message).toContain("(InvalidCredentials)");
    expect(err2.message).toContain("check --provider");

    const rejected = {
      result: "failure",
      reason: "InvalidCredentials",
      description: `webhook said no to ${base.appToken}`,
    };
    const err3 = (await httpLogin({ ...base, fetchImpl: mockFetch(401, rejected) }).catch(
      (e: unknown) => e,
    )) as PortalApiError;
    expect(err3.message).toContain("the auth webhook rejected the app token");
    expect(err3.message).not.toContain(base.appToken);
    expect(err3.message).toContain("***");

    const err4 = (await httpLogin({
      ...base,
      fetchImpl: mockFetch(404, "<html>404 Not Found</html>"),
    }).catch((e: unknown) => e)) as PortalApiError;
    expect(err4.message).toContain("pass --auth-url");

    const err5 = (await httpLogin({ ...base, fetchImpl: mockFetch(502, "") }).catch(
      (e: unknown) => e,
    )) as PortalApiError;
    expect(err5.message).toBe("HTTP 502 from the Ditto auth service");
  });

  it("connection failures redact the app token too", async () => {
    const fetchImpl: FetchLike = async () => {
      throw new Error(`boom ${base.appToken}`);
    };
    const err = (await httpLogin({ ...base, fetchImpl }).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain("Cannot reach https://x.cloud.dittolive.app");
    expect(err.message).not.toContain(base.appToken);
  });
});

describe("parseErrorBody: the auth-service envelope", () => {
  it("uses reason as the code and joins description + debug text", () => {
    expect(
      parseErrorBody(
        { result: "failure", reason: "R", description: "D", additionalDebugDescription: "X" },
        "",
      ),
    ).toEqual({ code: "R", message: "D: X" });
    expect(parseErrorBody({ result: "failure", reason: "R" }, "")).toEqual({
      code: "R",
      message: "",
    });
    // Not a failure envelope → the generic rules.
    expect(parseErrorBody({ result: "ok", description: "D" }, "raw")).toEqual({ message: "raw" });
  });

  it("HttpCore without a bearer sends no Authorization header", async () => {
    const calls: Call[] = [];
    const http = new HttpCore({
      baseUrl: "https://x.example",
      bearer: "",
      service: "s",
      fetchImpl: mockFetch(200, {}, calls),
    });
    await http.request("GET", "/p");
    expect(calls[0]!.headers).toEqual({});
  });
});

describe("expired-token 401 hint", () => {
  it("names the expiry when the JWT has expired", () => {
    expect(PortalClient.tokenHint(401, EXPIRED_TOKEN, NOW)).toBe(
      'the token expired 10 min ago (2026-12-16T11:50:00.000Z); run "dittosh server login" again',
    );
    expect(PortalClient.tokenHint(401, LIVE_TOKEN, NOW)).toBe(
      'the token was rejected (expired, revoked, or for another app); run "dittosh server login" again',
    );
    expect(PortalClient.tokenHint(403, EXPIRED_TOKEN, NOW)).toBeUndefined();
  });

  it("only token clients get it", async () => {
    const make = (credential?: "api-key" | "token") =>
      new PortalClient({
        baseUrl: "https://x.example/app",
        apiKey: EXPIRED_TOKEN,
        credential,
        fetchImpl: mockFetch(401, { message: "Unauthorized" }),
      });
    const tokenErr = (await make("token")
      .execute("SELECT 1")
      .catch((e: unknown) => e)) as Error;
    expect(tokenErr.message).toMatch(/HTTP 401 .*Unauthorized — the token expired .* server login/);
    expect(tokenErr.message).not.toContain(EXPIRED_TOKEN);
    const keyErr = (await make()
      .execute("SELECT 1")
      .catch((e: unknown) => e)) as Error;
    expect(keyErr.message).not.toContain("server login");
  });
});

describe("server doctor with a token", () => {
  const ok = mockFetch(200, { transactionId: 7, queryType: "select", items: [] });

  it("reports the token, its source and expiry, never its value", async () => {
    await withCwd(async (cwd) => {
      const checks = await collectServerDoctorChecks({
        env: { DITTOSH_SERVER_URL: "x.example/app", DITTOSH_SERVER_TOKEN: LIVE_TOKEN },
        cwd,
        now: NOW,
        fetchImpl: ok,
      });
      expect(checks.every((c) => c.ok)).toBe(true);
      expect(checks[0]!.detail).toContain(
        "token set (shell env), expires 2026-12-16T13:00:00.000Z (in 1 h)",
      );
      expect(checks[2]!.detail).toContain("token accepted");
      expect(JSON.stringify(checks)).not.toContain(LIVE_TOKEN);
    });
  });

  it("an expired token: EXPIRED in config, the login hint on the 401", async () => {
    await withCwd(async (cwd) => {
      const checks = await collectServerDoctorChecks({
        url: "x.example/app",
        token: EXPIRED_TOKEN,
        cwd,
        env: {},
        now: NOW,
        fetchImpl: mockFetch(401, { message: "Unauthorized" }),
      });
      expect(checks[0]!.detail).toContain("token set (flag), EXPIRED");
      expect(checks[2]).toMatchObject({ ok: false, label: "auth" });
      expect(checks[2]!.detail).toContain('run "dittosh server login" again');
      expect(checks[2]!.detail).not.toContain("portal → app → Auth");
    });
  });

  it("a non-JWT token: expiry unknown; other answers say token", async () => {
    await withCwd(async (cwd) => {
      const env = { DITTOSH_SERVER_URL: "x.example/app", DITTOSH_SERVER_TOKEN: "opaque-token" };
      const c400 = await collectServerDoctorChecks({
        env,
        cwd,
        fetchImpl: mockFetch(400, { message: "bad" }),
      });
      expect(c400[0]!.detail).toContain("token set (shell env), expiry unknown (not a JWT)");
      expect(c400[2]!.detail).toContain("token accepted (server rejected the probe");
      const c500 = await collectServerDoctorChecks({
        env,
        cwd,
        fetchImpl: mockFetch(500, { message: "x" }),
      });
      expect(c500[2]!.detail).toContain("the token itself was not evaluated");
    });
  });

  it("both an API key and a token → the usage error propagates", async () => {
    await withCwd(async (cwd) => {
      await expect(
        collectServerDoctorChecks({ url: "x.example/a", apiKey: "k", token: "t", cwd, env: {} }),
      ).rejects.toBeInstanceOf(CredentialConflictError);
    });
  });
});

describe("resolveAppToken", () => {
  const never = async () => {
    throw new Error("must not be called");
  };
  const input = (over: Partial<Parameters<typeof resolveAppToken>[0]>) => ({
    env: {},
    dotEnv: {},
    interactive: false,
    readStdin: never,
    prompt: never,
    ...over,
  });

  it("'-' reads stdin (trimmed); empty stdin is a usage error", async () => {
    await expect(
      resolveAppToken(input({ flag: "-", readStdin: async () => "tok\n" })),
    ).resolves.toEqual({ token: "tok", source: "stdin" });
    await expect(
      resolveAppToken(input({ flag: "-", readStdin: async () => " \n" })),
    ).rejects.toThrow(/stdin was empty/);
  });

  it("flag > shell env > cwd .env > prompt", async () => {
    const env = { DITTOSH_SERVER_APP_TOKEN: "env-tok" };
    const dotEnv = { DITTOSH_SERVER_APP_TOKEN: "dotenv-tok" };
    await expect(resolveAppToken(input({ flag: "f", env, dotEnv }))).resolves.toEqual({
      token: "f",
      source: "flag",
    });
    await expect(resolveAppToken(input({ env, dotEnv }))).resolves.toEqual({
      token: "env-tok",
      source: "env",
    });
    await expect(resolveAppToken(input({ dotEnv }))).resolves.toEqual({
      token: "dotenv-tok",
      source: "dotenv",
    });
    await expect(
      resolveAppToken(input({ interactive: true, prompt: async () => " typed " })),
    ).resolves.toEqual({ token: "typed", source: "prompt" });
  });

  it("nothing, non-interactive → usage error naming every way in; empty prompt too", async () => {
    const err = (await resolveAppToken(input({})).catch((e: unknown) => e)) as Error & {
      exitCode: number;
    };
    expect(err.exitCode).toBe(2);
    expect(err.message).toMatch(/--app-token -.*DITTOSH_SERVER_APP_TOKEN.*terminal/);
    await expect(
      resolveAppToken(input({ interactive: true, prompt: async () => "" })),
    ).rejects.toThrow(/No app token entered/);
  });
});

describe("Phase B secrets stay out of reports and last-error.json", () => {
  it("the new env names are credentials", () => {
    for (const k of ["DITTOSH_SERVER_TOKEN", "DITTOSH_SERVER_APP_TOKEN"]) {
      expect(isSecretEnv(k), k).toBe(true);
    }
    const s = collectSettings({
      DITTOSH_SERVER_TOKEN: "jwt-value-123",
      DITTOSH_SERVER_APP_TOKEN: "app-value-456",
    });
    expect(s.DITTOSH_SERVER_TOKEN).toBe("set (value hidden)");
    expect(s.DITTOSH_SERVER_APP_TOKEN).toBe("set (value hidden)");
    expect(JSON.stringify(s)).not.toMatch(/jwt-value|app-value/);
    expect(
      secretEnvValues({ DITTOSH_SERVER_TOKEN: "a", DITTOSH_SERVER_APP_TOKEN: "b" }).sort(),
    ).toEqual(["a", "b"]);
  });

  it("--token and --app-token values are hidden in argv, both spellings; --auth-url is not", () => {
    const r = redactArgv([
      "server",
      "login",
      "--provider",
      "p",
      "--app-token",
      "app-secret-1",
      "--auth-url",
      "https://auth.example",
      "--token=jwt-secret-2",
    ]);
    expect(r.argv).toEqual([
      "server",
      "login",
      "--provider",
      "p",
      "--app-token",
      "[redacted]",
      "--auth-url",
      "https://auth.example",
      "--token=[redacted]",
    ]);
    expect(r.secrets).toEqual(["app-secret-1", "jwt-secret-2"]);
    expect(redactArgv(["server", "execute", "--token", "t1"]).argv).toEqual([
      "server",
      "execute",
      "--token",
      "[redacted]",
    ]);
    // URL-named settings are not secrets; other AUTH names still are.
    expect(isSecretEnv("DITTOSH_SERVER_AUTH_URL")).toBe(false);
    expect(isSecretEnv("MY_AUTH_HEADER")).toBe(true);
  });

  it("a redactor fed those values scrubs a captured stderr line", () => {
    const { secrets } = redactArgv(["server", "login", "--app-token", "app-secret-1"]);
    const redact = makeRedactor({ secrets, home: "/nonexistent-home" });
    expect(redact("webhook rejected app-secret-1")).toBe("webhook rejected [redacted]");
  });
});
