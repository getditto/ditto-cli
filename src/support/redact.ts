import os from "node:os";

export interface RedactOptions {
  /** Home directory shown as `~` (default: os.homedir()). */
  home?: string;
  /** Values never written to a report (tokens, license strings). */
  secrets?: (string | undefined)[];
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Build a redactor for diagnostic text: secrets → `[redacted]`, the home
 * directory → `~`. Short secrets (< 8 chars) are skipped: replacing them
 * would mangle ordinary words without protecting anything.
 */
export function makeRedactor(opts: RedactOptions = {}): (text: string) => string {
  const home = opts.home ?? os.homedir();
  const secrets = [
    ...new Set((opts.secrets ?? []).filter((s): s is string => !!s && s.length >= 8)),
  ]
    // Longest first, so a secret that contains another is replaced whole.
    .sort((a, b) => b.length - a.length);
  const secretRe = secrets.length > 0 ? new RegExp(secrets.map(escapeRe).join("|"), "g") : null;
  // Only a whole path component: `/Users/al` must not touch `/Users/alex`.
  const homeRe =
    home && home.length > 1 ? new RegExp(`${escapeRe(home)}(?=$|[\\\\/"'\\s:)])`, "g") : null;
  return (text) => {
    let out = text;
    if (secretRe) out = out.replace(secretRe, "[redacted]");
    if (homeRe) out = out.replace(homeRe, "~");
    return out;
  };
}

/** Env vars whose values are credentials: reports say only whether they're set. */
export const SECRET_ENV = [
  "OFFLINE_TOKEN",
  "DQL_OFFLINE_LICENSE",
  "DATABASE_ID",
  "DITTO_APP_ID",
  "DITTOSH_GITHUB_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
];

/** Names that look like credentials (e.g. a future DITTOSH_*_TOKEN), hidden too. */
const SECRET_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|LICENSE|CREDENTIAL|API_?KEY|PRIVATE_?KEY|AUTH/i;

/** URLs are not credentials even when the name matches (`--auth-url`); userinfo in them is rejected upstream. */
const URL_NAME = /(^|[_-])URL$/i;

/** True for an env var whose value must never appear in a report. */
export function isSecretEnv(name: string): boolean {
  return SECRET_ENV.includes(name) || (SECRET_NAME.test(name) && !URL_NAME.test(name));
}

/** Values of every credential-like env var, for the redactor to scrub anywhere. */
export function secretEnvValues(env: NodeJS.ProcessEnv = process.env): string[] {
  return Object.entries(env)
    .filter(([k, v]) => v && isSecretEnv(k))
    .map(([, v]) => v as string);
}

/**
 * Hide the values of credential flags in a command line (`--api-key <key>`,
 * `--api-key=<key>`, any flag whose name looks like a credential). Replaces by
 * position, so keys shorter than the redactor's 8-character floor are hidden
 * too. `secrets` lists the hidden values, to scrub them from other text.
 */
export function redactArgv(argv: string[]): { argv: string[]; secrets: string[] } {
  const out = [...argv];
  const secrets: string[] = [];
  for (let i = 0; i < out.length; i++) {
    const m = /^(--?[A-Za-z][\w-]*)(?:=(.*))?$/s.exec(out[i] as string);
    if (!m?.[1] || !isSecretEnv(m[1].replace(/^-+/, "").replace(/-/g, "_"))) continue;
    if (m[2] !== undefined) {
      secrets.push(m[2]);
      out[i] = `${m[1]}=[redacted]`;
    } else if (i + 1 < out.length) {
      secrets.push(out[i + 1] as string);
      out[++i] = "[redacted]";
    }
  }
  return { argv: out, secrets };
}
