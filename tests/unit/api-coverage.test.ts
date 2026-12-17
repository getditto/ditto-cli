import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { registerOperatorGroup } from "../../src/cli/groups/operator/index.js";
import { registerServerGroup } from "../../src/cli/groups/server/index.js";

/**
 * Every public HTTP endpoint the CLI is meant to cover (the vendored OpenAPI
 * specs in specs/ plus specs/extra-endpoints.json) must map to a CLI command,
 * or be explicitly pending with the M10 phase that delivers it
 * (plans/SDKS-4855-full-http-api.md). `npm run specs:sync` refreshes the specs;
 * a new endpoint then fails this test until it is mapped.
 */

const ROOT = path.resolve(import.meta.dirname, "../..");
/**
 * `notServed`: documented, but the server (Ditto Server or the operator) has no such route (checked live);
 * the reason names the command that covers the operation and the docs issue.
 */
type Mapping = { cmd: string } | { pending: string } | { notServed: string };

const OP = "/namespace/{namespace}/bigPeer/{big_peer_name}/app";
const COVERAGE: Record<string, Mapping> = {
  // Ditto Server spec (served under /api/v4)
  "POST /api/v4/store/execute": { cmd: "server execute" },
  "POST /api/v4/sync/remote_execute": { cmd: "server remote-execute" },
  "POST /api/v4/store/find": { cmd: "server legacy find" },
  "POST /api/v4/store/findbyid": { cmd: "server legacy findbyid" },
  "POST /api/v4/store/count": { cmd: "server legacy count" }, // the CLI sends v3, like the portal; v4 answers the same
  "POST /api/v4/store/write": { cmd: "server legacy write" },
  // Ditto Server, portal/docs only
  "POST /api/v5/store/execute": { cmd: "server execute" },
  "POST /api/v5/sync/remote_execute": { cmd: "server remote-execute" },
  "POST /api/v3/store/count": { cmd: "server legacy count" },
  "POST /api/v4/attachments/upload": { cmd: "server attachment upload" },
  "GET /api/v4/attachments/{id}": { cmd: "server attachment get" },
  "POST /api/v5/attachments/upload": { cmd: "server attachment upload" },
  "GET /api/v5/attachments/{id}": { cmd: "server attachment get" },
  "GET /api/v4/auth/roles": { cmd: "server roles list" },
  "POST /api/v4/auth/roles": { cmd: "server roles create" },
  "DELETE /api/v4/auth/roles/{name}": { cmd: "server roles delete" },
  "GET /api/v4/auth/users": { cmd: "server users list" },
  "PATCH /api/v4/auth/users/{userId}": { cmd: "server users set-roles" },
  "DELETE /api/v4/auth/users/{userId}": { cmd: "server users delete" },
  "GET /api/v4/auth/webhook/secret": { cmd: "server webhook-secrets list" },
  "POST /api/v4/auth/webhook/secret": { cmd: "server webhook-secrets create" },
  "PATCH /api/v4/auth/webhook/secret": { cmd: "server webhook-secrets rotate" },
  "DELETE /api/v4/auth/webhook/secret": { cmd: "server webhook-secrets delete" },
  "POST /api/v4/auth/webhook/secret/rotate": {
    notServed:
      "404 on SaaS (2026-12-16); `server webhook-secrets rotate` sends PATCH /auth/webhook/secret like the portal. Docs issue.",
  },
  "POST /api/v4/auth/revocations": { cmd: "server revocations create" },
  "GET /api/v4/auth/revocations": { cmd: "server revocations list" },
  "POST /_ditto/auth/http_login": { cmd: "server login" },
  // Operator Management API
  [`GET ${OP}`]: { cmd: "operator apps list" },
  [`POST ${OP}`]: { cmd: "operator apps create" },
  [`GET ${OP}/{app_name}`]: { cmd: "operator apps get" },
  [`PUT ${OP}/{app_name}`]: { cmd: "operator apps replace" },
  [`PATCH ${OP}/{app_name}`]: { cmd: "operator apps update" },
  [`DELETE ${OP}/{app_name}`]: { cmd: "operator apps delete" },
  [`GET ${OP}/{app_name}/apiKey`]: { cmd: "operator api-keys list" },
  [`POST ${OP}/{app_name}/apiKey`]: { cmd: "operator api-keys create" },
  [`GET ${OP}/{app_name}/apiKey/{api_key_name}`]: { cmd: "operator api-keys get" },
  [`DELETE ${OP}/{app_name}/apiKey/{api_key_name}`]: { cmd: "operator api-keys delete" },
  [`POST ${OP}/{app_name}/bigPeerReplication`]: { cmd: "operator replications create" },
  [`GET ${OP}/{app_name}/bigPeerReplication/{replication_name}`]: {
    cmd: "operator replications get",
  },
  [`PUT ${OP}/{app_name}/bigPeerReplication/{replication_name}`]: {
    cmd: "operator replications replace",
  },
  [`PATCH ${OP}/{app_name}/bigPeerReplication/{replication_name}`]: {
    cmd: "operator replications update",
  },
  [`DELETE ${OP}/{app_name}/bigPeerReplication/{replication_name}`]: {
    cmd: "operator replications delete",
  },
  [`GET ${OP}/{app_name}/dataBridge`]: { cmd: "operator data-bridges list" },
  [`POST ${OP}/{app_name}/dataBridge`]: { cmd: "operator data-bridges create" },
  [`GET ${OP}/{app_name}/dataBridge/{data_bridge_name}`]: { cmd: "operator data-bridges get" },
  [`DELETE ${OP}/{app_name}/dataBridge/{data_bridge_name}`]: {
    cmd: "operator data-bridges delete",
  },
  [`POST ${OP}/{app_name}/provider`]: { cmd: "operator providers add" },
  [`POST ${OP}/{app_name}/provider/{provider_name}`]: {
    notServed:
      "405 on operator 0.18.1 (2026-12-17); `operator providers delete` sends DELETE like the portal. Spec issue.",
  },
  [`DELETE ${OP}/{app_name}/provider/{provider_name}`]: { cmd: "operator providers delete" },
};

const METHODS = ["get", "post", "put", "patch", "delete"];

function specOperations(file: string, prefix: string): string[] {
  const spec = JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8")) as {
    paths: Record<string, Record<string, unknown>>;
  };
  return Object.entries(spec.paths).flatMap(([p, item]) =>
    Object.keys(item)
      .filter((m) => METHODS.includes(m))
      .map((m) => `${m.toUpperCase()} ${prefix}${p}`),
  );
}

function allEndpoints(): string[] {
  const extra = JSON.parse(
    fs.readFileSync(path.join(ROOT, "specs/extra-endpoints.json"), "utf8"),
  ) as Record<string, { method: string; path: string }[] | string>;
  const extras = Object.values(extra)
    .filter((v): v is { method: string; path: string }[] => Array.isArray(v))
    .flat()
    .map((e) => `${e.method} ${e.path}`);
  return [
    ...specOperations("specs/ditto-server.openapi.json", "/api/v4"),
    ...specOperations("specs/operator.openapi.json", ""),
    ...extras,
  ];
}

function program(): Command {
  const p = new Command();
  registerServerGroup(p.command("server"));
  registerOperatorGroup(p.command("operator"));
  return p;
}

/** Resolve "server roles list" through commander's names and aliases. */
function resolves(root: Command, cmd: string): boolean {
  let node: Command | undefined = root;
  for (const word of cmd.split(" ")) {
    node = node?.commands.find((c) => c.name() === word || c.aliases().includes(word));
    if (!node) return false;
  }
  return true;
}

describe("public HTTP API coverage", () => {
  it("every spec and extra endpoint is mapped, and nothing is mapped that no longer exists", () => {
    const endpoints = new Set(allEndpoints());
    const unmapped = [...endpoints].filter((e) => !(e in COVERAGE));
    const stale = Object.keys(COVERAGE).filter((e) => !endpoints.has(e));
    expect(unmapped, "add a COVERAGE entry (and a command) for these").toEqual([]);
    expect(stale, "these left the specs/extra list; drop or fix the entry").toEqual([]);
  });

  it("every covered endpoint's command exists", () => {
    const root = program();
    const missing = Object.entries(COVERAGE)
      .filter((entry): entry is [string, { cmd: string }] => "cmd" in entry[1])
      .filter(([, m]) => !resolves(root, m.cmd))
      .map(([e, m]) => `${e} -> ${m.cmd}`);
    expect(missing).toEqual([]);
  });

  it("no endpoint is pending (M10 Phase D covered the last ones)", () => {
    const pending: Record<string, number> = {};
    for (const m of Object.values(COVERAGE)) {
      if ("pending" in m) pending[m.pending] = (pending[m.pending] ?? 0) + 1;
    }
    expect(pending).toEqual({});
  });
});
