import fs from "node:fs";
import path from "node:path";
import { execa } from "execa";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rmrf, tmpDataDir } from "../helpers/credentials.js";

/**
 * e2e for `dittosh cluster`: the real entrypoint writes files (init) and runs
 * a read-only preflight (check) against fake kubectl/helm shims on PATH. No
 * cluster is touched; the shims log their argv so the test proves `check`
 * only reads.
 */

const ROOT = path.resolve(import.meta.dirname, "../..");
const TSX = path.join(ROOT, "node_modules", "tsx", "dist", "loader.mjs");

let bin: string;
let log: string;

beforeAll(() => {
  bin = tmpDataDir("dittosh-e2e-shims-");
  log = path.join(bin, "calls.log");
  const kubectl = `#!/bin/sh
echo "kubectl $*" >> "${log}"
case "$*" in
  "version --client -o json") echo '{"clientVersion":{"gitVersion":"v1.37.2"}}' ;;
  "config current-context") echo shim-ctx ;;
  "version -o json") echo '{"serverVersion":{"gitVersion":"v1.35.0+k3s1"}}' ;;
  "get nodes -o json") echo '{"items":[{"status":{"allocatable":{"cpu":"8","memory":"32Gi"}}}]}' ;;
  "get crd -o json") echo '{"items":[]}' ;;
  *) echo "unexpected" >&2; exit 1 ;;
esac
`;
  const helm = `#!/bin/sh
echo "helm $*" >> "${log}"
case "$*" in
  "version --short") echo v4.3.1 ;;
  "list -A -o json") echo '[{"name":"ditto-operator","namespace":"ditto","chart":"ditto-operator-0.18.1","status":"deployed"}]' ;;
  *) echo "unexpected" >&2; exit 1 ;;
esac
`;
  fs.writeFileSync(path.join(bin, "kubectl"), kubectl, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "helm"), helm, { mode: 0o755 });
});

afterAll(() => rmrf(bin));

function cli(args: string[], cwd: string, pathPrefix?: string) {
  return execa(
    process.execPath,
    ["--import", TSX, path.join(ROOT, "src/cli/index.ts"), "cluster", ...args],
    {
      cwd,
      reject: false,
      extendEnv: false,
      env: {
        PATH: pathPrefix ? `${pathPrefix}:/usr/bin:/bin` : (process.env.PATH ?? ""),
        HOME: process.env.HOME ?? "",
        NO_COLOR: "1",
        DITTOSH_NO_UPDATE_CHECK: "1",
      },
    },
  ) as unknown as Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

describe("e2e: dittosh cluster", () => {
  it("init writes four files (.env 0600), refuses to overwrite, --force rewrites", async () => {
    const cwd = tmpDataDir("dittosh-e2e-cluster-");
    try {
      const r = await cli(["init", "--profile", "classic"], cwd);
      expect(r.exitCode).toBe(0);
      const dir = path.join(cwd, "ditto-classic");
      const mode = (f: string) => (fs.statSync(path.join(dir, f)).mode & 0o777).toString(8);
      expect([".env", "README.md", "bigpeer.yaml", "operator-values.yaml"].map(mode)).toEqual([
        "600",
        "644",
        "644",
        "644",
      ]);
      expect(r.stdout).toContain("2. Ditto Operator 0.18.1 (with the portal)");
      const key = /DITTOSH_SERVER_API_KEY=(\S+)/.exec(
        fs.readFileSync(path.join(dir, ".env"), "utf8"),
      )![1]!;
      expect(r.stdout + r.stderr).not.toContain(key);

      const again = await cli(["init", "--profile", "classic"], cwd);
      expect(again.exitCode).toBe(2);
      expect(again.stderr).toContain("already exists and is not empty");

      const forced = await cli(["init", "--profile", "classic", "--force"], cwd);
      expect(forced.exitCode).toBe(0);
      const key2 = /DITTOSH_SERVER_API_KEY=(\S+)/.exec(
        fs.readFileSync(path.join(dir, ".env"), "utf8"),
      )![1]!;
      expect(key2).not.toBe(key);
    } finally {
      rmrf(cwd);
    }
  });

  it("check runs only read-only kubectl/helm commands and warns on a mismatched operator", async () => {
    const cwd = tmpDataDir("dittosh-e2e-cluster-");
    try {
      fs.rmSync(log, { force: true });
      const r = await cli(["check", "--profile", "vnext", "--ports", "1"], cwd, bin);
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toContain('✓ cluster — context "shim-ctx", Kubernetes v1.35.0+k3s1');
      expect(r.stdout).toContain(
        "! ditto operator — 0.18.1 installed in ditto, but vnext needs 1.0.0-experimental.4",
      );
      const calls = fs.readFileSync(log, "utf8").trim().split("\n");
      for (const c of calls)
        expect(c).toMatch(/^(kubectl (version|config current-context|get )|helm (version|list ))/);
    } finally {
      rmrf(cwd);
    }
  });

  it("check without kubectl on PATH fails with exit 3", async () => {
    const empty = tmpDataDir("dittosh-e2e-nobin-");
    try {
      const r = await execa(
        process.execPath,
        ["--import", TSX, path.join(ROOT, "src/cli/index.ts"), "cluster", "check"],
        {
          cwd: empty,
          reject: false,
          extendEnv: false,
          env: {
            PATH: empty,
            HOME: process.env.HOME ?? "",
            NO_COLOR: "1",
            DITTOSH_NO_UPDATE_CHECK: "1",
          },
        },
      );
      expect(r.exitCode).toBe(3);
      expect(r.stdout).toContain("✗ tools — missing on PATH: kubectl, helm");
    } finally {
      rmrf(empty);
    }
  });
});
