import {
  type FetchLike,
  HttpApiError,
  HttpConnectionError,
  HttpTimeoutError,
} from "../../../http/core.js";
import { OperatorClient } from "../../../operator/client.js";
import {
  type OperatorConfig,
  OperatorConfigError,
  type OperatorSource,
  operatorTokenExpiry,
  resolveOperatorConfig,
} from "../../../operator/config.js";
import { relativeTime } from "../../../server/config.js";

/**
 * `dittosh operator doctor`: config → connection → auth (GET …/app). Logic
 * here (injectable) so unit tests need no network; the command only renders.
 */

export interface OperatorDoctorCheck {
  ok: boolean;
  label: string;
  detail: string;
}

export interface OperatorDoctorOptions {
  operatorUrl?: string;
  operatorToken?: string;
  namespace?: string;
  bigPeer?: string;
  now?: Date;
  fetchImpl?: FetchLike;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

const LABEL: Record<OperatorSource, string> = {
  flag: "flag",
  env: "shell env",
  dotenv: "cwd .env",
  default: "default",
};

function describeToken(config: OperatorConfig, now: Date): string {
  const source = LABEL[config.sources.token];
  const exp = operatorTokenExpiry(config.token);
  if (!exp) return `token set (${source}), expiry unknown (not a JWT)`;
  const expired = exp.getTime() <= now.getTime();
  return `token set (${source}), ${expired ? "EXPIRED" : "expires"} ${exp.toISOString()} (${relativeTime(exp, now)})`;
}

const skipped = (label: string, why: string): OperatorDoctorCheck => ({
  ok: false,
  label,
  detail: `skipped — ${why}`,
});

export async function collectOperatorDoctorChecks(
  opts: OperatorDoctorOptions = {},
): Promise<OperatorDoctorCheck[]> {
  let config: OperatorConfig;
  try {
    config = resolveOperatorConfig(opts, opts.env, opts.cwd);
  } catch (err) {
    if (err instanceof OperatorConfigError) {
      return [
        { ok: false, label: "config", detail: err.message },
        skipped("connection", "no configuration"),
        skipped("auth", "no configuration"),
      ];
    }
    throw err;
  }
  const now = opts.now ?? new Date();
  const checks: OperatorDoctorCheck[] = [
    {
      ok: true,
      label: "config",
      detail:
        `url ${config.baseUrl} (${LABEL[config.sources.url]}) · ${describeToken(config, now)} · ` +
        `namespace ${config.namespace} (${LABEL[config.sources.namespace]}) · ` +
        `big peer ${config.bigPeer} (${LABEL[config.sources.bigPeer]})`,
    },
  ];
  const client = new OperatorClient({ ...config, fetchImpl: opts.fetchImpl });
  try {
    const apps = await client.listApps();
    checks.push({ ok: true, label: "connection", detail: `reached ${config.baseUrl}` });
    const n = apps.data.length;
    checks.push({
      ok: true,
      label: "auth",
      detail:
        `token accepted — ${n} app${n === 1 ? "" : "s"} on ${config.namespace}/${config.bigPeer}` +
        (n === 0
          ? " (none: if you expected some, check --big-peer; the operator lists an unknown Big Peer as empty)"
          : ` (${apps.data.map((a) => a.name).join(", ")})`),
    });
  } catch (err) {
    if (err instanceof HttpConnectionError || err instanceof HttpTimeoutError) {
      checks.push({
        ok: false,
        label: "connection",
        detail: `${err.message} — is the port-forward running? (kubectl -n <ns> port-forward svc/ditto-operator 8080:80)`,
      });
      checks.push(skipped("auth", "operator unreachable"));
    } else if (err instanceof HttpApiError) {
      checks.push({ ok: true, label: "connection", detail: `reached ${config.baseUrl}` });
      checks.push({ ok: false, label: "auth", detail: err.message });
    } else {
      throw err;
    }
  }
  return checks;
}
