import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { execa } from "execa";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rmrf, tmpDataDir } from "../helpers/credentials.js";

/**
 * e2e for `dittosh server` against a local mock Ditto Server (node:http).
 * The spawned CLI is the real entrypoint; only the network is fake.
 *
 * Env hygiene: tests/setup/env.ts loads the repo .env (which may contain REAL
 * portal credentials) into this process, and execa inherits by default. Every
 * spawn below therefore passes an explicit env — either overriding
 * DITTOSH_SERVER_* at the mock, or extending nothing (missing-config tests
 * also run from an empty tmp cwd so no .env is found).
 */

const ROOT = path.resolve(import.meta.dirname, "../..");
const TSX = path.join(ROOT, "node_modules", "tsx", "dist", "loader.mjs");

interface CapturedRequest {
  method: string;
  url: string;
  authorization?: string;
  txnId?: string;
  body: string;
}

let server: http.Server;
let port: number;
let requests: CapturedRequest[];
/** Per-test response override; default: empty successful execute response. */
let responder: (req: CapturedRequest, res: http.ServerResponse) => void;

function defaultResponder(req: CapturedRequest, res: http.ServerResponse) {
  if (req.url.includes("/store/execute")) {
    const statement = (JSON.parse(req.body) as { statement: string }).statement;
    if (statement.startsWith("BROKEN")) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          queryType: "unknown",
          items: [],
          mutatedDocumentIds: [],
          error: { description: "syntax error near BROKEN" },
          warnings: [],
          totalWarningsCount: 0,
        }),
      );
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        transactionId: 42,
        queryType: "select",
        items: [{ _id: "c1", name: "Ada" }],
        mutatedDocumentIds: [],
        warnings: [],
        totalWarningsCount: 0,
      }),
    );
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({}));
}

beforeAll(async () => {
  requests = [];
  responder = defaultResponder;
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const captured: CapturedRequest = {
        method: req.method ?? "",
        url: req.url ?? "",
        authorization: req.headers.authorization,
        txnId: req.headers["x-ditto-txn-id"] as string | undefined,
        body,
      };
      requests.push(captured);
      responder(captured, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function cli(
  args: string[],
  opts: { env?: Record<string, string>; cwd?: string; input?: string; extend?: boolean } = {},
) {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    NO_COLOR: "1",
    DITTOSH_NO_UPDATE_CHECK: "1",
    ...(opts.extend === false
      ? {}
      : {
          DITTOSH_SERVER_URL: `http://127.0.0.1:${port}/app-id`,
          DITTOSH_SERVER_API_KEY: "e2e-key",
        }),
    ...opts.env,
  };
  // Default cwd is a fresh tmpdir, NOT the repo root — the repo .env may hold
  // real portal credentials and the spawned process would read them via the
  // cwd-.env fallback (env vars set below always win over it anyway).
  return execa(process.execPath, ["--import", TSX, path.join(ROOT, "src/cli/index.ts"), ...args], {
    cwd: opts.cwd ?? tmpDataDir("dittosh-e2e-cwd-"),
    reject: false,
    env,
    extendEnv: false,
    input: opts.input,
  }) as unknown as Promise<RunResult>;
}

describe("e2e: dittosh server execute", () => {
  it("runs a SELECT against the mock server — JSON on stdout, auth header sent", async () => {
    const r = await cli(["server", "execute", "SELECT * FROM customers LIMIT 1"]);
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual([{ _id: "c1", name: "Ada" }]);
    const req = requests.at(-1)!;
    expect(req.url).toBe("/app-id/api/v5/store/execute");
    expect(req.authorization).toBe("Bearer e2e-key");
    expect(JSON.parse(req.body)).toEqual({ statement: "SELECT * FROM customers LIMIT 1" });
  });

  it("sends X-DITTO-TXN-ID when --txn-id is passed", async () => {
    const r = await cli(["server", "execute", "SELECT 1", "--txn-id", "17"]);
    expect(r.exitCode).toBe(0);
    expect(requests.at(-1)!.txnId).toBe("17");
  });

  it("uses v4 when --api-version v4", async () => {
    const r = await cli(["server", "execute", "SELECT 1", "--api-version", "v4"]);
    expect(r.exitCode).toBe(0);
    expect(requests.at(-1)!.url).toContain("/api/v4/store/execute");
  });

  it("DQL error from the server → exit 1, error on stderr, stdout clean", async () => {
    const r = await cli(["server", "execute", "BROKEN"]);
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("syntax error near BROKEN");
    expect(r.stdout).toBe("");
  });

  it("HTTP 401 → exit 3", async () => {
    const prev = responder;
    responder = (_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "invalid API key" }));
    };
    try {
      const r = await cli(["server", "execute", "SELECT 1"]);
      expect(r.exitCode).toBe(3);
      expect(r.stderr).toContain("invalid API key");
      expect(r.stdout).toBe("");
    } finally {
      responder = prev;
    }
  });

  it("unreachable server → exit 3 with a connection error", async () => {
    const r = await cli(["server", "execute", "SELECT 1"], {
      env: { DITTOSH_SERVER_URL: "http://127.0.0.1:1/app", DITTOSH_SERVER_API_KEY: "k" },
    });
    expect(r.exitCode).toBe(3);
    expect(r.stderr).toContain("Cannot reach");
  });

  it("piped stdin batch runs one call per statement", async () => {
    const before = requests.length;
    const r = await cli(["server", "execute"], { input: "SELECT 1;\nSELECT 2;\n" });
    expect(r.exitCode).toBe(0);
    expect(requests.length - before).toBe(2);
    expect(r.stderr).toContain("2 ok, 0 failed (of 2)");
  });

  it("usage error: statement + -e together → exit 2, no request", async () => {
    const before = requests.length;
    const r = await cli(["server", "execute", "SELECT 1", "-e", "SELECT 2"]);
    expect(r.exitCode).toBe(2);
    expect(requests.length).toBe(before);
  });
});

describe("e2e: dittosh server config resolution", () => {
  it("missing URL/key → exit 3 with guidance (empty cwd, scrubbed env)", async () => {
    const cwd = tmpDataDir("dittosh-e2e-nocfg-");
    try {
      const r = await cli(["server", "execute", "SELECT 1"], { cwd, extend: false });
      expect(r.exitCode).toBe(3);
      expect(r.stderr).toContain("DITTOSH_SERVER_URL");
      expect(r.stderr).toContain("--url");
    } finally {
      rmrf(cwd);
    }
  });

  it(".env in the cwd provides config", async () => {
    const fs = await import("node:fs");
    const cwd = tmpDataDir("dittosh-e2e-dotenv-");
    try {
      fs.writeFileSync(
        path.join(cwd, ".env"),
        `DITTOSH_SERVER_URL=http://127.0.0.1:${port}/from-dotenv\nDITTOSH_SERVER_API_KEY=dotenv-key\n`,
      );
      const r = await cli(["server", "execute", "SELECT 1"], { cwd, extend: false });
      expect(r.exitCode).toBe(0);
      const req = requests.at(-1)!;
      expect(req.url).toBe("/from-dotenv/api/v5/store/execute");
      expect(req.authorization).toBe("Bearer dotenv-key");
    } finally {
      rmrf(cwd);
    }
  });

  it("--url/--api-key flags beat everything", async () => {
    const r = await cli(
      [
        "server",
        "execute",
        "SELECT 1",
        "--url",
        `http://127.0.0.1:${port}/flag-app`,
        "--api-key",
        "flag-key",
      ],
      { extend: false },
    );
    expect(r.exitCode).toBe(0);
    expect(requests.at(-1)!.url).toBe("/flag-app/api/v5/store/execute");
    expect(requests.at(-1)!.authorization).toBe("Bearer flag-key");
  });

  it("bad URL → exit 3 with a clear message", async () => {
    const r = await cli(
      ["server", "execute", "SELECT 1", "--url", "ht tp://bad", "--api-key", "k"],
      {
        extend: false,
      },
    );
    expect(r.exitCode).toBe(3);
    expect(r.stderr).toContain("Invalid server URL");
  });

  it("a failed call never saves --api-key to last-error.json (doctor --report input)", async () => {
    const cfg = tmpDataDir("dittosh-e2e-cfg-");
    try {
      const r = await cli(
        [
          "server",
          "execute",
          "BROKEN statement",
          "--url",
          `http://127.0.0.1:${port}/flag-app`,
          "--api-key",
          "flag-secret-key-123",
        ],
        { extend: false, env: { DITTOSH_CONFIG_DIR: cfg } },
      );
      expect(r.exitCode).toBe(1);
      const saved = fs.readFileSync(path.join(cfg, "last-error.json"), "utf8");
      expect(saved).toContain("[redacted]");
      expect(saved).not.toContain("flag-secret-key-123");
    } finally {
      rmrf(cfg);
    }
  });
});

describe("e2e: dittosh server help documents itself", () => {
  it("group help lists commands and the config story", async () => {
    const r = await cli(["server", "--help"], { extend: false });
    expect(r.exitCode).toBe(0);
    for (const needle of [
      "execute",
      "remote-execute",
      "attachment",
      "roles",
      "users",
      "webhook-secrets",
      "revocations",
      "doctor",
      "DITTOSH_SERVER_URL",
      "DITTOSH_SERVER_API_KEY",
    ]) {
      expect(r.stdout).toContain(needle);
    }
  });

  it("execute --help documents the request body and examples", async () => {
    const r = await cli(["server", "execute", "--help"], { extend: false });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("store/execute");
    expect(r.stdout).toContain("statement");
    expect(r.stdout).toContain("args");
    expect(r.stdout).toContain("--api-version");
  });

  it("roles create --help documents the permissions shape", async () => {
    const r = await cli(["server", "roles", "create", "--help"], { extend: false });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("collection_permissions");
    expect(r.stdout).toContain("read_only");
  });

  it("remote-execute without SYNC CONTEXT → exit 2 with guidance", async () => {
    const r = await cli(["server", "remote-execute", "SELECT 1"]);
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toContain("SYNC CONTEXT");
  });
});

describe("e2e: dittosh server admin commands against the mock", () => {
  it("roles list renders rows", async () => {
    const prev = responder;
    responder = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          roles: {
            staff: [
              {
                _id: { name: "staff", version: "v1" },
                roles_version: "v1-preview",
                description: "Store staff",
                collection_permissions: "read_only",
                grant_remote_query: false,
              },
            ],
          },
        }),
      );
    };
    try {
      const r = await cli(["server", "roles", "list"]);
      expect(r.exitCode).toBe(0);
      const rows = JSON.parse(r.stdout);
      expect(rows).toEqual([
        {
          name: "staff",
          version: "v1",
          description: "Store staff",
          collection_permissions: "read_only",
          grant_remote_query: false,
        },
      ]);
    } finally {
      responder = prev;
    }
  });

  it("attachment get refuses binary on a TTY… (piped here) writes bytes to stdout", async () => {
    const prev = responder;
    responder = (_req, res) => {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    };
    try {
      const r = await execa(
        process.execPath,
        [
          "--import",
          TSX,
          path.join(ROOT, "src/cli/index.ts"),
          "server",
          "attachment",
          "get",
          "att-1",
        ],
        {
          cwd: ROOT,
          reject: false,
          encoding: "buffer",
          env: {
            PATH: process.env.PATH ?? "",
            HOME: process.env.HOME ?? "",
            NO_COLOR: "1",
            DITTOSH_NO_UPDATE_CHECK: "1",
            DITTOSH_SERVER_URL: `http://127.0.0.1:${port}/app-id`,
            DITTOSH_SERVER_API_KEY: "e2e-key",
          },
          extendEnv: false,
        },
      );
      expect(r.exitCode).toBe(0);
      expect(Buffer.from(r.stdout as unknown as Uint8Array).subarray(0, 4)).toEqual(
        Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      );
    } finally {
      responder = prev;
    }
  });
});

describe("e2e: dittosh server doctor", () => {
  it("all checks green against the mock", async () => {
    const r = await cli(["server", "doctor"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("✓ config");
    expect(r.stdout).toContain("✓ connection");
    expect(r.stdout).toContain("✓ auth");
    expect(requests.at(-1)!.url).toBe("/app-id/api/v5/store/execute");
    expect(JSON.parse(requests.at(-1)!.body)).toEqual({
      statement: "SELECT * FROM system:collections LIMIT 1",
    });
  });

  it("401 → exit 3, auth fails", async () => {
    const prev = responder;
    responder = (_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "unauthorized" }));
    };
    try {
      const r = await cli(["server", "doctor"]);
      expect(r.exitCode).toBe(3);
      expect(r.stdout).toContain("✗ auth");
    } finally {
      responder = prev;
    }
  });
});

describe("e2e: dittosh server RBAC + webhook writes against the mock", () => {
  it("roles create → delete round trip", async () => {
    const prev = responder;
    responder = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({}));
    };
    try {
      const c = await cli([
        "server",
        "roles",
        "create",
        "staff",
        "--description",
        "Store staff",
        "--permissions",
        "read_only",
      ]);
      expect(c.exitCode).toBe(0);
      const createReq = requests.at(-1)!;
      expect(createReq.method).toBe("POST");
      expect(JSON.parse(createReq.body)).toEqual({
        name: "staff",
        doc: {
          roles_version: "v1-preview",
          description: "Store staff",
          collection_permissions: "read_only",
          grant_remote_query: false,
        },
      });

      const d = await cli(["server", "roles", "delete", "staff", "-y"]);
      expect(d.exitCode).toBe(0);
      expect(requests.at(-1)!.method).toBe("DELETE");
      expect(requests.at(-1)!.url).toBe("/app-id/api/v4/auth/roles/staff");
    } finally {
      responder = prev;
    }
  });

  it("users list / set-roles / delete", async () => {
    const prev = responder;
    responder = (req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url.includes("/auth/users") && req.method === "GET") {
        res.end(
          JSON.stringify({
            users: [{ userId: "auth0|1", roles: ["staff"], identityVersion: "v1" }],
            hasMore: false,
          }),
        );
      } else if (req.method === "PATCH") {
        res.end(JSON.stringify({ identityVersion: "v2", transactionId: 12 }));
      } else {
        res.end(JSON.stringify({}));
      }
    };
    try {
      const l = await cli(["server", "users", "list"]);
      expect(l.exitCode).toBe(0);
      expect(JSON.parse(l.stdout)).toEqual([
        { userId: "auth0|1", roles: ["staff"], identityVersion: "v1" },
      ]);

      const s = await cli(["server", "users", "set-roles", "auth0|1", "staff", "ops"]);
      expect(s.exitCode).toBe(0);
      expect(JSON.parse(requests.at(-1)!.body)).toEqual({ roles: ["staff", "ops"] });
      expect(JSON.parse(s.stdout).transactionId).toBe(12);

      const d = await cli(["server", "users", "delete", "auth0|1", "-y"]);
      expect(d.exitCode).toBe(0);
      expect(requests.at(-1)!.method).toBe("DELETE");
    } finally {
      responder = prev;
    }
  });

  it("webhook-secrets list → create → rotate → delete against the mock", async () => {
    const existing = { secret: "s1", notBefore: "a", notAfter: "b" };
    const prev = responder;
    responder = (req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.method === "GET") {
        res.end(JSON.stringify({ secret: [existing] }));
      } else if (req.method === "POST") {
        res.end(JSON.stringify({ secret: "created-secret", notBefore: "x", notAfter: "y" }));
      } else if (req.method === "PATCH") {
        res.end(JSON.stringify({ secret: "rotated-secret", notBefore: "x", notAfter: "z" }));
      } else {
        res.end(JSON.stringify({}));
      }
    };
    try {
      const l = await cli(["server", "webhook-secrets", "list", "--provider", "p1"]);
      expect(l.exitCode).toBe(0);
      expect(JSON.parse(l.stdout)[0].secret).toBe("s1");

      const c = await cli([
        "server",
        "webhook-secrets",
        "create",
        "--provider",
        "p1",
        "--not-after",
        "2027-01-01T00:00:00Z",
      ]);
      expect(c.exitCode).toBe(0);
      expect(JSON.parse(c.stdout).secret).toBe("created-secret");

      const ro = await cli([
        "server",
        "webhook-secrets",
        "rotate",
        "--provider",
        "p1",
        "--secret",
        "s1",
        "--not-after",
        "2027-06-01T00:00:00Z",
      ]);
      expect(ro.exitCode).toBe(0);
      expect(JSON.parse(ro.stdout).secret).toBe("rotated-secret");
      const patch = requests.at(-1)!;
      expect(JSON.parse(patch.body).rotate).toEqual(existing);

      const d = await cli([
        "server",
        "webhook-secrets",
        "delete",
        "--provider",
        "p1",
        "--secret",
        "s1",
        "-y",
      ]);
      expect(d.exitCode).toBe(0);
      const del = requests.at(-1)!;
      expect(del.method).toBe("DELETE");
      expect(JSON.parse(del.body)).toEqual({ provider: "p1", ...existing });
    } finally {
      responder = prev;
    }
  });

  it("attachment upload posts multipart and prints {id, len}", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dittosh-e2e-att-"));
    const file = path.join(dir, "blob.bin");
    fs.writeFileSync(file, Buffer.from([1, 2, 3, 4]));
    const prev = responder;
    responder = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "att-9", len: 4 }));
    };
    try {
      const r = await cli(["server", "attachment", "upload", file]);
      expect(r.exitCode).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual({ id: "att-9", len: 4 });
      expect(requests.at(-1)!.url).toBe("/app-id/api/v5/attachments/upload");
      const v4 = await cli(["server", "attachment", "upload", file, "--api-version", "v4"]);
      expect(v4.exitCode).toBe(0);
      expect(requests.at(-1)!.url).toBe("/app-id/api/v4/attachments/upload");
    } finally {
      responder = prev;
      rmrf(dir);
    }
  });

  it("remote-execute happy path renders the per-peer envelope", async () => {
    const prev = responder;
    responder = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          result: [{ peer: { peerKeyString: "pk1" }, elapsedMilliseconds: 5, items: [{ a: 1 }] }],
        }),
      );
    };
    try {
      const r = await cli([
        "server",
        "remote-execute",
        "SYNC CONTEXT ( PEERS WHERE peerKeyString = 'pk1' ) SELECT * FROM cars LIMIT 5",
      ]);
      expect(r.exitCode).toBe(0);
      const parsed = JSON.parse(r.stdout);
      expect(parsed[0].peer.peerKeyString).toBe("pk1");
      expect(parsed[0].items).toEqual([{ a: 1 }]);
      expect(requests.at(-1)!.url).toBe("/app-id/api/v5/sync/remote_execute");
    } finally {
      responder = prev;
    }
  });
});

describe("e2e: dittosh server Phase A (revocations, attachment --wait, --not-before)", () => {
  it("revocations create -y → list, against the mock", async () => {
    const rev = {
      _id: "019502ab-7c3e-7abc-8def-1234567890ab",
      filter: "userID == 'alice'",
      reason: "Employee offboarded",
      createdAt: "2025-01-15T10:00:00Z",
    };
    const prev = responder;
    responder = (req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.method === "POST") res.end(JSON.stringify({ ...rev, transactionId: 7 }));
      else res.end(JSON.stringify({ revocations: [rev], hasMore: true, cursor: rev._id }));
    };
    try {
      const c = await cli([
        "server",
        "revocations",
        "create",
        "--filter",
        "userID == 'alice'",
        "--reason",
        "Employee offboarded",
        "-y",
      ]);
      expect(c.exitCode).toBe(0);
      expect(JSON.parse(c.stdout)).toEqual({ _id: rev._id, transactionId: 7 });
      const post = requests.at(-1)!;
      expect(post.url).toBe("/app-id/api/v4/auth/revocations");
      expect(JSON.parse(post.body)).toEqual({
        filter: "userID == 'alice'",
        reason: "Employee offboarded",
      });

      const l = await cli([
        "server",
        "revocations",
        "list",
        "--filter-contains",
        "alice",
        "--limit",
        "1",
      ]);
      expect(l.exitCode).toBe(0);
      expect(JSON.parse(l.stdout)).toEqual([rev]);
      expect(l.stderr).toContain(`--cursor ${rev._id}`);
      expect(requests.at(-1)!.url).toBe(
        "/app-id/api/v4/auth/revocations?filter_contains=alice&limit=1",
      );
    } finally {
      responder = prev;
    }
  });

  it("revocations create without -y, piped → exit 2 and nothing sent", async () => {
    const before = requests.length;
    const r = await cli([
      "server",
      "revocations",
      "create",
      "--filter",
      "userID == 'a'",
      "--reason",
      "r",
    ]);
    expect(r.exitCode).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("pass -y/--yes");
    expect(requests.length).toBe(before);
  });

  it("revocations create --help warns to reject the identity in the webhook first", async () => {
    const r = await cli(["server", "revocations", "create", "--help"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("FIRST make your auth webhook reject the matching identities");
    expect(r.stdout).toContain("permanent");
  });

  it("attachment get --wait retries 404 until the blob arrives (v5 URL)", async () => {
    const dir = tmpDataDir("dittosh-e2e-wait-");
    let hits = 0;
    const prev = responder;
    responder = (_req, res) => {
      if (hits++ < 2) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "Attachment not found" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(Buffer.from("blob!"));
    };
    try {
      const out = path.join(dir, "out.bin");
      const r = await cli(["server", "attachment", "get", "att-7", "--wait", "10", "-o", out]);
      expect(r.exitCode).toBe(0);
      expect(r.stderr).toContain("retrying for up to 10s");
      expect(fs.readFileSync(out, "utf8")).toBe("blob!");
      expect(hits).toBe(3);
      expect(requests.at(-1)!.url).toBe("/app-id/api/v5/attachments/att-7");
    } finally {
      responder = prev;
      rmrf(dir);
    }
  });

  it("attachment get --wait gives up at the deadline → exit 1", async () => {
    const dir = tmpDataDir("dittosh-e2e-wait-");
    const prev = responder;
    responder = (_req, res) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "Attachment not found" }));
    };
    try {
      const r = await cli([
        "server",
        "attachment",
        "get",
        "att-missing",
        "--wait",
        "1",
        "-o",
        path.join(dir, "o.bin"),
      ]);
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain("still missing after waiting 1s");
      expect(r.stdout).toBe("");
    } finally {
      responder = prev;
      rmrf(dir);
    }
  });

  it("webhook-secrets create/rotate send --not-before", async () => {
    const existing = { secret: "s1", notBefore: "a", notAfter: "b" };
    const prev = responder;
    responder = (req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.method === "GET") res.end(JSON.stringify({ secret: [existing] }));
      else res.end(JSON.stringify({ secret: "new", notBefore: "x", notAfter: "y" }));
    };
    const nb = "2026-12-20T00:00:00Z";
    const na = "2027-12-20T00:00:00Z";
    try {
      const c = await cli([
        "server",
        "webhook-secrets",
        "create",
        "--provider",
        "p1",
        "--not-before",
        nb,
        "--not-after",
        na,
      ]);
      expect(c.exitCode).toBe(0);
      expect(JSON.parse(requests.at(-1)!.body)).toEqual({
        provider: "p1",
        notBefore: nb,
        notAfter: na,
      });

      const ro = await cli([
        "server",
        "webhook-secrets",
        "rotate",
        "--provider",
        "p1",
        "--secret",
        "s1",
        "--not-before",
        nb,
        "--not-after",
        na,
      ]);
      expect(ro.exitCode).toBe(0);
      const patch = requests.at(-1)!;
      expect(patch.method).toBe("PATCH");
      expect(patch.url).toBe("/app-id/api/v4/auth/webhook/secret");
      expect(JSON.parse(patch.body).new).toEqual({ notBefore: nb, notAfter: na });

      const bad = await cli([
        "server",
        "webhook-secrets",
        "create",
        "--provider",
        "p1",
        "--not-before",
        na,
        "--not-after",
        nb,
      ]);
      expect(bad.exitCode).toBe(2);
      expect(bad.stderr).toContain("must be earlier than --not-after");
    } finally {
      responder = prev;
    }
  });
});

describe("e2e: dittosh server Phase B (login, --token)", () => {
  const JWT_OK = "eyJhbGciOiJFUzI1NiJ9.eyJleHAiOjQxMDI0NDQ4MDB9.c2ln"; // exp 2100-01-01

  function loginResponder(req: CapturedRequest, res: http.ServerResponse) {
    if (req.url === "/_ditto/auth/http_login") {
      const form = Object.fromEntries(new URLSearchParams(req.body));
      if (form.token !== "good-app-token") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            result: "failure",
            reason: "InvalidCredentials",
            description: "Request did not contain valid credentials",
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ httpToken: JWT_OK, tokenExpiry: "2100-01-01T00:00:00Z" }));
      return;
    }
    if (req.authorization !== `Bearer ${JWT_OK}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "Unauthorized" }));
      return;
    }
    defaultResponder(req, res);
  }

  const urlOnly = () => ({
    extend: false,
    env: { DITTOSH_SERVER_URL: `http://127.0.0.1:${port}/app-id` },
  });

  it("login (stdin) → token on stdout → execute with --token", async () => {
    responder = loginResponder;
    try {
      const login = await cli(["server", "login", "--provider", "hook", "--app-token", "-"], {
        ...urlOnly(),
        input: "good-app-token\n",
      });
      expect(login.exitCode).toBe(0);
      expect(login.stdout).toBe(JWT_OK);
      expect(login.stderr).toContain("Token expires 2100-01-01T00:00:00.000Z");
      const req = requests.at(-1)!;
      expect(req.url).toBe("/_ditto/auth/http_login");
      expect(req.authorization).toBeUndefined();
      expect(Object.fromEntries(new URLSearchParams(req.body))).toEqual({
        appId: "app-id",
        token: "good-app-token",
        provider: "hook",
      });

      const exec = await cli(
        ["server", "execute", "SELECT * FROM c", "--token", login.stdout],
        urlOnly(),
      );
      expect(exec.exitCode).toBe(0);
      expect(JSON.parse(exec.stdout)).toEqual([{ _id: "c1", name: "Ada" }]);
      expect(requests.at(-1)!.authorization).toBe(`Bearer ${JWT_OK}`);
    } finally {
      responder = defaultResponder;
    }
  });

  it("login --format json, app token from a cwd .env; doctor with DITTOSH_SERVER_TOKEN", async () => {
    responder = loginResponder;
    const cwd = tmpDataDir("dittosh-e2e-login-");
    try {
      fs.writeFileSync(path.join(cwd, ".env"), "DITTOSH_SERVER_APP_TOKEN=good-app-token\n");
      const login = await cli(["server", "login", "--provider", "hook", "--format", "json"], {
        ...urlOnly(),
        cwd,
      });
      expect(login.exitCode).toBe(0);
      expect(JSON.parse(login.stdout)).toEqual({
        httpToken: JWT_OK,
        tokenExpiry: "2100-01-01T00:00:00Z",
      });

      const doctor = await cli(["server", "doctor"], {
        extend: false,
        env: { ...urlOnly().env, DITTOSH_SERVER_TOKEN: JWT_OK },
      });
      expect(doctor.exitCode).toBe(0);
      expect(doctor.stdout).toContain("token set (shell env), expires 2100-01-01T00:00:00.000Z");
      expect(doctor.stdout).toContain("token accepted");
      expect(doctor.stdout).not.toContain(JWT_OK);
    } finally {
      responder = defaultResponder;
      rmrf(cwd);
    }
  });

  it("a rejected app token → exit 3; no app token piped → exit 2; neither prints a token", async () => {
    responder = loginResponder;
    try {
      const bad = await cli(["server", "login", "--provider", "hook", "--app-token", "-"], {
        ...urlOnly(),
        input: "wrong-app-token",
      });
      expect(bad.exitCode).toBe(3);
      expect(bad.stdout).toBe("");
      expect(bad.stderr).toContain("the auth webhook rejected the app token");
      expect(bad.stderr).not.toContain("wrong-app-token");

      const before = requests.length;
      const none = await cli(["server", "login", "--provider", "hook"], {
        ...urlOnly(),
        input: "",
      });
      expect(none.exitCode).toBe(2);
      expect(none.stderr).toContain("No app token");
      expect(requests.length).toBe(before);
    } finally {
      responder = defaultResponder;
    }
  });

  it("an expired/rejected token → exit 3 with the login-again hint", async () => {
    responder = loginResponder;
    try {
      const r = await cli(["server", "execute", "SELECT * FROM c"], {
        extend: false,
        env: { ...urlOnly().env, DITTOSH_SERVER_TOKEN: "stale-token-value" },
      });
      expect(r.exitCode).toBe(3);
      expect(r.stderr).toContain('run "dittosh server login" again');
      expect(r.stderr).not.toContain("stale-token-value");
    } finally {
      responder = defaultResponder;
    }
  });

  it("API key + token → exit 2, nothing sent", async () => {
    const before = requests.length;
    const r = await cli(["server", "execute", "SELECT 1"], {
      env: { DITTOSH_SERVER_TOKEN: "some-token" },
    });
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toContain("Both an API key (shell env) and a token (shell env) are set");
    expect(requests.length).toBe(before);
  });

  it("last-error.json keeps no app token or HTTP token", async () => {
    responder = loginResponder;
    const configDir = tmpDataDir("dittosh-e2e-config-");
    try {
      const login = await cli(
        ["server", "login", "--provider", "hook", "--app-token", "wrong-app-token-1"],
        { extend: false, env: { ...urlOnly().env, DITTOSH_CONFIG_DIR: configDir } },
      );
      expect(login.exitCode).toBe(3);
      let saved = fs.readFileSync(path.join(configDir, "last-error.json"), "utf8");
      expect(saved).toContain("--app-token");
      expect(saved).not.toContain("wrong-app-token-1");

      const exec = await cli(["server", "execute", "SELECT 1", "--token", "stale-token-value-2"], {
        extend: false,
        env: {
          ...urlOnly().env,
          DITTOSH_CONFIG_DIR: configDir,
          DITTOSH_SERVER_APP_TOKEN: "env-app-token-3",
        },
      });
      expect(exec.exitCode).toBe(3);
      saved = fs.readFileSync(path.join(configDir, "last-error.json"), "utf8");
      expect(saved).toContain("--token");
      expect(saved).not.toMatch(/stale-token-value-2|env-app-token-3/);
    } finally {
      responder = defaultResponder;
      rmrf(configDir);
    }
  });
});

describe("e2e: dittosh server Phase C (legacy find/findbyid/count/write)", () => {
  function legacyResponder(req: CapturedRequest, res: http.ServerResponse) {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const body = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : {};
    if (req.url.endsWith("/api/v4/store/find")) {
      if (String(body.query).includes(":")) {
        json(400, { message: 'Invalid query: `ParseError("Error while parsing: `== :m`")`' });
        return;
      }
      json(200, { documents: [{ id: "c1", fields: { make: "Ford" } }], txnId: 31 });
      return;
    }
    if (req.url.endsWith("/api/v4/store/findbyid")) {
      json(
        200,
        body.id === "c1" ? { id: "c1", fields: { make: "Ford" }, txnId: 31 } : { txnId: 31 },
      );
      return;
    }
    if (req.url.endsWith("/api/v3/store/count")) {
      json(200, { count: 1, txnId: 31 });
      return;
    }
    if (req.url.endsWith("/api/v4/store/write")) {
      const commands = body.commands as { method: string }[];
      json(200, {
        results: commands.map((c, i) => ({ method: c.method, transactionId: 40 + i })),
      });
      return;
    }
    defaultResponder(req, res);
  }

  async function withLegacy(fn: () => Promise<void>) {
    responder = legacyResponder;
    try {
      await fn();
    } finally {
      responder = defaultResponder;
    }
  }

  it("find: rows on stdout, txnId on stderr, --txn-id header", () =>
    withLegacy(async () => {
      const r = await cli(["server", "legacy", "find", "cars", "--txn-id", "30", "--sort", "make"]);
      expect(r.exitCode).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual([{ _id: "c1", make: "Ford" }]);
      expect(r.stderr).toContain("(txnId 31)");
      const req = requests.at(-1)!;
      expect(req.url).toBe("/app-id/api/v4/store/find");
      expect(req.txnId).toBe("30");
      expect(JSON.parse(req.body)).toEqual({
        collection: "cars",
        query: "true",
        sort: [{ property: "make", direction: "asc" }],
      });
    }));

  it("find with :name → exit 1 and the $args hint", () =>
    withLegacy(async () => {
      const r = await cli(["server", "legacy", "find", "cars", "make == :m", "-p", "m=Ford"]);
      expect(r.exitCode).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("$args.name, not :name");
    }));

  it("findbyid: found → row; missing → exit 1", () =>
    withLegacy(async () => {
      const found = await cli(["server", "legacy", "findbyid", "cars", "c1"]);
      expect(found.exitCode).toBe(0);
      expect(JSON.parse(found.stdout)).toEqual([{ _id: "c1", make: "Ford" }]);
      const missing = await cli(["server", "legacy", "findbyid", "cars", "zz"]);
      expect(missing.exitCode).toBe(1);
      expect(missing.stdout).toBe("");
      expect(missing.stderr).toContain('No document with id "zz" in cars');
    }));

  it("count (v3) with a token instead of an API key", () =>
    withLegacy(async () => {
      const r = await cli(["server", "legacy", "count", "cars", "--token", "e2e-token-value"], {
        extend: false,
        env: { DITTOSH_SERVER_URL: `http://127.0.0.1:${port}/app-id` },
      });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toBe("1");
      expect(requests.at(-1)!.url).toBe("/app-id/api/v3/store/count");
      expect(requests.at(-1)!.authorization).toBe("Bearer e2e-token-value");
    }));

  it("write --upsert --value - reads the document from stdin", () =>
    withLegacy(async () => {
      const r = await cli(
        ["server", "legacy", "write", "--upsert", "cars", "--id", "c2", "--value", "-"],
        {
          input: '{"make":"Kia"}',
        },
      );
      expect(r.exitCode).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual([{ method: "upsert", transactionId: 40 }]);
      expect(JSON.parse(requests.at(-1)!.body)).toEqual({
        commands: [{ method: "upsert", collection: "cars", id: "c2", value: { make: "Kia" } }],
      });
    }));

  it("write --commands - sends the batch; a remove needs -y when piped", () =>
    withLegacy(async () => {
      const batch = JSON.stringify([
        { method: "upsert", collection: "cars", id: "c3", value: { n: 1 } },
        { method: "remove", collection: "cars", query: "n == 1" },
      ]);
      const before = requests.length;
      const blocked = await cli(["server", "legacy", "write", "--commands", "-"], { input: batch });
      expect(blocked.exitCode).toBe(2);
      expect(blocked.stderr).toContain("-y/--yes");
      expect(requests.length).toBe(before);

      const r = await cli(["server", "legacy", "write", "--commands", "-", "-y"], { input: batch });
      expect(r.exitCode).toBe(0);
      expect(r.stderr).toContain("(transactionIds 40–41)");
      expect(JSON.parse(requests.at(-1)!.body)).toEqual({ commands: JSON.parse(batch) });
    }));

  it("two stdin readers are a usage error", async () => {
    const r = await cli(
      [
        "server",
        "legacy",
        "write",
        "--update",
        "c",
        "--query",
        "true",
        "--set",
        "a=1",
        "--args",
        "-",
        "--commands",
        "-",
      ],
      { input: "{}" },
    );
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toMatch(/only one of --args, --commands can read stdin/);
  });

  it("help marks the group legacy; the server help lists it", async () => {
    const legacy = await cli(["server", "legacy", "--help"]);
    expect(legacy.exitCode).toBe(0);
    expect(legacy.stdout).toContain("LEGACY API");
    expect(legacy.stdout).toContain("dittosh server execute");
    const server = await cli(["server", "--help"]);
    expect(server.stdout).toContain("pre-DQL store API: find/findbyid/count/write");
    expect(server.stdout).not.toContain("deliberately");
  });
});
