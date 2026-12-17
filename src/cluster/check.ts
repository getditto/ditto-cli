import net from "node:net";
import { PREREQS, type Profile } from "./profiles.js";

/**
 * `dittosh cluster check`: read-only preflight for a profile. Runs only
 * `kubectl version|config current-context|get` and `helm list`; the runner and
 * the port probe are injectable, so decisions are unit-tested without a
 * cluster.
 */

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type Runner = (cmd: string, args: string[]) => Promise<RunResult>;

export type Level = "ok" | "warn" | "fail";

export interface Check {
  level: Level;
  label: string;
  detail: string;
}

export interface CheckOptions {
  profile: Profile;
  context?: string;
  ports: number[];
  run: Runner;
  portFree?: (port: number) => Promise<boolean>;
}

/** True when nothing listens on 127.0.0.1:port. */
export function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}

/** Kubernetes quantity → number (CPU cores or bytes). */
export function parseQuantity(q: string): number {
  const m = /^([0-9.]+)([a-zA-Z]*)$/.exec(q.trim());
  if (!m) return Number.NaN;
  const n = Number(m[1]);
  const unit = m[2] ?? "";
  const bin: Record<string, number> = { Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40 };
  const dec: Record<string, number> = { m: 1e-3, k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12, "": 1 };
  if (unit in bin) return n * bin[unit]!;
  if (unit in dec) return n * dec[unit]!;
  return Number.NaN;
}

/** "1.35" from "v1.35.0+k3s1"; compares major.minor. */
export function kubeAtLeast(gitVersion: string, min: string): boolean {
  const m = /v?(\d+)\.(\d+)/.exec(gitVersion);
  const [maj, min_] = min.split(".").map(Number);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a > maj! || (a === maj && b >= min_!);
}

function json<T>(r: RunResult): T | undefined {
  if (r.code !== 0) return undefined;
  try {
    return JSON.parse(r.stdout) as T;
  } catch {
    return undefined;
  }
}

interface HelmRelease {
  name: string;
  namespace: string;
  chart: string;
  status: string;
}

export async function runClusterCheck(o: CheckOptions): Promise<Check[]> {
  const kc = o.context ? ["--context", o.context] : [];
  const hc = o.context ? ["--kube-context", o.context] : [];
  const checks: Check[] = [];
  const p = o.profile;

  // ---- tools ----
  const kubectl = await o
    .run("kubectl", ["version", "--client", "-o", "json"])
    .catch(() => undefined);
  const helm = await o.run("helm", ["version", "--short"]).catch(() => undefined);
  const kOk = kubectl?.code === 0;
  const hOk = helm?.code === 0;
  checks.push({
    level: kOk && hOk ? "ok" : "fail",
    label: "tools",
    detail:
      kOk && hOk
        ? `kubectl ${json<{ clientVersion?: { gitVersion?: string } }>(kubectl!)?.clientVersion?.gitVersion ?? "?"}, helm ${helm!.stdout.trim()}`
        : `missing on PATH: ${[kOk ? "" : "kubectl", hOk ? "" : "helm"].filter(Boolean).join(", ")}`,
  });
  if (!kOk) return checks;

  // ---- context + server ----
  const ctx = o.context ?? (await o.run("kubectl", ["config", "current-context"])).stdout.trim();
  const ver = json<{ serverVersion?: { gitVersion?: string } }>(
    await o.run("kubectl", [...kc, "version", "-o", "json"]),
  );
  const server = ver?.serverVersion?.gitVersion;
  if (!server) {
    checks.push({
      level: "fail",
      label: "cluster",
      detail: `context "${ctx || "(none)"}" does not answer (is the cluster running?)`,
    });
    return checks;
  }
  checks.push({
    level: kubeAtLeast(server, p.minKube) ? "ok" : "fail",
    label: "cluster",
    detail: `context "${ctx}", Kubernetes ${server}${kubeAtLeast(server, p.minKube) ? "" : ` (the ${p.name} operator chart needs >= ${p.minKube})`}`,
  });

  // ---- capacity ----
  const nodes = json<{ items: { status?: { allocatable?: Record<string, string> } }[] }>(
    await o.run("kubectl", [...kc, "get", "nodes", "-o", "json"]),
  );
  if (nodes) {
    let cpu = 0;
    let mem = 0;
    for (const n of nodes.items) {
      cpu += parseQuantity(n.status?.allocatable?.cpu ?? "0");
      mem += parseQuantity(n.status?.allocatable?.memory ?? "0");
    }
    const gib = mem / 2 ** 30;
    const small = cpu < 8 || gib < 16;
    checks.push({
      level: small ? "warn" : "ok",
      label: "capacity",
      detail: `${nodes.items.length} node${nodes.items.length === 1 ? "" : "s"}, ${cpu.toFixed(cpu % 1 ? 1 : 0)} CPU, ${gib.toFixed(1)} GiB allocatable${small ? ` (below the 8 CPU / 16 GiB a ${p.name} Big Peer wants; pods may stay Pending)` : ""}`,
    });
  }

  // ---- existing releases ----
  const releases =
    json<HelmRelease[]>(await o.run("helm", [...hc, "list", "-A", "-o", "json"])) ?? [];
  const chartVer = (r: HelmRelease, chart: string) =>
    r.chart.startsWith(`${chart}-`) ? r.chart.slice(chart.length + 1) : undefined;
  const find = (chart: string) => releases.find((r) => chartVer(r, chart) !== undefined);

  const op = find("ditto-operator");
  if (!op) {
    checks.push({
      level: "ok",
      label: "ditto operator",
      detail: `not installed; init's steps install ${p.operatorChart}`,
    });
  } else {
    const v = chartVer(op, "ditto-operator")!;
    const fits = p.operatorFits.test(v);
    checks.push({
      level: fits ? "ok" : "warn",
      label: "ditto operator",
      detail: fits
        ? `${v} installed in ${op.namespace} (fits ${p.name}; skip init's operator step, or upgrade it yourself)`
        : `${v} installed in ${op.namespace}, but ${p.name} needs ${p.operatorChart}. dittosh never upgrades an operator: ` +
          `use a separate cluster, e.g. colima start -p dittosh-${p.name} --kubernetes --cpu 6 --memory 14`,
    });
  }
  for (const [chart, want, label] of [
    ["cert-manager", PREREQS.certManager, "cert-manager"],
    ["ingress-nginx", PREREQS.ingressNginx, "ingress-nginx"],
    ["strimzi-kafka-operator", PREREQS.strimzi, "strimzi"],
  ] as const) {
    const r = find(chart);
    if (!r) {
      checks.push({ level: "ok", label, detail: `not installed; init's steps install ${want}` });
      continue;
    }
    const v = chartVer(r, chart)!;
    const strimziTooNew = chart === "strimzi-kafka-operator" && v !== want;
    checks.push({
      level: strimziTooNew ? "warn" : "ok",
      label,
      detail: `${v} installed in ${r.namespace}${strimziTooNew ? ` (classic Big Peers need exactly ${want})` : ""}`,
    });
  }

  // ---- CRDs ----
  const crds = json<{
    items: {
      metadata: { name: string };
      spec: { versions: { name: string; served: boolean }[] };
    }[];
  }>(await o.run("kubectl", [...kc, "get", "crd", "-o", "json"]));
  if (crds) {
    const ditto = crds.items.filter((c) => c.metadata.name.endsWith(".ditto.live"));
    const vnextCrds = [
      "bigpeerdocumentstoreconfigs",
      "bigpeertransactionapplierconfigs",
      "bigpeerapiserverconfigs",
    ];
    const names = new Set(ditto.map((c) => c.metadata.name.split(".")[0]));
    const missingVnext = vnextCrds.filter((n) => !names.has(n));
    const level: Level =
      p.name === "vnext" && ditto.length > 0 && missingVnext.length > 0 ? "warn" : "ok";
    checks.push({
      level,
      label: "CRDs",
      detail:
        ditto.length === 0
          ? "no ditto.live CRDs yet (the operator chart installs them)"
          : `${ditto.length} ditto.live CRDs; bigpeers serves ${
              ditto
                .find((c) => c.metadata.name === "bigpeers.ditto.live")
                ?.spec.versions.filter((v) => v.served)
                .map((v) => v.name)
                .join(", ") ?? "?"
            }` + (level === "warn" ? `; missing vNext CRDs: ${missingVnext.join(", ")}` : ""),
    });
  }

  // ---- local ports ----
  const probe = o.portFree ?? portFree;
  const busy: number[] = [];
  for (const port of o.ports) if (!(await probe(port))) busy.push(port);
  checks.push({
    level: busy.length ? "warn" : "ok",
    label: "ports",
    detail: busy.length
      ? `in use on this machine: ${busy.join(", ")} (stop the old port-forwards, or pass other ports to init)`
      : `${o.ports.join(", ")} free for the port-forwards`,
  });
  return checks;
}
