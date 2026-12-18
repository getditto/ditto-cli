import { describe, expect, it } from "vitest";
import { ParamError } from "../../src/query/params.js";
import { type FetchLike, PortalApiError, PortalClient } from "../../src/server/client.js";
import {
  buildUpdateCommands,
  documentsToRows,
  parseDocumentId,
  parseLooseJson,
  parsePathValue,
  parseSort,
  parseTypeOverrides,
  transactionNote,
  validateWriteCommands,
  writeFailures,
} from "../../src/server/legacy.js";

describe("legacy flag parsing", () => {
  it("parseLooseJson: JSON with a string fallback", () => {
    expect(parseLooseJson("42")).toBe(42);
    expect(parseLooseJson('{"a":1}')).toEqual({ a: 1 });
    expect(parseLooseJson('"42"')).toBe("42");
    expect(parseLooseJson("abc")).toBe("abc");
  });

  it("parseDocumentId: strings, numbers, objects; rejects empty, null, booleans", () => {
    expect(parseDocumentId("c1", "<id>")).toBe("c1");
    expect(parseDocumentId("7", "<id>")).toBe(7);
    expect(parseDocumentId('{"a":1,"b":"x"}', "<id>")).toEqual({ a: 1, b: "x" });
    expect(() => parseDocumentId("  ", "<id>")).toThrow(ParamError);
    expect(() => parseDocumentId("null", "--id")).toThrow(/--id must be a string, number/);
    expect(() => parseDocumentId("true", "--id")).toThrow(ParamError);
  });

  it("parseSort: property with optional direction, in order", () => {
    expect(parseSort(undefined)).toBeUndefined();
    expect(parseSort([])).toBeUndefined();
    expect(parseSort(["year:DESC", "name", "a.b:asc"])).toEqual([
      { property: "year", direction: "desc" },
      { property: "name", direction: "asc" },
      { property: "a.b", direction: "asc" },
    ]);
    expect(() => parseSort([":desc"])).toThrow(/--sort expects/);
  });

  it("parsePathValue: path=value with a JSON value", () => {
    expect(parsePathValue("color=blue", "--set")).toEqual({ path: "color", value: "blue" });
    expect(parsePathValue("n=3", "--set")).toEqual({ path: "n", value: 3 });
    expect(parsePathValue('a.b={"x":1}', "--set")).toEqual({ path: "a.b", value: { x: 1 } });
    expect(parsePathValue("eq==x", "--set")).toEqual({ path: "eq", value: "=x" });
    expect(() => parsePathValue("=1", "--set")).toThrow(/--set expects <path>=<value>/);
    expect(() => parsePathValue("nope", "--set")).toThrow(ParamError);
  });

  it("parseTypeOverrides: counter/register/attachment only", () => {
    expect(parseTypeOverrides(undefined)).toBeUndefined();
    expect(parseTypeOverrides(["views=counter", "doc=attachment"])).toEqual({
      views: "counter",
      doc: "attachment",
    });
    expect(() => parseTypeOverrides(["views=map"])).toThrow(/counter, register, or attachment/);
  });

  it("buildUpdateCommands: --set then --increment; at least one", () => {
    expect(buildUpdateCommands({ set: ['color="blue"'], increment: ["views=2"] })).toEqual([
      { method: "set", path: "color", value: "blue" },
      { method: "increment", path: "views", value: 2 },
    ]);
    expect(() => buildUpdateCommands({ increment: ["views=x"] })).toThrow(/must be a number/);
    expect(() => buildUpdateCommands({})).toThrow(/at least one --set/);
  });
});

describe("validateWriteCommands", () => {
  const upsert = { method: "upsert", collection: "cars", value: { a: 1 } };

  it("accepts a bare array or {commands}", () => {
    expect(validateWriteCommands([upsert])).toEqual([upsert]);
    expect(validateWriteCommands({ commands: [upsert] })).toEqual([upsert]);
  });

  it.each([
    [[], /non-empty JSON array/],
    [{ commands: [] }, /non-empty JSON array/],
    ["x", /non-empty JSON array/],
    [[1], /\[0\] must be an object/],
    [[{ method: "insert", collection: "c" }], /method must be update, upsert, or remove/],
    [[{ method: "remove", collection: " ", query: "true" }], /collection must be a non-empty/],
    [[{ method: "remove", collection: "c" }], /query must be a non-empty string \(remove\)/],
    [[{ method: "update", collection: "c", query: "true" }], /commands must be a non-empty array/],
    [[{ method: "upsert", collection: "c", value: [1] }], /value must be a JSON object/],
    [[upsert, { method: "upsert", collection: "c" }], /\[1\]\.value/],
  ])("rejects %j", (input, msg) => {
    expect(() => validateWriteCommands(input)).toThrow(msg);
  });
});

describe("legacy result helpers", () => {
  it("documentsToRows: _id first; the document id wins over a field named _id", () => {
    const rows = documentsToRows([
      { id: "c1", fields: { name: "Ada" } },
      { id: { a: 1 }, fields: { _id: "shadow", n: 2 } },
    ]);
    expect(rows).toEqual([
      { _id: "c1", name: "Ada" },
      { _id: { a: 1 }, n: 2 },
    ]);
    expect(Object.keys(rows[1]!)[0]).toBe("_id");
  });

  it("writeFailures: only non-zero failure counters", () => {
    expect(
      writeFailures([
        { method: "update", transactionId: 1, updated: 2, error: 0 },
        { method: "remove", transactionId: 2, deleted: 0, permissionDenied: 3, internalError: 1 },
        { transactionId: 3, error: 1 },
      ]),
    ).toEqual([
      "command 2 (remove): 3 permissionDenied, 1 internalError",
      "command 3 (?): 1 error",
    ]);
  });

  it("transactionNote: one id, a range, or nothing", () => {
    expect(transactionNote([])).toBeUndefined();
    expect(transactionNote([{ method: "upsert" }])).toBeUndefined();
    expect(transactionNote([{ transactionId: 7 }])).toBe("transactionId 7");
    expect(transactionNote([{ transactionId: 9 }, { transactionId: 7 }])).toBe(
      "transactionIds 7–9",
    );
  });
});

describe("PortalClient legacy methods", () => {
  function client(status: number, body: unknown) {
    const calls: { url: string; headers: Record<string, string>; body: unknown }[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body as string) });
      const text = typeof body === "string" ? body : JSON.stringify(body);
      return { status, statusText: "", headers: { get: () => null }, text: async () => text };
    };
    return {
      calls,
      c: new PortalClient({
        baseUrl: "https://h.example/app",
        apiKey: "secret-key-123",
        fetchImpl,
      }),
    };
  }

  it("find: v4 path, body as given, txn header", async () => {
    const { c, calls } = client(200, { documents: [{ id: "a", fields: {} }], txnId: 5 });
    const res = await c.legacyFind("cars", "true", { limit: 2 }, { txnId: 9 });
    expect(res.documents).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://h.example/app/api/v4/store/find");
    expect(calls[0]!.body).toEqual({ collection: "cars", query: "true", limit: 2 });
    expect(calls[0]!.headers["X-DITTO-TXN-ID"]).toBe("9");
  });

  it.each<[unknown, string]>([
    [{}, "documents missing"],
    [{ documents: [{ id: "a" }] }, "no fields"],
    [{ documents: [{ fields: {} }] }, "no id"],
    [{ documents: [{ id: "a", fields: [] }] }, "fields is an array"],
    [{ documents: [null] }, "null document"],
    ["<html>", "HTML"],
  ])("find fails closed on %j (%s)", async (body, _why) => {
    const { c } = client(200, body);
    await expect(c.legacyFind("cars", "true")).rejects.toThrow(/Invalid response.*find response/);
  });

  it("findbyid: missing document answers {txnId}; malformed fails closed", async () => {
    expect(await client(200, { txnId: 3 }).c.legacyFindById("cars", "x")).toEqual({ txnId: 3 });
    const { c, calls } = client(200, { id: { a: 1 }, fields: { n: 1 }, txnId: 3 });
    expect((await c.legacyFindById("cars", { a: 1 })).fields).toEqual({ n: 1 });
    expect(calls[0]!.url).toBe("https://h.example/app/api/v4/store/findbyid");
    expect(calls[0]!.body).toEqual({ collection: "cars", id: { a: 1 } });
    await expect(client(200, { id: "a", fields: {} }).c.legacyFindById("c", "a")).rejects.toThrow(
      /findbyid response/,
    );
    await expect(client(200, { txnId: 1, fields: {} }).c.legacyFindById("c", "a")).rejects.toThrow(
      /findbyid response/,
    );
  });

  it("count: v3 path; args only when given; fails closed without a numeric count", async () => {
    const { c, calls } = client(200, { count: 4, txnId: 2 });
    expect(await c.legacyCount("cars", "true")).toEqual({ count: 4, txnId: 2 });
    await c.legacyCount("cars", "n > $args.n", { n: 1 });
    expect(calls[0]!.url).toBe("https://h.example/app/api/v3/store/count");
    expect(calls[0]!.body).toEqual({ collection: "cars", query: "true" });
    expect(calls[1]!.body).toEqual({ collection: "cars", query: "n > $args.n", args: { n: 1 } });
    await expect(client(200, { count: "4" }).c.legacyCount("c", "true")).rejects.toThrow(
      /count response/,
    );
  });

  it("write: {commands}; results must be an array of objects", async () => {
    const { c, calls } = client(200, { results: [{ method: "upsert", transactionId: 1 }] });
    const cmds = [{ method: "upsert" as const, collection: "c", value: {} }];
    expect(await c.legacyWrite(cmds)).toEqual([{ method: "upsert", transactionId: 1 }]);
    expect(calls[0]!.url).toBe("https://h.example/app/api/v4/store/write");
    expect(calls[0]!.body).toEqual({ commands: cmds });
    await expect(client(200, { results: [1] }).c.legacyWrite(cmds)).rejects.toThrow(
      /write response/,
    );
    await expect(client(200, {}).c.legacyWrite(cmds)).rejects.toThrow(/write response/);
  });

  it("a :name placeholder gets the $args hint (only on legacy routes)", async () => {
    const body = { message: 'Invalid query: `ParseError("Error while parsing: `== :n`")`' };
    const err = await client(400, body)
      .c.legacyFind("c", "n == :n")
      .catch((e) => e);
    expect(err).toBeInstanceOf(PortalApiError);
    expect(err.exitCode).toBe(1);
    expect(err.message).toContain("$args.name, not :name");
    expect(
      PortalClient.errorHint(400, undefined, "POST", "/api/v5/store/execute", JSON.stringify(body)),
    ).toBeUndefined();
    // A parse error without a placeholder gets no hint.
    expect(
      PortalClient.errorHint(
        400,
        undefined,
        "POST",
        "/api/v3/store/count",
        '{"message":"Invalid query: `ParseError(\\"Error while parsing: ``\\")`"}',
      ),
    ).toBeUndefined();
  });
});
