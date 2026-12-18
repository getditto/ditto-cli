import { HttpApiError } from "../http/core.js";
import type { AttachmentApiVersion } from "./client.js";

/**
 * `server attachment get --wait`: a document's attachment token usually reaches
 * Ditto Server before the blob does, and until the blob lands the download
 * endpoint answers 404 (docs.ditto.live/cloud/http-api/attachments). An ID that
 * never existed answers the same 404, so retries stop at a deadline.
 */

export interface AttachmentGetter {
  getAttachment(id: string, version?: AttachmentApiVersion): Promise<Buffer>;
}

export interface WaitOptions {
  version?: AttachmentApiVersion;
  /** Total time to keep retrying 404s; 0 = one attempt (no retry). */
  waitMs: number;
  /** Called once, before the first retry, with the deadline in ms. */
  onWaiting?: (waitMs: number) => void;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Backoff between attempts: 0.5 s, doubling, capped at 5 s. */
export function backoffMs(attempt: number): number {
  return Math.min(500 * 2 ** attempt, 5_000);
}

export async function getAttachmentWithWait(
  client: AttachmentGetter,
  id: string,
  opts: WaitOptions,
): Promise<Buffer> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const deadline = now() + opts.waitMs;
  for (let attempt = 0; ; attempt++) {
    try {
      return await client.getAttachment(id, opts.version);
    } catch (err) {
      if (!(err instanceof HttpApiError) || err.status !== 404) throw err;
      const remaining = deadline - now();
      if (remaining <= 0) {
        if (opts.waitMs <= 0) throw err;
        throw new HttpApiError(
          404,
          `${err.message} (still missing after waiting ${Math.round(opts.waitMs / 1000)}s; ` +
            "an ID that does not exist looks the same)",
        );
      }
      if (attempt === 0) opts.onWaiting?.(opts.waitMs);
      await sleep(Math.min(backoffMs(attempt), remaining));
    }
  }
}
