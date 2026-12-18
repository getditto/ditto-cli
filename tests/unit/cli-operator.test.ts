import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collectOperatorDoctorChecks } from "../../src/cli/groups/operator/doctor.js";
import { registerOperatorGroup } from "../../src/cli/groups/operator/index.js";
import type { FetchLike } from "../../src/http/core.js";
import { OperatorClient } from "../../src/operator/client.js";

/**
 * Commander-level tests for `dittosh operator`, with a mock fetch (no network).
 * DITTOSH_OPERATOR_* are scrubbed and each test runs from an empty tmp cwd so
 * a repo .env can never leak in.
 */

const ENV_VARS = [
  "DITTOSH_OPERATOR_URL",
  "DITTOSH_OPERATOR_TOKEN",
  "DITTOSH_OPERATOR_NAMESPACE",
  "DITTOSH_OPERATOR_BIG_PEER",
];
const TOKEN = "operator-token-abc";
const BASE = "http://localhost:8080/namespace/ditto/bigPeer/retail/app";

let outSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;
let savedEnv: Record<string, string | undefined>;
let savedCwd: string;
let workDir: string;

beforeEach(async () => {
  outSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  process.exitCode = undefined;
  savedEnv = Object.fromEntries(ENV_VARS.map((k) => [k, process.env[k]]));
  for (const k of ENV_VARS) delete process.env[k];
  const { tmpDataDir } = await import("../helpers/credentials.js");
  workDir = tmpDataDir("dittosh-cli-operator-");
  savedCwd = process.cwd();
  process.chdir(workDir);
  process.env.DITTOSH_OPERATOR_TOKEN = TOKEN;
  process.env.DITTOSH_OPERATOR_BIG_PEER = "retail";
});

afterEach(async () => {
  outSpy.mockRestore();
  errSpy.mockRestore();
  process.exitCode = undefined;
  process.chdir(savedCwd);
  const { rmrf } = await import("../helpers/credentials.js");
  rmrf(workDir);
  for (const k of ENV_VARS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

const stdout = () => outSpy.mock.calls.flat().join("\n");
const stderr = () => errSpy.mock.calls.flat().join("\n");

interface Reply {
  status?: number;
  body?: unknown;
  text?: string;
}
interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: unknown;
}

function mockFetch(handler: (method: string, url: string, body: unknown) => Reply) {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, url, headers: init.headers, body });
    const r = handler(init.method, url, body);
    return {
      status: r.status ?? 200,
      statusText: "",
      headers: { get: () => null },
      text: async () => r.text ?? (r.body === undefined ? "" : JSON.stringify(r.body)),
    };
  };
  return { calls, fetchImpl };
}

function buildProgram(handler: (method: string, url: string, body: unknown) => Reply = () => ({})) {
  const { calls, fetchImpl } = mockFetch(handler);
  const program = new Command();
  program.exitOverride();
  program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
  registerOperatorGroup(program.command("operator"), { fetchImpl });
  return { program, calls };
}

async function run(program: Command, args: string[]) {
  try {
    await program.parseAsync(["node", "dittosh", "operator", ...args]);
  } catch (err) {
    if (err instanceof Error && "exitCode" in err) {
      process.exitCode = (err as { exitCode: number }).exitCode === 0 ? 0 : 2;
    } else throw err;
  }
}

const APP = { name: "shop", appId: "11111111-2222-3333-4444-555555555555", authProviders: null };
const PERM = {
  remoteQuery: false,
  read: { everything: true, queriesByCollection: {} },
  write: { everything: false, queriesByCollection: {} },
};
const KEY = { name: "k1", expiresAt: "2027-01-01T00:00:00Z", permissions: PERM, description: null };
const list = (data: unknown[]) => ({
  body: { meta: { page: 1, size: data.length, totalPages: 1 }, data },
});

describe("operator config through the CLI", () => {
  it("missing token → exit 3, nothing sent", async () => {
    delete process.env.DITTOSH_OPERATOR_TOKEN;
    const { program, calls } = buildProgram();
    await run(program, ["apps", "list"]);
    expect(process.exitCode).toBe(3);
    expect(calls).toHaveLength(0);
    expect(stderr()).toContain("No operator token");
  });

  it("flags override env; the bearer is the token; names are path-encoded", async () => {
    const { program, calls } = buildProgram(() => list([APP]));
    await run(program, [
      "apps",
      "list",
      "--operator-url",
      "https://op.example/",
      "--namespace",
      "prod",
      "--big-peer",
      "bp1",
      "--operator-token",
      "flag-token-value",
    ]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(calls[0]!.url).toBe("https://op.example/namespace/prod/bigPeer/bp1/app");
    expect(calls[0]!.headers.Authorization).toBe("Bearer flag-token-value");
  });

  it("a bad --timeout is a usage error", async () => {
    const { program, calls } = buildProgram();
    await run(program, ["apps", "list", "--timeout", "0"]);
    expect(process.exitCode).toBe(2);
    expect(calls).toHaveLength(0);
  });
});

describe("operator doctor", () => {
  it("all green: lists the apps; token source and expiry shown, never the value", async () => {
    const exp = Math.floor(new Date("2026-12-17T14:00:00Z").getTime() / 1000);
    const jwt = `e30.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.sig`;
    const { fetchImpl } = mockFetch(() => list([APP]));
    const checks = await collectOperatorDoctorChecks({
      operatorToken: jwt,
      bigPeer: "retail",
      env: {},
      cwd: workDir,
      now: new Date("2026-12-17T12:00:00Z"),
      fetchImpl,
    });
    expect(checks.map((c) => c.ok)).toEqual([true, true, true]);
    expect(checks[0]!.detail).toContain(
      "token set (flag), expires 2026-12-17T14:00:00.000Z (in 2 h)",
    );
    expect(checks[0]!.detail).toContain("namespace ditto (default)");
    expect(checks[0]!.detail).not.toContain(jwt);
    expect(checks[2]!.detail).toContain("1 app on ditto/retail (shop)");
  });

  it("zero apps still passes but says to check --big-peer; non-JWT token", async () => {
    const { fetchImpl } = mockFetch(() => list([]));
    const checks = await collectOperatorDoctorChecks({ env: process.env, cwd: workDir, fetchImpl });
    expect(checks[0]!.detail).toContain("expiry unknown (not a JWT)");
    expect(checks[2]!.detail).toContain("check --big-peer");
    expect(checks.every((c) => c.ok)).toBe(true);
  });

  it("401 → auth ✗ with the audience hint; unreachable → connection ✗ with the port-forward hint", async () => {
    const unauth = mockFetch(() => ({
      status: 401,
      text: "Authentication failed: Token not authenticated",
    }));
    const a = await collectOperatorDoctorChecks({
      env: process.env,
      cwd: workDir,
      fetchImpl: unauth.fetchImpl,
    });
    expect(a.map((c) => c.ok)).toEqual([true, true, false]);
    expect(a[2]!.detail).toContain("--audience=portal-self-managed");

    const down: FetchLike = async () => {
      throw Object.assign(new TypeError("fetch failed"), {
        cause: new Error("connect ECONNREFUSED"),
      });
    };
    const d = await collectOperatorDoctorChecks({
      env: process.env,
      cwd: workDir,
      fetchImpl: down,
    });
    expect(d.map((c) => c.ok)).toEqual([true, false, false]);
    expect(d[1]!.detail).toContain("port-forward svc/ditto-operator");
  });

  it("no config → config ✗ and skips; the command exits 3", async () => {
    delete process.env.DITTOSH_OPERATOR_BIG_PEER;
    const checks = await collectOperatorDoctorChecks({ env: process.env, cwd: workDir });
    expect(checks.map((c) => c.detail.startsWith("skipped"))).toEqual([false, true, true]);
    const { program } = buildProgram();
    await run(program, ["doctor"]);
    expect(process.exitCode).toBe(3);
    expect(stdout()).toContain("✗ config");
  });

  it("the command prints ✓ lines and exits 0", async () => {
    const { program } = buildProgram(() => list([APP]));
    await run(program, ["doctor"]);
    expect(process.exitCode).toBe(0);
    expect(stdout()).toContain("✓ auth");
  });
});

describe("operator apps", () => {
  it("list → rows (JSON when piped); get/create print the object", async () => {
    const { program, calls } = buildProgram((m) => (m === "GET" ? list([APP]) : { body: APP }));
    await run(program, ["apps", "list"]);
    expect(JSON.parse(stdout())).toEqual([APP]);
    outSpy.mockClear();
    await run(program, ["apps", "get", "shop"]);
    expect(calls.at(-1)!.url).toBe(`${BASE}/shop`);
    outSpy.mockClear();
    await run(program, ["apps", "create", "shop", "--app-id", APP.appId.toUpperCase()]);
    expect(calls.at(-1)!.method).toBe("POST");
    expect(calls.at(-1)!.url).toBe(BASE);
    expect(calls.at(-1)!.body).toEqual({ name: "shop", appId: APP.appId });
    expect(JSON.parse(stdout())).toEqual(APP);
  });

  it("create with --auth-providers @file, or --body", async () => {
    const file = path.join(workDir, "p.json");
    fs.writeFileSync(
      file,
      JSON.stringify({ hook: { tokenWebhook: { url: "https://a.example/d" } } }),
    );
    const { program, calls } = buildProgram(() => ({ body: APP }));
    await run(program, ["apps", "create", "shop", "--auth-providers", `@${file}`]);
    expect(calls.at(-1)!.body).toEqual({
      name: "shop",
      authProviders: { hook: { tokenWebhook: { url: "https://a.example/d" } } },
    });
    await run(program, ["apps", "create", "--body", '{"name":"shop2","authProviders":null}']);
    expect(calls.at(-1)!.body).toEqual({ name: "shop2", authProviders: null });
  });

  it("update is PATCH, replace is PUT", async () => {
    const { program, calls } = buildProgram(() => ({ body: APP }));
    const providers = '{"h":{"tokenWebhook":{"url":"https://a.example"}}}';
    await run(program, ["apps", "update", "shop", "--auth-providers", providers]);
    await run(program, ["apps", "replace", "shop", "--auth-providers", providers]);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `PATCH ${BASE}/shop`,
      `PUT ${BASE}/shop`,
    ]);
    expect(calls[0]!.body).toEqual({ authProviders: JSON.parse(providers) });
  });

  it("the 0.18.x update bug gets a short message and the hint (exit 1)", async () => {
    const { program } = buildProgram(() => ({
      status: 500,
      text:
        "failed api call for resource ditto.live/v1alpha1/BigPeerApp - ApiError: metadata.managedFields must be nil: BadRequest " +
        '(Status { status: Some(Failure), code: 400, message: "metadata.managedFields must be nil" })',
    }));
    await run(program, [
      "apps",
      "update",
      "shop",
      "--auth-providers",
      '{"h":{"tokenWebhook":{"url":"https://a"}}}',
    ]);
    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain("must be nil: BadRequest — this operator version cannot update");
    expect(stderr()).not.toContain("Status {");
  });

  it("an existing name on create gets the 'already exists' hint", async () => {
    const { program } = buildProgram(() => ({
      status: 500,
      text: 'ApiError: spec.appId: Invalid value: "x": appId is immutable: Invalid',
    }));
    await run(program, ["apps", "create", "shop"]);
    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain("a resource with this name already exists");
  });

  it("delete confirms; -y deletes", async () => {
    const { program, calls } = buildProgram(() => ({}));
    await run(program, ["apps", "delete", "shop"]);
    expect(process.exitCode).toBe(2);
    expect(calls).toHaveLength(0);
    process.exitCode = undefined;
    await run(program, ["apps", "delete", "shop", "-y"]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(calls[0]!.method).toBe("DELETE");
    expect(stderr()).toContain('App "shop" deleted');
  });

  it.each([
    [["apps", "get", "Shop"], /<app> "Shop" is not a valid name/],
    [["apps", "create"], /pass the app name, or --body/],
    [["apps", "create", "shop", "--app-id", "nope"], /--app-id must be a UUID/],
    [["apps", "create", "shop", "--body", "{}"], /--body replaces/],
    [["apps", "create", "--body", "[]"], /--body must be a JSON object/],
    [["apps", "create", "--body", '{"name":"X"}'], /--body name/],
    [
      ["apps", "create", "--body", '{"name":"x","authProviders":{"a":{}}}'],
      /--body authProviders\.a/,
    ],
    [["apps", "update", "shop", "--auth-providers", '{"h":{"type":"webhookUrl"}}'], /tokenWebhook/],
    [["apps", "update", "shop"], /.*/],
    [["apps", "list", "--format", "yaml"], /format/i],
  ])("usage error, nothing sent: %j", async (args, msg) => {
    const { program, calls } = buildProgram(() => ({ body: APP }));
    await run(program, args);
    expect(process.exitCode).toBe(2);
    expect(calls).toHaveLength(0);
    expect(stderr()).toMatch(msg);
  });

  it("404 text → exit 1; 401 → exit 3", async () => {
    const nf = buildProgram(() => ({ status: 404, text: "app not found" }));
    await run(nf.program, ["apps", "get", "nope"]);
    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain("HTTP 404 from the Ditto Operator: app not found");
    process.exitCode = undefined;
    const ua = buildProgram(() => ({ status: 401, text: "Missing authorization token" }));
    await run(ua.program, ["apps", "list"]);
    expect(process.exitCode).toBe(3);
  });

  it("a 2xx list that is not {data: [...]} fails closed", async () => {
    const { program } = buildProgram(() => ({ text: "<html>login</html>" }));
    await run(program, ["apps", "list"]);
    expect(process.exitCode).toBe(1);
    expect(stderr()).toMatch(/Invalid response from the Ditto Operator \(expected a list of apps/);
  });
});

describe("operator api-keys", () => {
  const RAW = "abcdefghij.0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN";

  it("create prints the key alone; defaults read all, write none, 90 days", async () => {
    const { program, calls } = buildProgram(() => ({ text: RAW }));
    await run(program, ["api-keys", "create", "shop", "k1", "--description", "ci"]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(stdout()).toBe(RAW);
    expect(stderr()).toContain('API key "k1" created');
    expect(stderr()).toContain("shown once");
    expect(stderr()).not.toContain(RAW);
    const body = calls[0]!.body as { expiresAt: string };
    expect(calls[0]!.url).toBe(`${BASE}/shop/apiKey`);
    expect(body).toMatchObject({ name: "k1", permissions: PERM, description: "ci" });
    const days = (Date.parse(body.expiresAt) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(89.9);
    expect(days).toBeLessThan(90.1);
  });

  it("--server-env prints .env lines with the app's ID (GET app first)", async () => {
    const { program, calls } = buildProgram((m) =>
      m === "GET" ? { body: APP } : { text: `"${RAW}"` },
    );
    await run(program, ["api-keys", "create", "shop", "k1", "--write", "all", "--server-env"]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(stdout()).toBe(
      `DITTOSH_SERVER_URL=http://localhost:8081/${APP.appId}\nDITTOSH_SERVER_API_KEY=${RAW}`,
    );
    expect(calls.map((c) => c.method)).toEqual(["GET", "POST"]);
    expect((calls[1]!.body as { permissions: typeof PERM }).permissions.write.everything).toBe(
      true,
    );
  });

  it("--server-env <base> and a bad base", async () => {
    const { program } = buildProgram((m) => (m === "GET" ? { body: APP } : { text: RAW }));
    await run(program, ["api-keys", "create", "shop", "k1", "--server-env", "https://bp.example/"]);
    expect(stdout()).toContain(`DITTOSH_SERVER_URL=https://bp.example/${APP.appId}`);
    process.exitCode = undefined;
    const b = buildProgram(() => ({ text: RAW }));
    await run(b.program, ["api-keys", "create", "shop", "k1", "--server-env", "http://bp.example"]);
    expect(process.exitCode).toBe(2);
    expect(b.calls).toHaveLength(0);
    expect(stderr()).toContain("--server-env: Refusing cleartext");
  });

  it("--server-env with an app that has no appId → exit 2, no key created", async () => {
    const { program, calls } = buildProgram(() => ({ body: { name: "shop" } }));
    await run(program, ["api-keys", "create", "shop", "k1", "--server-env"]);
    expect(process.exitCode).toBe(2);
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
  });

  it("--body sends the ApiKey as given", async () => {
    const { program, calls } = buildProgram(() => ({ text: RAW }));
    await run(program, ["api-keys", "create", "shop", "--body", JSON.stringify(KEY)]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(calls[0]!.body).toEqual(KEY);
  });

  it("a key response that is not a bare key fails closed", async () => {
    const { program } = buildProgram(() => ({ text: "<html>sso</html>" }));
    await run(program, ["api-keys", "create", "shop", "k1"]);
    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain("expected the new API key as text");
    expect(stdout()).toBe("");
  });

  it("list, get, delete", async () => {
    const { program, calls } = buildProgram((m, url) =>
      m === "GET" && url.endsWith("/apiKey") ? list([KEY]) : m === "GET" ? { body: KEY } : {},
    );
    await run(program, ["api-keys", "list", "shop"]);
    expect(JSON.parse(stdout())).toEqual([KEY]);
    outSpy.mockClear();
    await run(program, ["api-keys", "get", "shop", "k1"]);
    expect(JSON.parse(stdout())).toEqual(KEY);
    await run(program, ["api-keys", "delete", "shop", "k1", "-y"]);
    expect(calls.at(-1)!.method).toBe("DELETE");
    expect(calls.at(-1)!.url).toBe(`${BASE}/shop/apiKey/k1`);
    expect(stderr()).toContain(
      'API key "k1" deleted (the server may still accept it for about 30 s',
    );
  });

  it.each([
    [["api-keys", "create", "shop"], /pass the key name, or --body/],
    [["api-keys", "create", "shop", "k1", "--expires", "yesterday"], /--expires/],
    [["api-keys", "create", "shop", "k1", "--write", "some"], /--write must be all or none/],
    [["api-keys", "create", "shop", "k1", "--read-query", "orders"], /--read-query expects/],
    [["api-keys", "create", "shop", "k1", "--body", "{}"], /--body replaces/],
    [["api-keys", "create", "shop", "--body", "{}", "--write", "all"], /--body replaces/],
    [["api-keys", "create", "shop", "--body", '{"name":"k"}'], /expiresAt/],
    [["api-keys", "delete", "shop", "k1"], /-y\/--yes/],
    [["api-keys", "list", "shop", "--format", "yaml"], /format/i],
  ])("usage error, nothing sent: %j", async (args, msg) => {
    const { program, calls } = buildProgram(() => ({ text: RAW }));
    await run(program, args);
    expect(process.exitCode).toBe(2);
    expect(calls).toHaveLength(0);
    expect(stderr()).toMatch(msg);
  });
});

describe("operator providers", () => {
  it("add --webhook-url / --anonymous / --body; delete is DELETE", async () => {
    const { program, calls } = buildProgram(() => ({ body: APP }));
    await run(program, [
      "providers",
      "add",
      "shop",
      "hook",
      "--webhook-url",
      "https://a.example/d",
    ]);
    expect(calls[0]!.url).toBe(`${BASE}/shop/provider`);
    expect(calls[0]!.body).toEqual({
      name: "hook",
      config: { tokenWebhook: { url: "https://a.example/d" } },
    });
    await run(program, [
      "providers",
      "add",
      "shop",
      "anon",
      "--anonymous",
      "--shared-token",
      "shared",
      "--session-length",
      "60",
      "--permission",
      JSON.stringify(PERM),
    ]);
    expect(calls[1]!.body).toEqual({
      name: "anon",
      config: { anonymous: { sharedToken: "shared", sessionLength: 60, permission: PERM } },
    });
    await run(program, [
      "providers",
      "add",
      "shop",
      "h2",
      "--body",
      '{"tokenWebhook":{"url":"https://b"}}',
    ]);
    expect(calls[2]!.body).toEqual({ name: "h2", config: { tokenWebhook: { url: "https://b" } } });
    await run(program, ["providers", "delete", "shop", "hook", "-y"]);
    expect(`${calls[3]!.method} ${calls[3]!.url}`).toBe(`DELETE ${BASE}/shop/provider/hook`);
    expect(stderr()).toContain('Provider "hook" removed');
  });

  it.each([
    [["providers", "add", "shop", "h"], /either --webhook-url/],
    [["providers", "add", "shop", " ", "--webhook-url", "https://a"], /<name> must not be empty/],
    [["providers", "add", "shop", "h", "--body", "{}", "--anonymous"], /--body replaces/],
    [
      ["providers", "add", "shop", "h", "--anonymous", "--shared-token", "t", "--permission", "{}"],
      /--permission/,
    ],
    [["providers", "delete", "shop", "h"], /-y\/--yes/],
    [["providers", "delete", "shop", " ", "-y"], /must not be empty/],
  ])("usage error, nothing sent: %j", async (args, msg) => {
    const { program, calls } = buildProgram(() => ({ body: APP }));
    await run(program, args);
    expect(process.exitCode).toBe(2);
    expect(calls).toHaveLength(0);
    expect(stderr()).toMatch(msg);
  });
});

describe("operator replications", () => {
  const REPL = { name: "r1", connections: ["bp2:4040"], queriesByCollection: { cars: ["true"] } };

  it("create, get, update (PATCH), replace (PUT), delete", async () => {
    const { program, calls } = buildProgram(() => ({ body: REPL }));
    await run(program, [
      "replications",
      "create",
      "shop",
      "r1",
      "--connection",
      "bp2:4040",
      "--query",
      "cars=true",
    ]);
    expect(calls[0]!.body).toEqual(REPL);
    expect(calls[0]!.url).toBe(`${BASE}/shop/bigPeerReplication`);
    await run(program, ["replications", "get", "shop", "r1"]);
    await run(program, ["replications", "update", "shop", "r1", "--query", "cars=a = 1"]);
    await run(program, [
      "replications",
      "replace",
      "shop",
      "r1",
      "--body",
      '{"name":"ignored","connections":[]}',
    ]);
    await run(program, ["replications", "delete", "shop", "r1", "-y"]);
    expect(calls.map((c) => c.method)).toEqual(["POST", "GET", "PATCH", "PUT", "DELETE"]);
    expect(calls[2]!.body).toEqual({ queriesByCollection: { cars: ["a = 1"] } });
    expect(calls[3]!.body).toEqual({ connections: [] });
    expect(calls[4]!.url).toBe(`${BASE}/shop/bigPeerReplication/r1`);
  });

  it.each([
    [["replications", "update", "shop", "r1"], /pass --connection and\/or --query/],
    [
      ["replications", "create", "shop", "r1", "--body", "{}", "--query", "c=true"],
      /--body replaces/,
    ],
    [
      ["replications", "create", "shop", "r1", "--connection", "a:1", "--connection", "a:1"],
      /repeat/,
    ],
    [["replications", "delete", "shop", "r1"], /-y\/--yes/],
  ])("usage error, nothing sent: %j", async (args, msg) => {
    const { program, calls } = buildProgram(() => ({ body: REPL }));
    await run(program, args);
    expect(process.exitCode).toBe(2);
    expect(calls).toHaveLength(0);
    expect(stderr()).toMatch(msg);
  });
});

describe("operator data-bridges", () => {
  const BRIDGE = {
    name: "b1",
    bridge: { kafka: { source: [{ collection: "cars", query: "true" }] } },
  };

  it("create (flags / --body), list, get, delete", async () => {
    const { program, calls } = buildProgram((m, url) =>
      m === "GET" && url.endsWith("/dataBridge")
        ? list([BRIDGE])
        : { status: m === "DELETE" ? 204 : 200, body: m === "DELETE" ? undefined : BRIDGE },
    );
    await run(program, ["data-bridges", "create", "shop", "b1", "--source", "cars=true"]);
    expect(calls[0]!.body).toEqual(BRIDGE);
    await run(program, ["data-bridges", "create", "shop", "--body", JSON.stringify(BRIDGE)]);
    expect(calls[1]!.body).toEqual(BRIDGE);
    outSpy.mockClear();
    await run(program, ["data-bridges", "list", "shop"]);
    expect(JSON.parse(stdout())).toEqual([BRIDGE]);
    await run(program, ["data-bridges", "get", "shop", "b1"]);
    await run(program, ["data-bridges", "delete", "shop", "b1", "-y"]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(calls.at(-1)!.url).toBe(`${BASE}/shop/dataBridge/b1`);
    expect(stderr()).toContain('Data bridge "b1" deleted');
  });

  it.each([
    [["data-bridges", "create", "shop"], /pass the bridge name, or --body/],
    [["data-bridges", "create", "shop", "b1", "--body", "{}"], /--body replaces/],
    [["data-bridges", "create", "shop", "--body", "{}", "--partitions", "2"], /--body replaces/],
    [["data-bridges", "create", "shop", "b1", "--partitions", "5000"], /topicPartitions/],
    [["data-bridges", "delete", "shop", "b1"], /-y\/--yes/],
    [["data-bridges", "list", "shop", "--format", "yaml"], /format/i],
  ])("usage error, nothing sent: %j", async (args, msg) => {
    const { program, calls } = buildProgram(() => ({ body: BRIDGE }));
    await run(program, args);
    expect(process.exitCode).toBe(2);
    expect(calls).toHaveLength(0);
    expect(stderr()).toMatch(msg);
  });
});

describe("OperatorClient details", () => {
  it("errorHint and shortenMessage", () => {
    expect(OperatorClient.errorHint(401, undefined, "GET", "/x", "")).toContain(
      "portal-self-managed",
    );
    expect(OperatorClient.errorHint(404, undefined, "GET", "/x", "app not found")).toBeUndefined();
    expect(OperatorClient.errorHint(500, undefined, "PATCH", "/x", "is immutable")).toBeUndefined();
    expect(OperatorClient.shortenMessage("ApiError: x: BadRequest (Status { a: 1 })")).toBe(
      "ApiError: x: BadRequest",
    );
    expect(OperatorClient.shortenMessage("plain")).toBe("plain");
  });

  it("get-style responses fail closed without a name", async () => {
    const { fetchImpl } = mockFetch(() => ({ body: { appId: "x" } }));
    const c = new OperatorClient({
      baseUrl: "http://localhost:8080",
      token: TOKEN,
      namespace: "ns",
      bigPeer: "bp",
      fetchImpl,
    });
    await expect(c.getApp("a")).rejects.toThrow(/expected an app/);
    await expect(c.getReplication("a", "r")).rejects.toThrow(/expected a replication/);
    await expect(c.getDataBridge("a", "b")).rejects.toThrow(/expected a data bridge/);
    await expect(c.getApiKey("a", "k")).rejects.toThrow(/expected an API key/);
  });

  it("the group help documents config and the 0.18.x limitation", () => {
    const { program } = buildProgram();
    const op = program.commands.find((c) => c.name() === "operator")!;
    let help = "";
    op.configureOutput({ writeOut: (s) => (help += s) });
    op.outputHelp();
    expect(help).toContain("--audience=portal-self-managed");
    expect(help).toContain("port-forward svc/ditto-operator 8080:80");
    expect(help).toContain("metadata.managedFields must be nil");
    expect(op.commands.map((c) => c.name())).toEqual([
      "doctor",
      "apps",
      "api-keys",
      "providers",
      "replications",
      "data-bridges",
    ]);
  });
});
