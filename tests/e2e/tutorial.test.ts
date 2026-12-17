import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execa } from "execa";
import { describe, expect, it } from "vitest";
import { type TutorialContext, tutorialSections } from "../../src/tutorial/content.js";
import { serverTutorialSections } from "../../src/tutorial/server-content.js";
import { hasDevCredentials, NO_CREDENTIALS, rmrf } from "../helpers/credentials.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const TSX = pathToFileURL(path.join(ROOT, "node_modules/tsx/dist/loader.mjs")).href;
const ENTRY = path.join(ROOT, "src/cli/index.ts");

function cli(args: string[], opts: { cwd?: string } = {}) {
  return execa(process.execPath, ["--import", TSX, ENTRY, ...args], {
    cwd: opts.cwd ?? ROOT,
    reject: false,
    env: { DITTOSH_NO_UPDATE_CHECK: "1" },
  });
}

const CTX: TutorialContext = {
  cliVersion: JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version,
  sdkVersion: "5.2.0",
  channel: "npm",
  platform: `${process.platform}/${process.arch}`,
  generatedOn: "2026-11-06",
};

describe("e2e: dittosh tutorial (Markdown generator)", () => {
  it("writes the tutorial file, refuses to overwrite without --force", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dittosh-tut-"));
    try {
      const first = await cli(["tutorial"], { cwd: dir });
      expect(first.exitCode).toBe(0);
      expect(first.stdout).toBe("");
      expect(first.stderr).toContain("Wrote the tutorial to");
      const md = fs.readFileSync(path.join(dir, "dittosh-tutorial.md"), "utf8");
      expect(md).toMatch(/^# Ditto CLI: a hands-on tutorial/);
      expect(md).toContain("Diagnostics and advanced DQL");
      expect(md).toContain("dittosh tutorial --interactive");
      expect(md).toContain("Query Ditto Server over HTTP");
      expect(md).toContain("dittosh server doctor");

      const again = await cli(["tutorial"], { cwd: dir });
      expect(again.exitCode).toBe(2);
      expect(again.stderr).toContain("--force");

      const forced = await cli(["tutorial", "--force", "-o", "custom.md"], { cwd: dir });
      expect(forced.exitCode).toBe(0);
      expect(fs.existsSync(path.join(dir, "custom.md"))).toBe(true);
    } finally {
      rmrf(dir);
    }
  });

  it("--topic server writes dittosh-server-tutorial.md; bad topics are usage errors", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dittosh-tut-srv-"));
    try {
      const r = await cli(["tutorial", "--topic", "server"], { cwd: dir });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("Wrote the Ditto Server tutorial to");
      const md = fs.readFileSync(path.join(dir, "dittosh-server-tutorial.md"), "utf8");
      expect(md).toMatch(/^# Ditto Server from the command line/);
      expect(md).toContain("dittosh server doctor");
      expect(fs.existsSync(path.join(dir, "dittosh-tutorial.md"))).toBe(false);

      const out = await cli(["tutorial", "--topic", "server", "--stdout"], { cwd: dir });
      expect(out.exitCode).toBe(0);
      expect(out.stdout).toContain("## 18. Clean up");

      const bad = await cli(["tutorial", "--topic", "nope"], { cwd: dir });
      expect(bad.exitCode).toBe(2);
      expect(bad.stderr).toContain("choose: cli, server");
      const interactive = await cli(["tutorial", "--topic", "server", "-i"], { cwd: dir });
      expect(interactive.exitCode).toBe(2);

      const help = await cli(["tutorial", "--help"]);
      expect(help.stdout).toContain("--topic <topic>");
    } finally {
      rmrf(dir);
    }
  });

  it("--stdout prints the Markdown; --interactive needs a terminal", async () => {
    const r = await cli(["tutorial", "--stdout"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("## 1. Check your installation");

    const both = await cli(["tutorial", "--stdout", "--out", "x.md"]);
    expect(both.exitCode).toBe(2);

    for (const flag of [["--level", "advanced"], ["--plain"]]) {
      const stray = await cli(["tutorial", ...flag]);
      expect(stray.exitCode).toBe(2);
      expect(stray.stderr).toContain("only apply with --interactive");
    }

    const notty = await cli(["tutorial", "--interactive"]);
    expect(notty.exitCode).toBe(2);
    expect(notty.stderr).toContain("need a terminal");
  });
});

/**
 * Runs every runnable bash block of the generated tutorial, in order, in one
 * bash process — exactly as a reader would — with `dittosh` pointing at this
 * checkout. Catches tutorial commands that drift out of date.
 */
describe.skipIf(!hasDevCredentials)(
  `e2e: tutorial commands run as written (${NO_CREDENTIALS})`,
  () => {
    it("every runnable block succeeds and shows its expected output", async () => {
      const blocks = tutorialSections(CTX).flatMap((s, si) =>
        s.blocks.flatMap((b, bi) =>
          b.kind === "code" && b.run ? [{ id: `${si + 1}.${bi}`, title: s.title, ...b }] : [],
        ),
      );
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dittosh-tut-run-"));
      const script = [
        "set -euo pipefail",
        `dittosh() { "${process.execPath}" --import "${TSX}" "${ENTRY}" "$@"; }`,
        ...blocks.flatMap((b) => [`echo "@@BLOCK ${b.id}"`, b.code]),
        'echo "@@END"',
      ].join("\n");
      try {
        const r = await execa("bash", ["-c", script], {
          cwd: tmp,
          reject: false,
          env: { TMPDIR: tmp, DITTOSH_NO_UPDATE_CHECK: "1" },
        });
        const failedAt = r.stdout.match(/@@BLOCK (\S+)(?![\s\S]*@@BLOCK)/)?.[1];
        expect(
          r.exitCode,
          `tutorial failed in block ${failedAt}:\n${r.stderr.split("\n").slice(-15).join("\n")}`,
        ).toBe(0);
        expect(r.stdout).toContain("@@END");
        const outputs = new Map<string, string>();
        for (const part of r.stdout.split("@@BLOCK ").slice(1)) {
          const nl = part.indexOf("\n");
          outputs.set(part.slice(0, nl), part.slice(nl + 1));
        }
        for (const b of blocks) {
          for (const want of b.expect ?? []) {
            expect(outputs.get(b.id), `block ${b.id} (${b.title}) should print ${want}`).toContain(
              want,
            );
          }
        }
      } finally {
        rmrf(tmp);
      }
    }, 300_000);
  },
);

/**
 * Runs every runnable block of the server tutorial, in order, in one bash
 * process, against a mock Ditto Server (no network, no credentials). The mock
 * answers reads with fixed rows, mutations with OK, statements containing
 * "nope" with a DQL error, and any other key with 401, which is all the
 * runnable blocks need. The same blocks were run against a real app by hand
 * (docs/testing-tutorial.md).
 */
describe("e2e: server tutorial commands run as written (mock Ditto Server)", () => {
  it("every runnable block succeeds and shows its expected output", async () => {
    const KEY = "tutorial-mock-key";
    const ROWS = [
      { _id: "t1", name: "Ada", tier: "platinum", visits: 13 },
      { _id: "t2", name: "Grace", tier: "silver", visits: 4 },
      { _id: "t4", name: "Lin", tier: "gold", visits: 1 },
    ];
    const statements: string[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const json = (status: number, v: unknown) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(v));
        };
        if (req.headers.authorization !== `Bearer ${KEY}`) {
          res.writeHead(401, { "content-type": "text/plain" });
          return res.end("Unauthorized");
        }
        if (!req.url?.endsWith("/api/v5/store/execute")) return json(404, {});
        const { statement } = JSON.parse(body) as { statement: string };
        statements.push(statement);
        const base = { warnings: [], totalWarningsCount: 0, transactionId: 42 };
        if (statement.includes("nope")) {
          return json(400, {
            ...base,
            queryType: "unknown",
            items: [],
            mutatedDocumentIds: [],
            error: { description: "Invalid query: DQL parser error" },
          });
        }
        if (/^(SELECT|EXPLAIN)\b/i.test(statement)) {
          return json(200, { ...base, queryType: "select", items: ROWS, mutatedDocumentIds: [] });
        }
        return json(200, { ...base, queryType: "mutation", items: [], mutatedDocumentIds: ["t1"] });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    const blocks = serverTutorialSections(CTX).flatMap((s, si) =>
      s.blocks.flatMap((b, bi) =>
        b.kind === "code" && b.run ? [{ id: `${si + 1}.${bi}`, title: s.title, ...b }] : [],
      ),
    );
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dittosh-tut-srv-run-"));
    const script = [
      "set -euo pipefail",
      `dittosh() { "${process.execPath}" --import "${TSX}" "${ENTRY}" "$@"; }`,
      ...blocks.flatMap((b) => [`echo "@@BLOCK ${b.id}"`, b.code]),
      'echo "@@END"',
    ].join("\n");
    try {
      const r = await execa("bash", ["-c", script], {
        cwd: tmp,
        reject: false,
        extendEnv: false,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "",
          TMPDIR: tmp,
          NO_COLOR: "1",
          DITTOSH_NO_UPDATE_CHECK: "1",
          DITTOSH_NO_PAGER: "1",
          DITTOSH_SERVER_URL: `http://127.0.0.1:${port}/tutorial-app`,
          DITTOSH_SERVER_API_KEY: KEY,
        },
      });
      const failedAt = r.stdout.match(/@@BLOCK (\S+)(?![\s\S]*@@BLOCK)/)?.[1];
      expect(
        r.exitCode,
        `server tutorial failed in block ${failedAt}:\n${r.stderr.split("\n").slice(-15).join("\n")}`,
      ).toBe(0);
      expect(r.stdout).toContain("@@END");
      const outputs = new Map<string, string>();
      for (const part of r.stdout.split("@@BLOCK ").slice(1)) {
        const nl = part.indexOf("\n");
        outputs.set(part.slice(0, nl), part.slice(nl + 1));
      }
      for (const b of blocks) {
        for (const want of b.expect ?? []) {
          expect(outputs.get(b.id), `block ${b.id} (${b.title}) should print ${want}`).toContain(
            want,
          );
        }
      }
      // The runnable blocks write only to the scratch collection, and the last one empties it.
      const writes = statements.filter((s) => /^(INSERT|UPDATE|DELETE)/.test(s));
      expect(writes.length).toBeGreaterThan(4);
      for (const w of writes)
        expect(w).toMatch(/^(INSERT INTO|UPDATE|DELETE FROM) dittosh_tutorial\b/);
      expect(writes.at(-1)).toBe("DELETE FROM dittosh_tutorial WHERE true");
      expect(r.stderr).not.toContain(KEY);
    } finally {
      rmrf(tmp);
      await new Promise((resolve) => server.close(resolve));
    }
  }, 300_000);
});
