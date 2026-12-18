import crypto from "node:crypto";

/**
 * Secrets `cluster init` generates. The BigPeerApiKey manifest carries only an
 * scrypt hash; the raw key goes into the 0600 .env and nowhere else.
 *
 * Key layout (from the operator's own keys and the guide's published pair):
 * a 10-character prefix (unique per Big Peer), a fixed 10-character segment,
 * then a 40-character body. The hash covers only the body:
 *   $scrypt$ln=15,r=8,p=1$<salt b64>$<hash b64>   (N=2^15, r=8, p=1, 32 bytes, unpadded)
 */

export const KEY_SEGMENT = "tlf9zS1wh8";

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** Uniform alphanumeric string (rejection sampling: no modulo bias). */
export function randomAlnum(
  length: number,
  random: (n: number) => Buffer = crypto.randomBytes,
): string {
  let out = "";
  while (out.length < length) {
    for (const b of random(length * 2)) {
      if (b < 248 && out.length < length) out += ALNUM[b % 62];
    }
  }
  return out;
}

const b64 = (buf: Buffer) => buf.toString("base64").replace(/=+$/, "");

/** The `$scrypt$…` hash of a key body, with a given salt (tests) or a random one. */
export function hashKeyBody(body: string, salt: Buffer = crypto.randomBytes(16)): string {
  const hash = crypto.scryptSync(body, salt, 32, {
    N: 2 ** 15,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024,
  });
  return `$scrypt$ln=15,r=8,p=1$${b64(salt)}$${b64(hash)}`;
}

export interface GeneratedApiKey {
  /** What clients send as the bearer: prefix + segment + body. */
  raw: string;
  prefix: string;
  hash: string;
}

export function generateApiKey(
  random: (n: number) => Buffer = crypto.randomBytes,
): GeneratedApiKey {
  const prefix = randomAlnum(10, random);
  const body = randomAlnum(40, random);
  return { raw: `${prefix}${KEY_SEGMENT}${body}`, prefix, hash: hashKeyBody(body, random(16)) };
}

/** A shared token for the playground provider (hex, 32 chars). */
export function generateSharedToken(random: (n: number) => Buffer = crypto.randomBytes): string {
  return random(16).toString("hex");
}
