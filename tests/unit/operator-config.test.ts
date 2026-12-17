import { describe, expect, it } from "vitest";
import {
  DEFAULT_OPERATOR_URL,
  isDns1123Label,
  normalizeOperatorUrl,
  OperatorConfigError,
  resolveOperatorConfig,
} from "../../src/operator/config.js";
import { isSecretEnv, redactArgv } from "../../src/support/redact.js";

const TOKEN = "op-token-value-123";

describe("resolveOperatorConfig", () => {
  it("defaults the URL and namespace; token and Big Peer come from env", () => {
    const cfg = resolveOperatorConfig(
      {},
      { DITTOSH_OPERATOR_TOKEN: TOKEN, DITTOSH_OPERATOR_BIG_PEER: "retail" },
      "/nowhere",
      {},
    );
    expect(cfg).toEqual({
      baseUrl: DEFAULT_OPERATOR_URL,
      token: TOKEN,
      namespace: "ditto",
      bigPeer: "retail",
      sources: { url: "default", token: "env", namespace: "default", bigPeer: "env" },
    });
  });

  it("flags > shell env > cwd .env, per value", () => {
    const cfg = resolveOperatorConfig(
      { bigPeer: "from-flag" },
      { DITTOSH_OPERATOR_NAMESPACE: "envns", DITTOSH_OPERATOR_BIG_PEER: "from-env" },
      "/nowhere",
      {
        DITTOSH_OPERATOR_URL: "https://op.example",
        DITTOSH_OPERATOR_TOKEN: TOKEN,
        DITTOSH_OPERATOR_NAMESPACE: "dotns",
      },
    );
    expect(cfg.baseUrl).toBe("https://op.example");
    expect(cfg.namespace).toBe("envns");
    expect(cfg.bigPeer).toBe("from-flag");
    expect(cfg.sources).toEqual({
      url: "dotenv",
      token: "dotenv",
      namespace: "env",
      bigPeer: "flag",
    });
  });

  it("missing token or Big Peer → exit-3 config errors with guidance", () => {
    const noToken = () => resolveOperatorConfig({ bigPeer: "b" }, {}, "/nowhere", {});
    expect(noToken).toThrow(OperatorConfigError);
    expect(noToken).toThrow(/--audience=portal-self-managed/);
    expect(() => resolveOperatorConfig({ operatorToken: TOKEN }, {}, "/nowhere", {})).toThrow(
      /kubectl get bigpeer -A/,
    );
    try {
      noToken();
    } catch (err) {
      expect((err as OperatorConfigError).exitCode).toBe(3);
    }
  });

  it("rejects names that are not Kubernetes labels", () => {
    const base = { operatorToken: TOKEN, bigPeer: "ok" };
    expect(() =>
      resolveOperatorConfig({ ...base, namespace: "Bad_NS" }, {}, "/nowhere", {}),
    ).toThrow(/--namespace "Bad_NS" is not a valid Kubernetes name/);
    expect(() =>
      resolveOperatorConfig({ operatorToken: TOKEN, bigPeer: "x".repeat(64) }, {}, "/nowhere", {}),
    ).toThrow(/--big-peer/);
  });
});

describe("normalizeOperatorUrl", () => {
  it("accepts https anywhere and http on loopback; strips a trailing slash", () => {
    expect(normalizeOperatorUrl("http://localhost:8080/")).toBe("http://localhost:8080");
    expect(normalizeOperatorUrl("http://127.0.0.1:9000")).toBe("http://127.0.0.1:9000");
    expect(normalizeOperatorUrl("op.example.com")).toBe("https://op.example.com");
  });

  it.each([
    ["http://op.example.com", /Refusing cleartext/],
    ["ftp://op.example.com", /only http\(s\)/],
    ["https://u:p@op.example.com", /credentials must not be embedded/],
    ["https://op.example.com/?x=1", /no query string/],
    ["https://", /Invalid operator URL/],
  ])("rejects %s", (raw, msg) => {
    expect(() => normalizeOperatorUrl(raw)).toThrow(msg);
  });
});

describe("operator secrets are redacted", () => {
  it("env names and flags", () => {
    expect(isSecretEnv("DITTOSH_OPERATOR_TOKEN")).toBe(true);
    expect(isSecretEnv("DITTOSH_OPERATOR_URL")).toBe(false);
    expect(isSecretEnv("DITTOSH_OPERATOR_NAMESPACE")).toBe(false);
    expect(isSecretEnv("DITTOSH_OPERATOR_BIG_PEER")).toBe(false);
    const { argv, secrets } = redactArgv([
      "operator",
      "providers",
      "add",
      "app",
      "anon",
      "--operator-token",
      TOKEN,
      "--shared-token=shared-secret-1",
      "--operator-url",
      "http://localhost:8080",
    ]);
    expect(argv).toEqual([
      "operator",
      "providers",
      "add",
      "app",
      "anon",
      "--operator-token",
      "[redacted]",
      "--shared-token=[redacted]",
      "--operator-url",
      "http://localhost:8080",
    ]);
    expect(secrets).toEqual([TOKEN, "shared-secret-1"]);
  });

  it("isDns1123Label", () => {
    expect(isDns1123Label("my-app-1")).toBe(true);
    for (const bad of ["", "-a", "a-", "A", "a_b", "x".repeat(64)])
      expect(isDns1123Label(bad)).toBe(false);
  });
});
