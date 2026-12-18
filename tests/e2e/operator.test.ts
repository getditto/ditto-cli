import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { execa } from "execa";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { rmrf, tmpDataDir } from "../helpers/credentials.js";

/**
 * e2e for `dittosh operator` against a local mock Ditto Operator (node:http)
 * that answers the way operator 0.18.1 does live: plain-text errors, the raw
 * API key as text/plain, DELETE for providers (POST → 405). Every spawn passes
 * an explicit env (extendEnv: false) and runs from an empty tmp cwd.
 */

const ROOT = path.resolve(import.meta.dirname, "../..");
const TSX = path.join(ROOT, "node_modules", "tsx", "dist", "loader.mjs");
const TOKEN = "e2e-operator-token-1";
const RAW_KEY = "abcdefghij.0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLM";
const APP_ID = "11111111-2222-3333-4444-555555555555";

interface Req {
  method: string;
  url: string;
  authorization?: string;
  body: string;
}

let server: http.Server;
let port: number;
let requests: Req[];
let apps: Map<string, { name: string; appId: string; authProviders: null }>;
/** apiKey / bigPeerReplication / dataBridge resources, keyed "<app>/<sub>/<name>". */
let resources: Map<string, Record<string, unknown>>;
const MANAGED_FIELDS_500 =
  "Kubernetes error: ApiError: metadata.managedFields must be nil (Status { code: 500 })";

function respond(req: Req, res: http.ServerResponse) {
  const text = (status: number, body: string) => {
    res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
    res.end(body);
  };
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (!req.authorization) return text(401, "Missing authorization token");
  if (req.authorization !== `Bearer ${TOKEN}`)
    return text(401, "Authentication failed: Token not authenticated");
  const m =
    /^\/namespace\/([^/]+)\/bigPeer\/([^/]+)\/app(?:\/([^/]+))?(?:\/([^/]+))?(?:\/([^/]+))?$/.exec(
      req.url,
    );
  if (!m) return text(404, "");
  const [, , , app, sub, name] = m;
  if (!app) {
    if (req.method === "GET") {
      const data = [...apps.values()];
      return json(200, { meta: { page: 1, size: data.length, totalPages: 1 }, data });
    }
    if (req.method === "POST") {
      const body = JSON.parse(req.body) as { name: string };
      const created = { name: body.name, appId: APP_ID, authProviders: null };
      apps.set(body.name, created);
      return json(200, created);
    }
  }
  const found = apps.get(app!);
  if (!sub) {
    if (!found) return text(404, "app not found");
    if (req.method === "GET") return json(200, found);
    if (req.method === "DELETE") {
      apps.delete(app!);
      res.writeHead(200);
      return res.end();
    }
    // Operators 0.18.1 through 1.0.0-experimental.4 fail every update this way.
    if (req.method === "PATCH" || req.method === "PUT") return text(500, MANAGED_FIELDS_500);
  }
  if (sub === "apiKey" && req.method === "POST") {
    const body = JSON.parse(req.body) as Record<string, unknown>;
    resources.set(`${app}/apiKey/${body.name}`, body);
    return text(200, RAW_KEY);
  }
  if (sub === "provider" && !name && req.method === "POST") {
    if (!found) return text(404, "app not found");
    const body = JSON.parse(req.body) as { name: string; config: unknown };
    return json(200, { ...found, authProviders: { [body.name]: body.config } });
  }
  if (sub === "provider" && name && req.method === "DELETE") {
    return text(404, "app doesn't have configured auth providers");
  }
  if (sub === "provider" && name) {
    res.writeHead(405);
    return res.end();
  }
  if (sub === "apiKey" || sub === "bigPeerReplication" || sub === "dataBridge") {
    const prefix = `${app}/${sub}/`;
    if (!name && req.method === "GET") {
      const data = [...resources].filter(([k]) => k.startsWith(prefix)).map(([, v]) => v);
      return json(200, { meta: { page: 1, size: data.length, totalPages: 1 }, data });
    }
    if (!name && req.method === "POST") {
      const body = JSON.parse(req.body) as Record<string, unknown>;
      const stored = sub === "dataBridge" ? { ...body, status: { topic: "t" } } : body;
      resources.set(prefix + String(body.name), stored);
      return json(sub === "dataBridge" ? 201 : 200, stored);
    }
    const key = prefix + name;
    const r = resources.get(key);
    if (!r) return text(404, `${sub} not found`);
    if (req.method === "GET") return json(200, r);
    if (req.method === "PATCH" || req.method === "PUT") {
      const updated = { ...(req.method === "PATCH" ? r : {}), ...JSON.parse(req.body), name };
      resources.set(key, updated);
      return json(200, updated);
    }
    if (req.method === "DELETE") {
      resources.delete(key);
      res.writeHead(200);
      return res.end();
    }
  }
  return text(404, "not found");
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const captured = {
        method: req.method ?? "",
        url: req.url ?? "",
        authorization: req.headers.authorization,
        body,
      };
      requests.push(captured);
      respond(captured, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  requests = [];
  apps = new Map([["shop", { name: "shop", appId: APP_ID, authProviders: null }]]);
  resources = new Map();
});

function cli(
  args: string[],
  opts: { env?: Record<string, string>; cwd?: string; base?: boolean } = {},
) {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    NO_COLOR: "1",
    DITTOSH_NO_UPDATE_CHECK: "1",
    ...(opts.base === false
      ? {}
      : {
          DITTOSH_OPERATOR_URL: `http://127.0.0.1:${port}`,
          DITTOSH_OPERATOR_TOKEN: TOKEN,
          DITTOSH_OPERATOR_BIG_PEER: "retail",
        }),
    ...opts.env,
  };
  return execa(
    process.execPath,
    ["--import", TSX, path.join(ROOT, "src/cli/index.ts"), "operator", ...args],
    {
      cwd: opts.cwd ?? tmpDataDir("dittosh-e2e-op-cwd-"),
      reject: false,
      env,
      extendEnv: false,
    },
  ) as unknown as Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

describe("e2e: dittosh operator", () => {
  it("doctor: all green against the mock", async () => {
    const r = await cli(["doctor"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("✓ auth — token accepted — 1 app on ditto/retail (shop)");
    expect(r.stdout).not.toContain(TOKEN);
  });

  it("config from a cwd .env; a wrong token → 401 with the audience hint, exit 3", async () => {
    const dir = tmpDataDir("dittosh-e2e-op-env-");
    try {
      fs.writeFileSync(
        path.join(dir, ".env"),
        `DITTOSH_OPERATOR_URL=http://127.0.0.1:${port}\nDITTOSH_OPERATOR_TOKEN=${TOKEN}\nDITTOSH_OPERATOR_BIG_PEER=retail\n`,
      );
      const ok = await cli(["apps", "list"], { base: false, cwd: dir });
      expect(ok.exitCode).toBe(0);
      expect(JSON.parse(ok.stdout)).toEqual([{ name: "shop", appId: APP_ID, authProviders: null }]);
      expect(requests.at(-1)!.url).toBe("/namespace/ditto/bigPeer/retail/app");

      const bad = await cli(["apps", "list"], {
        cwd: dir,
        env: { DITTOSH_OPERATOR_TOKEN: "wrong-token-value" },
      });
      expect(bad.exitCode).toBe(3);
      expect(bad.stderr).toContain("HTTP 401 from the Ditto Operator");
      expect(bad.stderr).toContain("--audience=portal-self-managed");
    } finally {
      rmrf(dir);
    }
  });

  it("no token → exit 3 before any request", async () => {
    const r = await cli(["apps", "list"], {
      base: false,
      env: { DITTOSH_OPERATOR_BIG_PEER: "retail" },
    });
    expect(r.exitCode).toBe(3);
    expect(r.stderr).toContain("No operator token");
    expect(requests).toHaveLength(0);
  });

  it("apps create → get → delete (confirms when piped)", async () => {
    const c = await cli(["apps", "create", "dittosh-e2e"]);
    expect(c.exitCode).toBe(0);
    expect(JSON.parse(c.stdout)).toMatchObject({ name: "dittosh-e2e", appId: APP_ID });
    expect(JSON.parse(requests.at(-1)!.body)).toEqual({ name: "dittosh-e2e" });

    const blocked = await cli(["apps", "delete", "dittosh-e2e"]);
    expect(blocked.exitCode).toBe(2);
    expect(requests.at(-1)!.method).toBe("POST");

    const d = await cli(["apps", "delete", "dittosh-e2e", "-y"]);
    expect(d.exitCode).toBe(0);
    expect(d.stderr).toContain('App "dittosh-e2e" deleted');
    const gone = await cli(["apps", "get", "dittosh-e2e"]);
    expect(gone.exitCode).toBe(1);
    expect(gone.stderr).toContain("app not found");
  });

  it("api-keys create --server-env prints .env lines; the key only on stdout", async () => {
    const r = await cli(["api-keys", "create", "shop", "ci", "--write", "all", "--server-env"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe(
      `DITTOSH_SERVER_URL=http://localhost:8081/${APP_ID}\nDITTOSH_SERVER_API_KEY=${RAW_KEY}`,
    );
    expect(r.stderr).toContain("shown once");
    expect(r.stderr).not.toContain(RAW_KEY);
    const post = requests.at(-1)!;
    expect(post.url).toBe("/namespace/ditto/bigPeer/retail/app/shop/apiKey");
    expect(JSON.parse(post.body)).toMatchObject({
      name: "ci",
      permissions: { read: { everything: true }, write: { everything: true }, remoteQuery: false },
    });
  });

  it("providers delete sends DELETE (the spec's POST is 405)", async () => {
    const r = await cli(["providers", "delete", "shop", "hook", "-y"]);
    expect(r.exitCode).toBe(1);
    expect(requests.at(-1)!.method).toBe("DELETE");
    expect(r.stderr).toContain("app doesn't have configured auth providers");
  });

  it("apps update/replace send PATCH/PUT; the operator's update bug gets its hint", async () => {
    for (const [verb, method] of [
      ["update", "PATCH"],
      ["replace", "PUT"],
    ] as const) {
      const r = await cli([
        "apps",
        verb,
        "shop",
        "--auth-providers",
        '{"hook":{"tokenWebhook":{"url":"http://hook"}}}',
      ]);
      expect(r.exitCode).toBe(1);
      const req = requests.at(-1)!;
      expect(req.method).toBe(method);
      expect(JSON.parse(req.body)).toEqual({
        authProviders: { hook: { tokenWebhook: { url: "http://hook" } } },
      });
      expect(r.stderr).toContain("cannot update an existing resource");
      expect(r.stdout).toBe("");
    }
  });

  it("api-keys create → list → get → delete; the key value is never listed", async () => {
    expect((await cli(["api-keys", "create", "shop", "ci"])).exitCode).toBe(0);
    const l = await cli(["api-keys", "list", "shop", "--format", "json"]);
    expect(l.exitCode).toBe(0);
    expect(JSON.parse(l.stdout)).toEqual([expect.objectContaining({ name: "ci" })]);
    expect(l.stdout).not.toContain(RAW_KEY);
    const g = await cli(["api-keys", "get", "shop", "ci"]);
    expect(g.exitCode).toBe(0);
    expect(JSON.parse(g.stdout)).toMatchObject({ name: "ci" });
    expect(requests.at(-1)!.url).toBe("/namespace/ditto/bigPeer/retail/app/shop/apiKey/ci");

    expect((await cli(["api-keys", "delete", "shop", "ci"])).exitCode).toBe(2);
    expect(requests.at(-1)!.method).toBe("GET");
    const d = await cli(["api-keys", "delete", "shop", "ci", "-y"]);
    expect(d.exitCode).toBe(0);
    expect(requests.at(-1)!.method).toBe("DELETE");
    expect((await cli(["api-keys", "get", "shop", "ci"])).exitCode).toBe(1);
  });

  it("providers add posts {name, config} in the tagged wire form", async () => {
    const r = await cli(["providers", "add", "shop", "hook", "--webhook-url", "http://hook"]);
    expect(r.exitCode).toBe(0);
    const req = requests.at(-1)!;
    expect(req.method).toBe("POST");
    expect(req.url).toBe("/namespace/ditto/bigPeer/retail/app/shop/provider");
    expect(JSON.parse(req.body)).toEqual({
      name: "hook",
      config: { tokenWebhook: { url: "http://hook" } },
    });
    expect(JSON.parse(r.stdout).authProviders).toHaveProperty("hook");
  });

  it("replications create → get → update → replace → delete", async () => {
    const c = await cli([
      "replications",
      "create",
      "shop",
      "to-edge",
      "--connection",
      "bp2.ditto.svc:4040",
      "--query",
      "cars=true",
    ]);
    expect(c.exitCode).toBe(0);
    expect(JSON.parse(requests.at(-1)!.body)).toEqual({
      name: "to-edge",
      connections: ["bp2.ditto.svc:4040"],
      queriesByCollection: { cars: ["true"] },
    });
    const g = await cli(["replications", "get", "shop", "to-edge"]);
    expect(g.exitCode).toBe(0);
    expect(JSON.parse(g.stdout)).toMatchObject({ name: "to-edge" });

    const u = await cli(["replications", "update", "shop", "to-edge", "--query", "bikes=true"]);
    expect(u.exitCode).toBe(0);
    expect(requests.at(-1)!.method).toBe("PATCH");
    const p = await cli([
      "replications",
      "replace",
      "shop",
      "to-edge",
      "--connection",
      "bp3.ditto.svc:4040",
      "--query",
      "cars=true",
    ]);
    expect(p.exitCode).toBe(0);
    expect(requests.at(-1)!.method).toBe("PUT");
    expect(JSON.parse(p.stdout)).toMatchObject({ connections: ["bp3.ditto.svc:4040"] });

    expect((await cli(["replications", "delete", "shop", "to-edge"])).exitCode).toBe(2);
    const d = await cli(["replications", "delete", "shop", "to-edge", "-y"]);
    expect(d.exitCode).toBe(0);
    expect(d.stderr).toContain('Replication "to-edge" deleted');
  });

  it("data-bridges create → list → get → delete; bad --partitions is a usage error", async () => {
    const bad = await cli(["data-bridges", "create", "shop", "orders", "--partitions", "5000"]);
    expect(bad.exitCode).toBe(2);
    expect(requests).toHaveLength(0);

    const c = await cli(["data-bridges", "create", "shop", "orders", "--source", "orders=true"]);
    expect(c.exitCode).toBe(0);
    expect(JSON.parse(requests.at(-1)!.body)).toEqual({
      name: "orders",
      bridge: { kafka: { source: [{ collection: "orders", query: "true" }] } },
    });
    const l = await cli(["data-bridges", "list", "shop", "--format", "json"]);
    expect(l.exitCode).toBe(0);
    expect(JSON.parse(l.stdout)).toEqual([expect.objectContaining({ name: "orders" })]);
    const g = await cli(["data-bridges", "get", "shop", "orders"]);
    expect(g.exitCode).toBe(0);
    expect(JSON.parse(g.stdout).status).toEqual({ topic: "t" });

    expect((await cli(["data-bridges", "delete", "shop", "orders"])).exitCode).toBe(2);
    const d = await cli(["data-bridges", "delete", "shop", "orders", "-y"]);
    expect(d.exitCode).toBe(0);
    expect(requests.at(-1)!.method).toBe("DELETE");
  });

  it("a non-loopback http:// URL is refused (exit 3)", async () => {
    const r = await cli(["apps", "list"], {
      env: { DITTOSH_OPERATOR_URL: "http://operator.example.com" },
    });
    expect(r.exitCode).toBe(3);
    expect(r.stderr).toContain("Refusing cleartext http://");
  });

  it("--operator-token never reaches last-error.json", async () => {
    const cfg = tmpDataDir("dittosh-e2e-op-cfg-");
    try {
      const r = await cli(["apps", "get", "nope", "--operator-token", "flag-operator-token-1"], {
        env: { DITTOSH_CONFIG_DIR: cfg },
      });
      expect(r.exitCode).toBe(3);
      const saved = fs.readFileSync(path.join(cfg, "last-error.json"), "utf8");
      expect(saved).toContain("[redacted]");
      expect(saved).not.toContain("flag-operator-token-1");
    } finally {
      rmrf(cfg);
    }
  });

  it("operator --help documents config, the port-forward, and every subcommand", async () => {
    const r = await cli(["--help"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("kubectl -n ditto port-forward svc/ditto-operator 8080:80");
    for (const sub of ["apps", "api-keys", "providers", "replications", "data-bridges", "doctor"]) {
      expect(r.stdout).toContain(sub);
    }
  });
});
