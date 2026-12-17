import { describe, expect, it } from "vitest";
import {
  buildKafkaBridge,
  buildPermission,
  buildProviderConfig,
  parseCollectionQueries,
  parseExpiry,
  requireName,
  validateApiKey,
  validateAuthProviders,
  validateDataBridge,
  validatePermission,
  validateProviderConfig,
  validateReplication,
} from "../../src/operator/bodies.js";
import { ParamError } from "../../src/query/params.js";

const NOW = new Date("2026-12-17T12:00:00Z");
const PERM = {
  read: { everything: true, queriesByCollection: {} },
  write: { everything: false, queriesByCollection: {} },
};

describe("names and expiry", () => {
  it("requireName", () => {
    expect(requireName(" my-app ", "<app>")).toBe("my-app");
    expect(() => requireName("My_App", "<app>")).toThrow(/<app> "My_App" is not a valid name/);
    expect(() => requireName(undefined, "<app>")).toThrow(ParamError);
  });

  it("parseExpiry: durations and ISO dates, future only, second precision", () => {
    expect(parseExpiry("90d", NOW)).toBe("2027-03-17T12:00:00Z");
    expect(parseExpiry("12h", NOW)).toBe("2026-12-18T00:00:00Z");
    expect(parseExpiry("2w", NOW)).toBe("2026-12-31T12:00:00Z");
    expect(parseExpiry("1y", NOW)).toBe("2027-12-17T12:00:00Z");
    expect(parseExpiry("2027-06-30", NOW)).toBe("2027-06-30T00:00:00Z");
    expect(parseExpiry("2027-06-30T10:11:12.999Z", NOW)).toBe("2027-06-30T10:11:12Z");
    expect(() => parseExpiry("2020-01-01", NOW)).toThrow(/must be in the future/);
    expect(() => parseExpiry("0d", NOW)).toThrow(/must be in the future/);
    expect(() => parseExpiry("soon", NOW)).toThrow(/ISO date .* or a duration/);
  });

  it("parseCollectionQueries groups repeated collections", () => {
    expect(
      parseCollectionQueries(["cars=true", "cars=color = 'red'", "orders=a=b"], "--query"),
    ).toEqual({
      cars: ["true", "color = 'red'"],
      orders: ["a=b"],
    });
    expect(parseCollectionQueries(undefined, "--query")).toEqual({});
    expect(() => parseCollectionQueries(["cars="], "--query")).toThrow(
      /--query expects <collection>=<DQL query>/,
    );
    expect(() => parseCollectionQueries(["=true"], "--query")).toThrow(ParamError);
  });
});

describe("permissions", () => {
  it("buildPermission: read all / write none by default", () => {
    expect(buildPermission({})).toEqual({ ...PERM, remoteQuery: false });
  });

  it("buildPermission: modes, queries, remote query, ql version", () => {
    expect(
      buildPermission({
        read: "none",
        write: "all",
        readQuery: ["orders=true"],
        writeQuery: ["orders=owner = 'me'"],
        remoteQuery: true,
        qlVersion: "1",
      }),
    ).toEqual({
      read: { everything: false, queriesByCollection: { orders: ["true"] } },
      write: { everything: true, queriesByCollection: { orders: ["owner = 'me'"] } },
      remoteQuery: true,
      qlVersion: 1,
    });
    expect(() => buildPermission({ read: "some" })).toThrow(/--read must be all or none/);
    expect(() => buildPermission({ qlVersion: "2" })).toThrow(/--ql-version must be 0/);
  });

  it.each([
    [null, /must be an object with read and write/],
    [{ read: PERM.read }, /\.write must be/],
    [{ ...PERM, read: { everything: "yes", queriesByCollection: {} } }, /\.read must be/],
    [
      { ...PERM, read: { everything: true, queriesByCollection: { c: "true" } } },
      /queriesByCollection\.c/,
    ],
    [{ ...PERM, remoteQuery: "no" }, /remoteQuery must be a boolean/],
    [{ ...PERM, qlVersion: 3 }, /qlVersion must be 0 or 1/],
  ])("validatePermission rejects %j", (v, msg) => {
    expect(() => validatePermission(v, "p")).toThrow(msg);
  });

  it("validateApiKey", () => {
    const key = {
      name: "k1",
      expiresAt: "2027-01-01T00:00:00Z",
      permissions: PERM,
      description: null,
    };
    expect(validateApiKey(key, NOW)).toEqual(key);
    expect(() => validateApiKey([], NOW)).toThrow(/an ApiKey/);
    expect(() => validateApiKey({ ...key, name: "K" }, NOW)).toThrow(/--body name/);
    expect(() => validateApiKey({ ...key, expiresAt: 5 }, NOW)).toThrow(/expiresAt/);
    expect(() => validateApiKey({ ...key, expiresAt: "2020-01-01" }, NOW)).toThrow(/future/);
    expect(() => validateApiKey({ ...key, description: 1 }, NOW)).toThrow(/description/);
  });
});

describe("auth providers", () => {
  const anon = { anonymous: { sharedToken: "s", sessionLength: 60, permission: PERM } };

  it("validateProviderConfig accepts the operator's tagged forms", () => {
    const hook = { tokenWebhook: { url: "https://auth.example/d", version: "2" } };
    expect(validateProviderConfig(hook, "p")).toEqual(hook);
    expect(validateProviderConfig(anon, "p")).toEqual(anon);
  });

  it.each([
    [{ type: "webhookUrl", webhookUrl: "https://x" }, /must be \{"tokenWebhook"/],
    [{}, /must be \{"tokenWebhook"/],
    [{ tokenWebhook: { url: "x" } }, /url must be an http\(s\) URL/],
    [{ tokenWebhook: { url: "https://x", version: 2 } }, /version must be a string/],
    [{ anonymous: { ...anon.anonymous, sharedToken: "" } }, /sharedToken/],
    [{ anonymous: { ...anon.anonymous, sessionLength: 0 } }, /sessionLength/],
    [{ anonymous: { ...anon.anonymous, permission: "{}" } }, /permission must be an object/],
    [{ tokenWebhook: { url: "https://x" }, anonymous: anon.anonymous }, /must be \{"tokenWebhook"/],
  ])("validateProviderConfig rejects %j", (v, msg) => {
    expect(() => validateProviderConfig(v, "p")).toThrow(msg);
  });

  it("validateAuthProviders checks each entry", () => {
    expect(validateAuthProviders({ a: anon })).toEqual({ a: anon });
    expect(() => validateAuthProviders([])).toThrow(/\{providerName: config\}/);
    expect(() => validateAuthProviders({ " ": anon })).toThrow(/empty provider name/);
    expect(() => validateAuthProviders({ h: { tokenWebhook: {} } })).toThrow(
      /--auth-providers\.h\.tokenWebhook\.url/,
    );
  });

  it("buildProviderConfig from flags", () => {
    expect(buildProviderConfig({ webhookUrl: "https://auth.example/d" })).toEqual({
      tokenWebhook: { url: "https://auth.example/d" },
    });
    expect(buildProviderConfig({ webhookUrl: "https://a", webhookVersion: "v2" })).toEqual({
      tokenWebhook: { url: "https://a", version: "v2" },
    });
    expect(buildProviderConfig({ anonymous: true, sharedToken: "t" })).toEqual({
      anonymous: {
        sharedToken: "t",
        sessionLength: 86_400,
        permission: { ...PERM, remoteQuery: false },
      },
    });
    expect(
      buildProviderConfig({
        anonymous: true,
        sharedToken: "t",
        sessionLength: "60",
        permission: PERM,
      }),
    ).toEqual({ anonymous: { sharedToken: "t", sessionLength: 60, permission: PERM } });
    expect(() => buildProviderConfig({})).toThrow(/either --webhook-url/);
    expect(() => buildProviderConfig({ webhookUrl: "https://a", anonymous: true })).toThrow(
      /either/,
    );
    expect(() => buildProviderConfig({ anonymous: true })).toThrow(/--shared-token/);
    expect(() =>
      buildProviderConfig({ anonymous: true, sharedToken: "t", sessionLength: "1.5" }),
    ).toThrow(/--session-length/);
  });
});

describe("replications and data bridges", () => {
  it("validateReplication", () => {
    const r = { name: "r1", connections: ["bp2:4040"], queriesByCollection: { cars: ["true"] } };
    expect(validateReplication(r, { requireName: true })).toEqual(r);
    expect(validateReplication({ connections: null }, { requireName: false })).toEqual({
      connections: null,
    });
    expect(() => validateReplication("x", { requireName: false })).toThrow(/a replication/);
    expect(() => validateReplication({}, { requireName: true })).toThrow(/--body name/);
    expect(() => validateReplication({ connections: [""] }, { requireName: false })).toThrow(
      /addresses/,
    );
    expect(() =>
      validateReplication({ connections: ["a:1", "a:1"] }, { requireName: false }),
    ).toThrow(/repeat/);
    expect(() =>
      validateReplication({ queriesByCollection: { c: [1] } }, { requireName: false }),
    ).toThrow(/queriesByCollection\.c/);
  });

  it("buildKafkaBridge from flags", () => {
    expect(
      buildKafkaBridge("b1", {
        source: ["orders=status = 'done'", "cars=true"],
        streamType: "typed",
        partitions: "3",
        displayName: "Orders",
        description: "d",
      }),
    ).toEqual({
      name: "b1",
      displayName: "Orders",
      description: "d",
      bridge: {
        kafka: {
          source: [
            { collection: "orders", query: "status = 'done'" },
            { collection: "cars", query: "true" },
          ],
          streamType: "typed",
          topicPartitions: 3,
        },
      },
    });
    expect(buildKafkaBridge("b2", {})).toEqual({ name: "b2", bridge: { kafka: {} } });
    expect(() => buildKafkaBridge("b", { streamType: "raw" })).toThrow(/streamType/);
    expect(() => buildKafkaBridge("b", { partitions: "0" })).toThrow(/topicPartitions/);
    expect(() => buildKafkaBridge("b", { partitions: "x" })).toThrow(/topicPartitions/);
  });

  it.each([
    [[], /a data bridge/],
    [{ name: "b" }, /bridge must be/],
    [{ name: "b", bridge: { kafka: {}, mongoConnector: {} } }, /bridge must be/],
    [{ name: "b", bridge: { kafka: { source: [{ collection: "c" }] } } }, /source must be/],
    [{ name: "b", bridge: { mongoConnector: { database: "d" } } }, /needs connectionSecret/],
  ])("validateDataBridge rejects %j", (v, msg) => {
    expect(() => validateDataBridge(v)).toThrow(msg);
  });

  it("validateDataBridge accepts a Mongo connector", () => {
    const m = {
      name: "m1",
      bridge: {
        mongoConnector: {
          connectionSecret: { kubernetesSecret: { name: "mongo" } },
          database: "db",
          collections: { cars: { fields: ["_id"], initialSync: false, mode: "native" } },
        },
      },
    };
    expect(validateDataBridge(m)).toEqual(m);
  });
});
