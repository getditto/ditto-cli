import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerClusterGroup } from "../../src/cli/groups/cluster.js";
import type { Runner } from "../../src/cluster/check.js";

let outSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;
let workDir: string;
let savedCwd: string;

beforeEach(async () => {
  outSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  process.exitCode = undefined;
  const { tmpDataDir } = await import("../helpers/credentials.js");
  workDir = tmpDataDir("dittosh-cli-cluster-");
  savedCwd = process.cwd();
  process.chdir(workDir);
});

afterEach(async () => {
  outSpy.mockRestore();
  errSpy.mockRestore();
  process.exitCode = undefined;
  process.chdir(savedCwd);
  const { rmrf } = await import("../helpers/credentials.js");
  rmrf(workDir);
});

const stdout = () => outSpy.mock.calls.flat().join("\n");
const stderr = () => errSpy.mock.calls.flat().join("\n");

function program(run?: Runner, portFree?: (p: number) => Promise<boolean>) {
  const p = new Command();
  p.exitOverride();
  p.configureOutput({ writeOut: () => {}, writeErr: () => {} });
  registerClusterGroup(p.command("cluster"), { run, portFree });
  return p;
}

async function run(p: Command, args: string[]) {
  try {
    await p.parseAsync(["node", "dittosh", "cluster", ...args]);
  } catch (err) {
    if (err instanceof Error && "exitCode" in err) {
      process.exitCode = (err as { exitCode: number }).exitCode === 0 ? 0 : 2;
    } else throw err;
  }
}

describe("cluster init", () => {
  it("writes the four files (0600 .env) and prints numbered steps without secrets", async () => {
    await run(program(), ["init", "--profile", "vnext", "--context", "colima-x"]);
    expect(process.exitCode ?? 0).toBe(0);
    const dir = path.join(workDir, "ditto-vnext");
    expect(fs.readdirSync(dir).sort()).toEqual([
      ".env",
      "README.md",
      "bigpeer.yaml",
      "operator-values.yaml",
    ]);
    expect(fs.statSync(path.join(dir, ".env")).mode & 0o777).toBe(0o600);
    const env = fs.readFileSync(path.join(dir, ".env"), "utf8");
    const key = /DITTOSH_SERVER_API_KEY=(\S+)/.exec(env)![1]!;
    expect(stdout()).toMatch(/^# vnext: /);
    expect(stdout()).toContain("1. Prerequisites");
    expect(stdout()).toContain("kubectl --context colima-x apply -f bigpeer.yaml");
    expect(stdout()).toContain("subscription evaluator are not shipped yet");
    expect(stdout()).not.toContain(key);
    expect(stderr()).toContain(
      "Wrote operator-values.yaml, bigpeer.yaml, .env, README.md to ditto-vnext",
    );
  });

  it("refuses a non-empty directory without --force; --force rewrites and resets the .env mode", async () => {
    const dir = path.join(workDir, "setup");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, ".env"), "old", { mode: 0o644 });
    await run(program(), ["init", "--dir", "setup"]);
    expect(process.exitCode).toBe(2);
    expect(stderr()).toContain("setup already exists and is not empty");
    expect(fs.readFileSync(path.join(dir, ".env"), "utf8")).toBe("old");

    process.exitCode = undefined;
    await run(program(), ["init", "--dir", "setup", "--force"]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(fs.readFileSync(path.join(dir, ".env"), "utf8")).toContain(
      "DITTOSH_SERVER_URL=http://localhost:8081/",
    );
    expect(fs.statSync(path.join(dir, ".env")).mode & 0o777).toBe(0o600);
  });

  it("an empty existing directory is fine", async () => {
    fs.mkdirSync(path.join(workDir, "empty"));
    await run(program(), ["init", "--dir", "empty", "--name", "bp1", "--app", "shop"]);
    expect(process.exitCode ?? 0).toBe(0);
    const yaml = fs.readFileSync(path.join(workDir, "empty", "bigpeer.yaml"), "utf8");
    expect(yaml).toContain("name: bp1");
    expect(yaml).toContain("name: shop");
  });

  it.each([
    [["init", "--profile", "edge"], /--profile must be classic or vnext/],
    [["init", "--name", "Bad_Name"], /--name "Bad_Name" is not a valid name/],
    [["init", "--namespace", "-x"], /--namespace/],
    [["init", "--app", "A"], /--app/],
    [["init", "--kafka-replicas", "0"], /--kafka-replicas/],
    [["init", "--operator-port", "70000"], /--operator-port/],
    [["init", "--api-port", "8080"], /the four ports must differ/],
    [["init", "--context", "a b"], /--context "a b" has characters/],
    [["init", "--operator-version", "1;rm"], /--operator-version/],
  ])("usage error, nothing written: %j", async (args, msg) => {
    await run(program(), args);
    expect(process.exitCode).toBe(2);
    expect(stderr()).toMatch(msg);
    expect(fs.readdirSync(workDir)).toEqual([]);
  });

  it("a file in the way is a usage error", async () => {
    fs.writeFileSync(path.join(workDir, "ditto-classic"), "x");
    await run(program(), ["init"]);
    expect(process.exitCode).toBe(2);
    expect(stderr()).toContain("exists and is not a directory");
  });
});

describe("cluster check", () => {
  const ok: Runner = async (cmd, args) => {
    const k = [cmd, ...args].join(" ");
    const out: Record<string, unknown> = {
      "kubectl version --client -o json": { clientVersion: { gitVersion: "v1.37.2" } },
      "helm version --short": "v4.3.1",
      "kubectl --context c1 version -o json": { serverVersion: { gitVersion: "v1.35.0" } },
      "kubectl --context c1 get nodes -o json": {
        items: [{ status: { allocatable: { cpu: "2", memory: "4Gi" } } }],
      },
      "helm --kube-context c1 list -A -o json": [],
      "kubectl --context c1 get crd -o json": { items: [] },
    };
    const v = out[k];
    return v === undefined
      ? { code: 1, stdout: "", stderr: "" }
      : { code: 0, stdout: typeof v === "string" ? v : JSON.stringify(v), stderr: "" };
  };

  it("prints ✓/! lines; warnings still exit 0", async () => {
    await run(
      program(ok, async () => true),
      ["check", "--context", "c1", "--ports", "8080, 8081"],
    );
    expect(process.exitCode).toBe(0);
    expect(stdout()).toContain('✓ cluster — context "c1", Kubernetes v1.35.0');
    expect(stdout()).toContain("! capacity — 1 node, 2 CPU, 4.0 GiB");
    expect(stdout()).toContain("✓ ports — 8080, 8081 free");
  });

  it("a failing check exits 3", async () => {
    await run(
      program(ok, async () => true),
      ["check", "--context", "nope"],
    );
    expect(process.exitCode).toBe(3);
    expect(stdout()).toContain('✗ cluster — context "nope" does not answer');
  });

  it.each([
    [["check", "--profile", "x"], /--profile/],
    [["check", "--ports", "8080,abc"], /--ports/],
    [["check", "--context", "a b"], /--context/],
  ])("usage error: %j", async (args, msg) => {
    await run(program(ok), args);
    expect(process.exitCode).toBe(2);
    expect(stderr()).toMatch(msg);
  });

  it("the group help explains that nothing is installed", () => {
    const p = program();
    const c = p.commands.find((x) => x.name() === "cluster")!;
    let help = "";
    c.configureOutput({ writeOut: (s) => (help += s) });
    c.outputHelp();
    expect(help).toContain("never");
    expect(help).toContain("installs, upgrades, or deletes anything on a cluster");
    expect(c.commands.map((x) => x.name())).toEqual(["init", "check"]);
  });
});
