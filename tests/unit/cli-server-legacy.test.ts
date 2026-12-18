import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerServerGroup } from "../../src/cli/groups/server/index.js";
import type { FetchLike } from "../../src/server/client.js";

/**
 * Commander-level tests for `dittosh server legacy` (find/findbyid/count/write).
 * Hermetic like cli-server.test.ts: mock fetch, scrubbed DITTOSH_SERVER_* env,
 * and an empty tmp cwd (the repo .env may hold real credentials).
 */

const SERVER_ENV_VARS = [
  "DITTOSH_SERVER_URL",
  "DITTOSH_SERVER_API_KEY",
  "DITTO_CLOUD_URL",
  "DITTO_API_KEY",
  "DITTOSH_SERVER_TOKEN",
  "DITTOSH_SERVER_APP_TOKEN",
];

let outSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;
let savedEnv: Record<string, string | undefined>;
let savedCwd: string;
let workDir: string;

beforeEach(async () => {
  outSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  process.exitCode = undefined;
  savedEnv = Object.fromEntries(SERVER_ENV_VARS.map((k) => [k, process.env[k]]));
  for (const k of SERVER_ENV_VARS) delete process.env[k];
  const { tmpDataDir } = await import("../helpers/credentials.js");
  workDir = tmpDataDir("dittosh-cli-legacy-");
  savedCwd = process.cwd();
  process.chdir(workDir);
  Object.assign(process.env, {
    DITTOSH_SERVER_URL: "https://mock.example/app",
    DITTOSH_SERVER_API_KEY: "key",
  });
});

afterEach(async () => {
  outSpy.mockRestore();
  errSpy.mockRestore();
  process.exitCode = undefined;
  process.chdir(savedCwd);
  const { rmrf } = await import("../helpers/credentials.js");
  rmrf(workDir);
  for (const k of SERVER_ENV_VARS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

const stdout = () => outSpy.mock.calls.flat().join("\n");
const stderr = () => errSpy.mock.calls.flat().join("\n");

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

function buildProgram(
  handler: (url: string, body: unknown) => { status?: number; body?: unknown },
) {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init.method, headers: init.headers, body });
    const reply = handler(url, body);
    return {
      status: reply.status ?? 200,
      statusText: "",
      headers: { get: () => "application/json" },
      text: async () => JSON.stringify(reply.body ?? {}),
    };
  };
  const program = new Command();
  program.exitOverride();
  program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
  registerServerGroup(program.command("server"), { fetchImpl });
  return { program, calls };
}

async function run(program: Command, args: string[]) {
  try {
    await program.parseAsync(["node", "dittosh", "server", "legacy", ...args]);
  } catch (err) {
    if (err instanceof Error && "exitCode" in err) {
      process.exitCode = (err as { exitCode: number }).exitCode === 0 ? 0 : 2;
    } else throw err;
  }
}

const DOCS = {
  documents: [
    { id: "c1", fields: { make: "Ford", year: 2020 } },
    { id: { a: 1 }, fields: { make: "Kia", year: 2010 } },
  ],
  txnId: 77,
};

describe("server legacy find", () => {
  it("defaults the query to true and renders rows like execute (JSON when piped)", async () => {
    const { program, calls } = buildProgram(() => ({ body: DOCS }));
    await run(program, ["find", "cars"]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(calls[0]!.url).toBe("https://mock.example/app/api/v4/store/find");
    expect(calls[0]!.body).toEqual({ collection: "cars", query: "true" });
    expect(calls[0]!.headers["X-DITTO-TXN-ID"]).toBeUndefined();
    expect(JSON.parse(stdout())).toEqual([
      { _id: "c1", make: "Ford", year: 2020 },
      { _id: { a: 1 }, make: "Kia", year: 2010 },
    ]);
    expect(stderr()).toContain("(txnId 77)");
  });

  it("sends every option the schema allows, args from -p and --args", async () => {
    const { program, calls } = buildProgram(() => ({ body: DOCS }));
    await run(program, [
      "find",
      "cars",
      "make == $args.m && year > $args.y",
      "-p",
      "m=Ford",
      "--args",
      '{"y":2000}',
      "--sort",
      "year:desc",
      "--sort",
      "make",
      "--limit",
      "5",
      "--offset",
      "0",
      "--types",
      "--format-attachment",
      "--describe",
      "--txn-id",
      "12",
    ]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(calls[0]!.body).toEqual({
      collection: "cars",
      query: "make == $args.m && year > $args.y",
      args: { y: 2000, m: "Ford" },
      sort: [
        { property: "year", direction: "desc" },
        { property: "make", direction: "asc" },
      ],
      limit: 5,
      offset: 0,
      describe: true,
      serializedAs: "latestValuesAndTypes",
      formatAttachment: true,
    });
    expect(calls[0]!.headers["X-DITTO-TXN-ID"]).toBe("12");
  });

  it.each([
    [["find", "cars", "--limit", "0"], /--limit must be an integer ≥ 1/],
    [["find", "cars", "--offset", "-1"], /--offset must be an integer ≥ 0/],
    [["find", "cars", "--txn-id", "x"], /--txn-id/],
    [["find", "cars", "--format", "yaml"], /format/i],
    [["find", "cars", "--sort", ":asc"], /--sort expects/],
    [["find", "cars", "--args", "[1]"], /--args must be a JSON object/],
    [["find", " "], /<collection> must not be empty/],
    [["find", "cars", "-o", "/no/such/dir/out.csv"], /.+/],
  ])("usage error before any request: %j", async (args, msg) => {
    const { program, calls } = buildProgram(() => ({ body: DOCS }));
    await run(program, args);
    expect(process.exitCode).toBe(2);
    expect(calls).toHaveLength(0);
    expect(stderr()).toMatch(msg);
  });

  it("-o writes the rows to a file", async () => {
    const { program } = buildProgram(() => ({ body: DOCS }));
    const out = path.join(workDir, "cars.csv");
    await run(program, ["find", "cars", "-o", out]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(stdout()).toContain("Wrote 2 rows");
    expect(fs.readFileSync(out, "utf8")).toContain("Ford");
  });

  it("a :name placeholder → exit 1 with the $args hint", async () => {
    const { program } = buildProgram(() => ({
      status: 400,
      body: { message: 'Invalid query: `ParseError("Error while parsing: `== :m`")`' },
    }));
    await run(program, ["find", "cars", "make == :m", "-p", "m=Ford"]);
    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain("$args.name, not :name");
  });

  it("a 2xx that is not a find response fails closed (exit 1)", async () => {
    const { program } = buildProgram(() => ({ body: { items: [] } }));
    await run(program, ["find", "cars"]);
    expect(process.exitCode).toBe(1);
    expect(stderr()).toMatch(/Invalid response/);
    expect(stdout()).toBe("");
  });

  it("401 → exit 3; missing config → exit 3 and nothing sent", async () => {
    const { program } = buildProgram(() => ({ status: 401, body: { message: "Unauthorized" } }));
    await run(program, ["find", "cars"]);
    expect(process.exitCode).toBe(3);

    delete process.env.DITTOSH_SERVER_URL;
    process.exitCode = undefined;
    const b = buildProgram(() => ({ body: DOCS }));
    await run(b.program, ["find", "cars"]);
    expect(process.exitCode).toBe(3);
    expect(b.calls).toHaveLength(0);
  });
});

describe("server legacy findbyid", () => {
  it("parses an object id and renders the one document", async () => {
    const { program, calls } = buildProgram(() => ({
      body: { id: { a: 1 }, fields: { make: "Kia" }, txnId: 5 },
    }));
    await run(program, [
      "findbyid",
      "cars",
      '{"a":1}',
      "--types",
      "--format-attachment",
      "--txn-id",
      "0",
    ]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(calls[0]!.url).toBe("https://mock.example/app/api/v4/store/findbyid");
    expect(calls[0]!.body).toEqual({
      collection: "cars",
      id: { a: 1 },
      serializedAs: "latestValuesAndTypes",
      formatAttachment: true,
    });
    expect(calls[0]!.headers["X-DITTO-TXN-ID"]).toBe("0");
    expect(JSON.parse(stdout())).toEqual([{ _id: { a: 1 }, make: "Kia" }]);
    expect(stderr()).toContain("(txnId 5)");
  });

  it("no such document → stderr message, exit 1, empty stdout", async () => {
    const { program, calls } = buildProgram(() => ({ body: { txnId: 5 } }));
    await run(program, ["findbyid", "cars", "nope"]);
    expect(calls[0]!.body).toEqual({ collection: "cars", id: "nope" });
    expect(process.exitCode).toBe(1);
    expect(stdout()).toBe("");
    expect(stderr()).toContain('No document with id "nope" in cars');
    expect(stderr()).toContain("txnId 5");
  });

  it("a null id is a usage error", async () => {
    const { program, calls } = buildProgram(() => ({ body: { txnId: 1 } }));
    await run(program, ["findbyid", "cars", "null"]);
    expect(process.exitCode).toBe(2);
    expect(calls).toHaveLength(0);
  });
});

describe("server legacy count", () => {
  it("prints the bare count (v3), txnId on stderr", async () => {
    const { program, calls } = buildProgram(() => ({ body: { count: 12, txnId: 9 } }));
    await run(program, ["count", "cars", "year >= $args.y", "-p", "y=2020", "--txn-id", "3"]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(calls[0]!.url).toBe("https://mock.example/app/api/v3/store/count");
    expect(calls[0]!.body).toEqual({
      collection: "cars",
      query: "year >= $args.y",
      args: { y: 2020 },
    });
    expect(calls[0]!.headers["X-DITTO-TXN-ID"]).toBe("3");
    expect(stdout()).toBe("12");
    expect(stderr()).toContain("(txnId 9)");
  });

  it("--format json prints {count, txnId}; other formats are usage errors", async () => {
    const { program, calls } = buildProgram(() => ({ body: { count: 0, txnId: 9 } }));
    await run(program, ["count", "cars", "--format", "json"]);
    expect(JSON.parse(stdout())).toEqual({ count: 0, txnId: 9 });
    expect(calls[0]!.body).toEqual({ collection: "cars", query: "true" });

    process.exitCode = undefined;
    const b = buildProgram(() => ({ body: { count: 0 } }));
    await run(b.program, ["count", "cars", "--format", "csv"]);
    expect(process.exitCode).toBe(2);
    expect(b.calls).toHaveLength(0);
  });
});

describe("server legacy write", () => {
  const ok = (results: unknown[]) => () => ({ body: { results } });

  it("--upsert with --id and --type sends one upsert command", async () => {
    const { program, calls } = buildProgram(ok([{ method: "upsert", transactionId: 4 }]));
    await run(program, [
      "write",
      "--upsert",
      "cars",
      "--id",
      "c1",
      "--value",
      '{"make":"Ford","views":0}',
      "--type",
      "views=counter",
    ]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(calls[0]!.url).toBe("https://mock.example/app/api/v4/store/write");
    expect(calls[0]!.body).toEqual({
      commands: [
        {
          method: "upsert",
          collection: "cars",
          id: "c1",
          value: { make: "Ford", views: 0 },
          valueTypeOverrides: { views: "counter" },
        },
      ],
    });
    expect(JSON.parse(stdout())).toEqual([{ method: "upsert", transactionId: 4 }]);
    expect(stderr()).toContain("(transactionId 4)");
  });

  it("--upsert --value @file, no id (the server generates one)", async () => {
    const file = path.join(workDir, "doc.json");
    fs.writeFileSync(file, '{"make":"Kia"}');
    const { program, calls } = buildProgram(ok([{ method: "upsert", transactionId: 4 }]));
    await run(program, ["write", "--upsert", "cars", "--value", `@${file}`]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(calls[0]!.body).toEqual({
      commands: [{ method: "upsert", collection: "cars", value: { make: "Kia" } }],
    });
  });

  it("--update builds set + increment commands with args", async () => {
    const { program, calls } = buildProgram(
      ok([{ method: "update", transactionId: 5, updated: 2, error: 0 }]),
    );
    await run(program, [
      "write",
      "--update",
      "cars",
      "--query",
      "make == $args.m",
      "-p",
      "m=Kia",
      "--set",
      'color="blue"',
      "--increment",
      "views=2",
    ]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(calls[0]!.body).toEqual({
      commands: [
        {
          method: "update",
          collection: "cars",
          query: "make == $args.m",
          args: { m: "Kia" },
          commands: [
            { method: "set", path: "color", value: "blue" },
            { method: "increment", path: "views", value: 2 },
          ],
        },
      ],
    });
  });

  it("--remove without -y when not interactive → exit 2, nothing sent", async () => {
    const { program, calls } = buildProgram(ok([]));
    await run(program, ["write", "--remove", "cars", "--query", "year < 2000"]);
    expect(process.exitCode).toBe(2);
    expect(calls).toHaveLength(0);
    expect(stderr()).toContain('Remove documents matching "year < 2000" from cars?');
  });

  it("--remove -y sends the remove", async () => {
    const { program, calls } = buildProgram(
      ok([{ method: "remove", transactionId: 6, deleted: 3 }]),
    );
    await run(program, ["write", "--remove", "cars", "--query", "true", "-y"]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(calls[0]!.body).toEqual({
      commands: [{ method: "remove", collection: "cars", query: "true" }],
    });
  });

  it("--commands @file sends the batch; removes in it need -y", async () => {
    const file = path.join(workDir, "batch.json");
    const batch = [
      { method: "upsert", collection: "cars", id: "a", value: { n: 1 } },
      { method: "remove", collection: "cars", query: "n == 0" },
      { method: "remove", collection: "cars", query: "n == 9" },
    ];
    fs.writeFileSync(file, JSON.stringify({ commands: batch }));
    const blocked = buildProgram(ok([]));
    await run(blocked.program, ["write", "--commands", `@${file}`]);
    expect(process.exitCode).toBe(2);
    expect(blocked.calls).toHaveLength(0);
    expect(stderr()).toContain("Run a batch with 2 remove commands?");

    process.exitCode = undefined;
    const { program, calls } = buildProgram(
      ok([
        { method: "upsert", transactionId: 7 },
        { method: "remove", transactionId: 8, deleted: 0 },
        { method: "remove", transactionId: 9, deleted: 1 },
      ]),
    );
    await run(program, ["write", "--commands", `@${file}`, "-y"]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(calls[0]!.body).toEqual({ commands: batch });
    expect(stderr()).toContain("(transactionIds 7–9)");
  });

  it("failure counters in the results → warnings and exit 1", async () => {
    const { program } = buildProgram(
      ok([{ method: "update", transactionId: 5, updated: 0, error: 0, permissionDenied: 2 }]),
    );
    await run(program, ["write", "--update", "cars", "--query", "true", "--set", "a=1"]);
    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain("warning: command 1 (update): 2 permissionDenied");
  });

  it("a failing multi-command batch warns that it is not atomic", async () => {
    const file = path.join(workDir, "batch.json");
    fs.writeFileSync(
      file,
      JSON.stringify([
        { method: "upsert", collection: "c", value: {} },
        {
          method: "update",
          collection: "c",
          query: "((",
          commands: [{ method: "set", path: "a", value: 1 }],
        },
      ]),
    );
    const { program } = buildProgram(() => ({
      status: 400,
      body: { message: 'Invalid query: `ParseError("Error while parsing: ``")`' },
    }));
    await run(program, ["write", "--commands", `@${file}`]);
    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain("HTTP 400 from Ditto Server");
    expect(stderr()).toContain("not atomic");
  });

  it("a failing single command gets no batch warning; 401 stays exit 3", async () => {
    const bad = buildProgram(() => ({ status: 400, body: { message: "Invalid query" } }));
    await run(bad.program, ["write", "--update", "c", "--query", "((", "--set", "a=1"]);
    expect(process.exitCode).toBe(1);
    expect(stderr()).not.toContain("not atomic");

    process.exitCode = undefined;
    const file = path.join(workDir, "b.json");
    fs.writeFileSync(
      file,
      JSON.stringify([
        { method: "upsert", collection: "c", value: {} },
        { method: "upsert", collection: "c", value: {} },
      ]),
    );
    const unauth = buildProgram(() => ({ status: 401, body: { message: "Unauthorized" } }));
    await run(unauth.program, ["write", "--commands", `@${file}`]);
    expect(process.exitCode).toBe(3);
  });

  it.each([
    [["write"], /pass one of --upsert/],
    [
      ["write", "--upsert", "a", "--remove", "b", "--query", "true"],
      /only one of --upsert, --remove/,
    ],
    [["write", "--upsert", " ", "--value", "{}"], /--upsert needs a collection name/],
    [["write", "--upsert", "c"], /--upsert needs --value/],
    [["write", "--upsert", "c", "--value", "[1]"], /--value must be a JSON object/],
    [["write", "--upsert", "c", "--value", "{x"], /--value must be valid JSON/],
    [
      ["write", "--upsert", "c", "--value", "{}", "--set", "a=1"],
      /--set cannot be used with --upsert/,
    ],
    [
      ["write", "--upsert", "c", "--value", "{}", "--type", "a=map"],
      /counter, register, or attachment/,
    ],
    [["write", "--update", "c", "--set", "a=1"], /--update needs --query/],
    [["write", "--update", "c", "--query", "true"], /at least one --set/],
    [
      ["write", "--update", "c", "--query", "true", "--set", "a=1", "--id", "x"],
      /--id cannot be used/,
    ],
    [
      ["write", "--remove", "c", "--query", "true", "--increment", "a=1"],
      /--increment cannot be used/,
    ],
    [["write", "--commands", "[]"], /non-empty JSON array/],
    [
      ["write", "--commands", '[{"method":"upsert","collection":"c"}]', "-p", "a=1"],
      /--param cannot be used with --commands/,
    ],
    [["write", "--commands", "nope"], /--commands must be valid JSON/],
    [["write", "--upsert", "c", "--value", "{}", "--format", "yaml"], /format/i],
  ])("usage error before any request: %j", async (args, msg) => {
    const { program, calls } = buildProgram(ok([]));
    await run(program, args);
    expect(process.exitCode).toBe(2);
    expect(calls).toHaveLength(0);
    expect(stderr()).toMatch(msg);
  });
});

describe("server legacy help", () => {
  it("marks the group legacy and points to execute", () => {
    const { program } = buildProgram(() => ({ body: {} }));
    const server = program.commands.find((c) => c.name() === "server")!;
    const legacy = server.commands.find((c) => c.name() === "legacy")!;
    let help = "";
    legacy.configureOutput({ writeOut: (s) => (help += s) });
    legacy.outputHelp();
    expect(help).toContain("LEGACY API");
    expect(help).toContain("dittosh server execute");
    expect(help).toContain("$args.<name>, NOT :name");
    expect(legacy.commands.map((c) => c.name())).toEqual(["find", "findbyid", "count", "write"]);
  });
});
