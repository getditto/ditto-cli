import { describe, expect, it } from "vitest";
import { HttpApiError, HttpConnectionError } from "../../src/http/core.js";
import { backoffMs, getAttachmentWithWait } from "../../src/server/attachments.js";

/** A fake clock: sleep advances it, so retries run instantly and deterministically. */
function fakeClock() {
  let t = 1_000_000;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => t,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    },
  };
}

function getter(script: (Buffer | Error)[]) {
  const versions: (string | undefined)[] = [];
  return {
    versions,
    client: {
      async getAttachment(_id: string, version?: "v4" | "v5") {
        versions.push(version);
        const next = script.shift();
        if (next instanceof Error) throw next;
        return next ?? Buffer.from("");
      },
    },
  };
}

const notFound = () => new HttpApiError(404, "HTTP 404 Not Found: Attachment not found");

describe("attachment --wait backoff", () => {
  it("backs off 0.5 s doubling, capped at 5 s", () => {
    expect([0, 1, 2, 3, 4, 5].map(backoffMs)).toEqual([500, 1000, 2000, 4000, 5000, 5000]);
  });

  it("returns at once when the blob is there", async () => {
    const clock = fakeClock();
    const g = getter([Buffer.from("ok")]);
    const bytes = await getAttachmentWithWait(g.client, "id", { waitMs: 10_000, ...clock });
    expect(bytes.toString()).toBe("ok");
    expect(clock.sleeps).toEqual([]);
  });

  it("retries 404s with backoff until the blob arrives; announces once", async () => {
    const clock = fakeClock();
    const g = getter([notFound(), notFound(), notFound(), Buffer.from("late")]);
    const waiting: number[] = [];
    const bytes = await getAttachmentWithWait(g.client, "id", {
      waitMs: 30_000,
      version: "v4",
      onWaiting: (ms) => waiting.push(ms),
      ...clock,
    });
    expect(bytes.toString()).toBe("late");
    expect(clock.sleeps).toEqual([500, 1000, 2000]);
    expect(waiting).toEqual([30_000]);
    expect(g.versions).toEqual(["v4", "v4", "v4", "v4"]);
  });

  it("gives up at the deadline with a 404 that says how long it waited", async () => {
    const clock = fakeClock();
    const g = getter(Array.from({ length: 50 }, notFound));
    const err = await getAttachmentWithWait(g.client, "id", { waitMs: 3_000, ...clock }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(HttpApiError);
    expect((err as HttpApiError).status).toBe(404);
    expect((err as HttpApiError).exitCode).toBe(1);
    expect((err as Error).message).toContain("still missing after waiting 3s");
    // 500 + 1000, then the last sleep is clipped to the 1500 ms left.
    expect(clock.sleeps).toEqual([500, 1000, 1500]);
  });

  it("waitMs 0 is one attempt: the original 404, no sleep", async () => {
    const clock = fakeClock();
    const original = notFound();
    const g = getter([original]);
    const err = await getAttachmentWithWait(g.client, "id", { waitMs: 0, ...clock }).catch(
      (e: unknown) => e,
    );
    expect(err).toBe(original);
    expect(clock.sleeps).toEqual([]);
  });

  it("does not retry other errors", async () => {
    const clock = fakeClock();
    const g = getter([new HttpApiError(401, "nope"), Buffer.from("x")]);
    await expect(
      getAttachmentWithWait(g.client, "id", { waitMs: 10_000, ...clock }),
    ).rejects.toThrow("nope");
    const g2 = getter([new HttpConnectionError("refused")]);
    await expect(
      getAttachmentWithWait(g2.client, "id", { waitMs: 10_000, ...clock }),
    ).rejects.toBeInstanceOf(HttpConnectionError);
    expect(clock.sleeps).toEqual([]);
  });

  it("uses real timers by default", async () => {
    const g = getter([notFound(), Buffer.from("y")]);
    const start = Date.now();
    const bytes = await getAttachmentWithWait(g.client, "id", { waitMs: 5_000 });
    expect(bytes.toString()).toBe("y");
    expect(Date.now() - start).toBeGreaterThanOrEqual(450);
  });
});
