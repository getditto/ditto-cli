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
  }
  if (sub === "apiKey" && req.method === "POST") return text(200, RAW_KEY);
  if (sub === "provider" && name && req.method === "DELETE") {
    return text(404, "app doesn't have configured auth providers");
  }
  if (sub === "provider" && name) {
    res.writeHead(405);
    return res.end();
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
