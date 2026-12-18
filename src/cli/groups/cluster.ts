import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import chalk from "chalk";
import type { Command } from "commander";
import { type Runner, runClusterCheck } from "../../cluster/check.js";
import { caveat, generateInit, renderSteps } from "../../cluster/generate.js";
import { isProfileName, PROFILES } from "../../cluster/profiles.js";
import { expandTilde } from "../../config/paths.js";
import { requireName } from "../../operator/bodies.js";
import { ParamError, parsePositiveInt } from "../../query/params.js";

/**
 * `dittosh cluster`: write a working local Ditto setup (classic or vNext) as
 * files plus the helm/kubectl commands to run, and a read-only preflight.
 * The CLI never installs anything on a cluster: the user runs the commands.
 */

export interface ClusterDeps {
  run?: Runner;
  portFree?: (port: number) => Promise<boolean>;
}

const defaultRunner: Runner = (cmd, args) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 30_000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { code?: number | string }) | null;
      if (e && e.code === "ENOENT") return reject(e);
      resolve({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, stdout, stderr });
    });
  });

function profileOf(raw: string | undefined) {
  const name = raw ?? "classic";
  if (!isProfileName(name))
    throw new ParamError(`--profile must be classic or vnext, got "${name}"`);
  return PROFILES[name];
}

function port(raw: string | undefined, flag: string, dflt: number): number {
  return parsePositiveInt(raw, flag, dflt, { max: 65_535 });
}

function usage(err: unknown): boolean {
  if (err instanceof ParamError) {
    console.error(chalk.red(err.message));
    process.exitCode = err.exitCode;
    return true;
  }
  return false;
}

interface InitOpts {
  profile?: string;
  name?: string;
  namespace?: string;
  app?: string;
  keyName?: string;
  dir?: string;
  force?: boolean;
  operatorVersion?: string;
  bigPeerVersion?: string;
  kafkaReplicas?: string;
  context?: string;
  operatorPort?: string;
  ingressPort?: string;
  apiPort?: string;
  authPort?: string;
}

export function registerClusterGroup(cluster: Command, deps: ClusterDeps = {}): void {
  cluster
    .description(
      "Generate a local classic or vNext Ditto setup (files + commands; installs nothing)",
    )
    .addHelpText(
      "after",
      `
dittosh writes the manifests, helm values, and a .env for a working local
Ditto setup, and prints the helm/kubectl commands for you to run. It never
installs, upgrades, or deletes anything on a cluster.

Profiles (pinned per dittosh release):
  classic   ${PROFILES.classic.summary}
  vnext     ${PROFILES.vnext.summary}

  dittosh cluster check --profile vnext      # read-only preflight
  dittosh cluster init --profile vnext       # writes ./ditto-vnext, prints the steps
  cd ditto-vnext && dittosh server doctor    # after running the steps

On a cluster that already runs a different operator version, use a separate
cluster (e.g. colima start -p dittosh-vnext --kubernetes --cpu 6 --memory 14).
`,
    )
    .action(() => cluster.help());

  cluster
    .command("init")
    .description("Write operator values, Big Peer manifests, and a .env; print the steps to run")
    .option("--profile <profile>", "classic or vnext", "classic")
    .option("--name <name>", "BigPeer resource name", "example")
    .option("--namespace <ns>", "namespace for the operator and Big Peer", "ditto")
    .option("--app <name>", "BigPeerApp name (default <name>-app)")
    .option("--key-name <name>", "BigPeerApiKey name", "dittosh-key")
    .option("--dir <dir>", "where to write the files (default ./ditto-<profile>)")
    .option("--force", "overwrite files in an existing directory", false)
    .option("--operator-version <v>", "ditto-operator chart (default: the profile's pin)")
    .option("--big-peer-version <v>", "Big Peer spec.version (default: the profile's pin)")
    .option("--kafka-replicas <n>", "Kafka brokers for the transaction log (vnext default 1)")
    .option("--context <ctx>", "kubectl/helm context for the printed commands (default: current)")
    .option("--operator-port <n>", "local port for the operator API port-forward", "8080")
    .option("--ingress-port <n>", "local port for the ingress port-forward", "8081")
    .option("--api-port <n>", "vnext: local port for the API server port-forward", "8082")
    .option(
      "--auth-port <n>",
      "vnext: local port for the auth server port-forward (server login)",
      "8083",
    )
    .addHelpText(
      "after",
      `
Writes (refuses an existing non-empty directory without --force):
  operator-values.yaml  helm values (k8s-token auth, portal on; vnext: MongoDB operator)
  bigpeer.yaml          BigPeer (+ vNext config CRs), BigPeerApp, BigPeerApiKey (hash only),
                        the portal login ServiceAccount/Role/RoleBinding
  .env                  mode 0600: DITTOSH_SERVER_URL/API_KEY, DITTOSH_OPERATOR_URL/NAMESPACE/
                        BIG_PEER, the app ID, and the playground shared token
  README.md             the same steps as printed

The raw API key and shared token are only in .env; nothing secret is printed.
Exit codes: 0 written · 2 usage (bad flag, directory not empty without --force).

Example:
  dittosh cluster init --profile classic --context colima-dittosh
`,
    )
    .action(async (opts: InitOpts) => {
      try {
        const profile = profileOf(opts.profile);
        const name = requireName(opts.name, "--name");
        const namespace = requireName(opts.namespace, "--namespace");
        const app = requireName(opts.app ?? `${name}-app`, "--app");
        const keyName = requireName(opts.keyName, "--key-name");
        const kafkaReplicas =
          opts.kafkaReplicas === undefined
            ? undefined
            : parsePositiveInt(opts.kafkaReplicas, "--kafka-replicas", 1, { max: 9 });
        const ports = {
          operatorPort: port(opts.operatorPort, "--operator-port", 8080),
          ingressPort: port(opts.ingressPort, "--ingress-port", 8081),
          apiPort: port(opts.apiPort, "--api-port", 8082),
          authPort: port(opts.authPort, "--auth-port", 8083),
        };
        if (new Set(Object.values(ports)).size !== 4)
          throw new ParamError("the four ports must differ");
        for (const [flag, v] of [
          ["--operator-version", opts.operatorVersion],
          ["--big-peer-version", opts.bigPeerVersion],
          ["--context", opts.context],
        ] as const) {
          if (v !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._@:/+-]*$/.test(v)) {
            throw new ParamError(
              `${flag} "${v}" has characters that would break the printed commands`,
            );
          }
        }
        const dirArg = opts.dir ?? `ditto-${profile.name}`;
        const dir = path.resolve(expandTilde(dirArg));
        if (fs.existsSync(dir)) {
          if (!fs.statSync(dir).isDirectory())
            throw new ParamError(`${dirArg} exists and is not a directory`);
          if (fs.readdirSync(dir).length > 0 && !opts.force) {
            throw new ParamError(
              `${dirArg} already exists and is not empty (pass --force to overwrite its files)`,
            );
          }
        }
        const result = generateInit({
          profile,
          name,
          namespace,
          app,
          keyName,
          operatorChart: opts.operatorVersion,
          bigPeerVersion: opts.bigPeerVersion,
          kafkaReplicas,
          context: opts.context,
          ...ports,
          dir: dirArg,
        });
        fs.mkdirSync(dir, { recursive: true });
        for (const f of result.files) {
          const file = path.join(dir, f.path);
          fs.writeFileSync(file, f.content, { mode: f.mode });
          fs.chmodSync(file, f.mode); // an existing file keeps its old mode otherwise
        }
        console.error(
          chalk.dim(
            `Wrote ${result.files.map((f) => f.path).join(", ")} to ${dirArg} (.env is 0600: it holds the API key)`,
          ),
        );
        const c = caveat(profile);
        console.log(
          `# ${profile.name}: ${profile.summary}\n# Nothing is installed yet. Run these against ${opts.context ? `context ${opts.context}` : "kubectl's current context"}, from ${dirArg}:\n\n${renderSteps(result.steps)}${c ? `\n\n# ${c}` : ""}`,
        );
      } catch (err) {
        if (usage(err)) return;
        throw err;
      }
    });

  cluster
    .command("check")
    .description(
      "Read-only preflight: tools, context, Kubernetes version, capacity, installed charts, CRDs, ports",
    )
    .option("--profile <profile>", "classic or vnext", "classic")
    .option("--context <ctx>", "kubectl/helm context (default: current)")
    .option("--ports <list>", "local ports the port-forwards will use", "8080,8081")
    .addHelpText(
      "after",
      `
Runs only kubectl version / config current-context / get, and helm list.
Exit codes: 0 ok (warnings allowed) · 2 usage · 3 a check failed.
`,
    )
    .action(async (opts: { profile?: string; context?: string; ports?: string }) => {
      let profile: ReturnType<typeof profileOf>;
      let ports: number[];
      try {
        profile = profileOf(opts.profile);
        ports = (opts.ports ?? "").split(",").map((p) => port(p.trim(), "--ports", 0));
        if (opts.context !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._@:/+-]*$/.test(opts.context)) {
          throw new ParamError(`--context "${opts.context}" is not a valid context name`);
        }
      } catch (err) {
        if (usage(err)) return;
        throw err;
      }
      const checks = await runClusterCheck({
        profile,
        context: opts.context,
        ports,
        run: deps.run ?? defaultRunner,
        portFree: deps.portFree,
      });
      const mark = { ok: chalk.green("✓"), warn: chalk.yellow("!"), fail: chalk.red("✗") };
      for (const c of checks) console.log(`${mark[c.level]} ${c.label} — ${c.detail}`);
      process.exitCode = checks.some((c) => c.level === "fail") ? 3 : 0;
    });
}
