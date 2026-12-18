import { describe, expect, it } from "vitest";
import {
  type FetchLike,
  HttpApiError,
  HttpConnectionError,
  HttpCore,
  HttpTimeoutError,
  parseErrorBody,
} from "../../src/http/core.js";

function core(
  reply: { status?: number; text?: string } | Error,
  extra: Partial<ConstructorParameters<typeof HttpCore>[0]> = {},
) {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    seen.push({ url, headers: init.headers });
    if (reply instanceof Error) throw reply;
    return {
      status: reply.status ?? 200,
      statusText: "",
      headers: { get: () => null },
      text: async () => reply.text ?? "",
    };
  };
  const http = new HttpCore({
    baseUrl: "https://op.example/",
    bearer: "operator-token-123",
    service: "the Ditto Operator",
    fetchImpl,
    ...extra,
  });
  return { http, seen };
}

describe("parseErrorBody", () => {
  it.each([
    ["gateway {message}", { message: "Request Timeout" }, { message: "Request Timeout" }],
    ["DQL {error:{description}}", { error: { description: "bad DQL" } }, { message: "bad DQL" }],
    [
      "documented {error:{code,message,data}} (numeric code is the HTTP status, not reported)",
      { error: { code: 400, message: "Invalid query", data: { at: 3 } } },
      { message: "Invalid query" },
    ],
    [
      "documented envelope with a string code",
      { error: { code: "INVALID_FILTER", message: "bad filter" } },
      { code: "INVALID_FILTER", message: "bad filter" },
    ],
    ["RBAC {code} only", { code: "ADMIN_REQUIRED" }, { code: "ADMIN_REQUIRED", message: "" }],
    [
      "operator {error, message}",
      { error: "Unprocessable Entity", message: "name: lowercase RFC 1123 label" },
      { message: "name: lowercase RFC 1123 label" },
    ],
    ["operator {error} only", { error: "Not Found" }, { message: "Not Found" }],
  ])("%s", (_name, data, want) => {
    expect(parseErrorBody(data, JSON.stringify(data))).toEqual(want);
  });

  it("falls back to the trimmed raw text for non-JSON bodies", () => {
    expect(parseErrorBody(undefined, "  upstream connect error \n")).toEqual({
      message: "upstream connect error",
    });
    expect(parseErrorBody({}, "")).toEqual({ message: "" });
  });
});

describe("HttpCore", () => {
  it("names its service in API errors and applies the hint", async () => {
    const { http } = core(
      { status: 422, text: '{"error":"Unprocessable Entity","message":"bad name"}' },
      {
        errorHint: (status) => (status === 422 ? "names are lowercase RFC 1123 labels" : undefined),
      },
    );
    const err = await http.request("POST", "/x").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpApiError);
    expect((err as HttpApiError).message).toBe(
      "HTTP 422 from the Ditto Operator: bad name — names are lowercase RFC 1123 labels",
    );
    expect((err as HttpApiError).exitCode).toBe(1);
  });

  it("sends the bearer token and caller headers, and the bearer always wins", async () => {
    const { http, seen } = core({ text: "{}" });
    await http.request("GET", "/a", {
      headers: { Authorization: "Bearer spoofed", "X-Extra": "1" },
      query: { limit: 5, cursor: undefined, empty: "" },
    });
    expect(seen[0]!.url).toBe("https://op.example/a?limit=5");
    expect(seen[0]!.headers).toEqual({
      Authorization: "Bearer operator-token-123",
      "X-Extra": "1",
    });
  });

  it("maps transport failures and redacts the bearer from them", async () => {
    const refused = Object.assign(new Error("fetch failed"), {
      cause: new Error("connect ECONNREFUSED operator-token-123"),
    });
    const conn = await core(refused)
      .http.request("GET", "/a")
      .catch((e: unknown) => e);
    expect(conn).toBeInstanceOf(HttpConnectionError);
    expect((conn as Error).message).toBe(
      "Cannot reach https://op.example — connect ECONNREFUSED ***",
    );

    const timeout = Object.assign(new Error("t"), { name: "TimeoutError" });
    const late = await core(timeout, { timeoutMs: 2000 })
      .http.request("GET", "/a")
      .catch((e: unknown) => e);
    expect(late).toBeInstanceOf(HttpTimeoutError);
    expect((late as Error).message).toContain("No response within 2s from https://op.example");
  });

  it("requestBytes parses error bodies like request()", async () => {
    const { http } = core({ status: 404, text: '{"message":"Attachment not found"}' });
    const err = await http.requestBytes("GET", "/blob").catch((e: unknown) => e);
    expect((err as Error).message).toBe("HTTP 404 from the Ditto Operator: Attachment not found");
  });

  it("assertResponseShape names the service", () => {
    const { http } = core({});
    expect(() => http.assertResponseShape(200, "<html>", "an app list", () => true)).toThrow(
      "Invalid response from the Ditto Operator (expected an app list)",
    );
  });
});
