import { describe, expect, it } from "vitest";
import {
  kubeAtLeast,
  parseQuantity,
  type Runner,
  runClusterCheck,
} from "../../src/cluster/check.js";
import { caveat, generateInit, type InitOptions, renderSteps } from "../../src/cluster/generate.js";
import {
  generateApiKey,
  generateSharedToken,
  hashKeyBody,
  KEY_SEGMENT,
  randomAlnum,
} from "../../src/cluster/keys.js";
import { isProfileName, PROFILES } from "../../src/cluster/profiles.js";

/** Deterministic "random" bytes: a counter stream, so snapshots are stable. */
function fakeRandom() {
  let i = 0;
  return (n: number) => Buffer.from(Array.from({ length: n }, () => (i++ * 37 + 11) % 248));
}

const BASE: Omit<InitOptions, "profile"> = {
  name: "example",
  namespace: "ditto",
  app: "example-app",
  keyName: "dittosh-key",
  operatorPort: 8080,
  ingressPort: 8081,
  apiPort: 8082,
  dir: "ditto-test",
  uuid: () => "2164bef3-37c0-489c-9ac6-c94b034525d7",
};

describe("cluster keys", () => {
  it("hashes the guide's published key body to the guide's hash", () => {
    // Guide raw key: 9sNPfXzuBi + tlf9zS1wh8 + 40 × "a"; the hash covers the 40-char body.
    const salt = Buffer.from("nXt4MrktMJllVe43nkE/ew", "base64");
    expect(hashKeyBody("a".repeat(40), salt)).toBe(
      "$scrypt$ln=15,r=8,p=1$nXt4MrktMJllVe43nkE/ew$W5rzaMAyyCBxViIhGS44R+1O9HXiFYxRTyS78bZEAVE",
    );
  });

  it("generates prefix + fixed segment + 40-char body; the hash verifies the body", () => {
    const k = generateApiKey();
    expect(k.raw).toMatch(/^[A-Za-z0-9]{60}$/);
    expect(k.raw.slice(0, 10)).toBe(k.prefix);
    expect(k.raw.slice(10, 20)).toBe(KEY_SEGMENT);
    const [, , , salt, hash] = k.hash.split("$");
    const again = hashKeyBody(k.raw.slice(20), Buffer.from(salt!, "base64"));
    expect(again.split("$")[4]).toBe(hash);
    expect(generateApiKey().raw).not.toBe(k.raw);
  });

  it("randomAlnum skips biased bytes; shared token is 32 hex chars", () => {
    const bytes = [250, 251, 0, 61, 62, 247];
    let i = 0;
    const r = (n: number) =>
      Buffer.from(Array.from({ length: n }, () => bytes[i++ % bytes.length]!));
    expect(randomAlnum(4, r)).toBe("A9A9");
    expect(generateSharedToken()).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("cluster init generation", () => {
  for (const name of ["classic", "vnext"] as const) {
    it(`${name}: files and steps match the snapshot`, () => {
      const r = generateInit({ ...BASE, profile: PROFILES[name], random: fakeRandom() });
      expect(r.files.map((f) => [f.path, f.mode.toString(8)])).toEqual([
        ["operator-values.yaml", "644"],
        ["bigpeer.yaml", "644"],
        [".env", "600"],
        ["README.md", "644"],
      ]);
      for (const f of r.files) expect(f.content).toMatchSnapshot(`${name} ${f.path}`);
      expect(renderSteps(r.steps)).toMatchSnapshot(`${name} steps`);
    });
  }

  it("the raw key and shared token appear only in .env", () => {
    const r = generateInit({ ...BASE, profile: PROFILES.vnext });
    const env = r.files.find((f) => f.path === ".env")!.content;
    const key = /DITTOSH_SERVER_API_KEY=(\S+)/.exec(env)![1]!;
    const shared = /DITTOSH_CLUSTER_SHARED_TOKEN=(\S+)/.exec(env)![1]!;
    for (const f of r.files.filter((f) => f.path !== ".env")) {
      expect(f.content).not.toContain(key);
      expect(
        f.path === "bigpeer.yaml" ? f.content.includes(shared) : f.content.includes(shared),
      ).toBe(f.path === "bigpeer.yaml");
    }
    expect(renderSteps(r.steps)).not.toContain(key);
    expect(renderSteps(r.steps)).not.toContain(shared);
  });

  it("server URL: classic through the ingress, vnext through the API server port-forward", () => {
    expect(generateInit({ ...BASE, profile: PROFILES.classic }).serverUrl).toBe(
      "http://localhost:8081/2164bef3-37c0-489c-9ac6-c94b034525d7",
    );
    const v = generateInit({ ...BASE, profile: PROFILES.vnext, apiPort: 9000 });
    expect(v.serverUrl).toBe("http://localhost:9000/2164bef3-37c0-489c-9ac6-c94b034525d7");
    expect(renderSteps(v.steps)).toContain("port-forward pod/ditto-example-api-server-0 9000:8080");
  });

  it("overrides: chart, Big Peer version, Kafka replicas, context, names", () => {
    const r = generateInit({
      ...BASE,
      profile: PROFILES.classic,
      name: "bp1",
      namespace: "dns",
      operatorChart: "0.18.2",
      bigPeerVersion: "1.59.0",
      kafkaReplicas: 3,
      context: "colima-x",
    });
    const steps = renderSteps(r.steps);
    expect(steps).toContain("--version 0.18.2 --namespace dns");
    expect(steps).toContain("kubectl --context colima-x -n dns wait bigpeer/bp1");
    expect(steps).toContain("--kube-context colima-x");
    const yaml = r.files.find((f) => f.path === "bigpeer.yaml")!.content;
    expect(yaml).toContain('version: "1.59.0"');
    expect(yaml).toContain("replicas: 3");
    expect(r.files.find((f) => f.path === ".env")!.content).toContain(
      "DITTOSH_OPERATOR_BIG_PEER=bp1",
    );
  });

  it("the vNext caveat is only for vnext", () => {
    expect(caveat(PROFILES.vnext)).toContain("subscription evaluator are not shipped yet");
    expect(caveat(PROFILES.classic)).toBeUndefined();
    const readme = generateInit({ ...BASE, profile: PROFILES.vnext }).files.find(
      (f) => f.path === "README.md",
    )!;
    expect(readme.content).toContain("not shipped yet");
  });

  it("profile names", () => {
    expect(isProfileName("vnext")).toBe(true);
    expect(isProfileName("VNEXT")).toBe(false);
  });
});

describe("cluster check helpers", () => {
  it("parseQuantity", () => {
    expect(parseQuantity("8")).toBe(8);
    expect(parseQuantity("7500m")).toBe(7.5);
    expect(parseQuantity("16Gi")).toBe(16 * 2 ** 30);
    expect(parseQuantity("30595156Ki")).toBe(30595156 * 1024);
    expect(parseQuantity("2G")).toBe(2e9);
    expect(parseQuantity("x")).toBeNaN();
    expect(parseQuantity("1Q")).toBeNaN();
  });

  it("kubeAtLeast", () => {
    expect(kubeAtLeast("v1.35.0+k3s1", "1.32")).toBe(true);
    expect(kubeAtLeast("v1.32.1", "1.32")).toBe(true);
    expect(kubeAtLeast("v1.31.9", "1.32")).toBe(false);
    expect(kubeAtLeast("v2.0.0", "1.32")).toBe(true);
    expect(kubeAtLeast("garbage", "1.32")).toBe(false);
  });
});

/** A fake kubectl/helm: answers by joined argv. */
function fakeRunner(over: Record<string, { code?: number; stdout?: unknown }> = {}): {
  run: Runner;
  calls: string[];
} {
  const calls: string[] = [];
  const base: Record<string, { code?: number; stdout?: unknown }> = {
    "kubectl version --client -o json": { stdout: { clientVersion: { gitVersion: "v1.37.2" } } },
    "helm version --short": { stdout: "v4.3.1" },
    "kubectl config current-context": { stdout: "colima" },
    "kubectl version -o json": { stdout: { serverVersion: { gitVersion: "v1.35.0+k3s1" } } },
    "kubectl get nodes -o json": {
      stdout: { items: [{ status: { allocatable: { cpu: "8", memory: "30595156Ki" } } }] },
    },
    "helm list -A -o json": { stdout: [] },
    "kubectl get crd -o json": { stdout: { items: [] } },
    ...over,
  };
  const run: Runner = async (cmd, args) => {
    const key = [
      cmd,
      ...args.filter(
        (a, i) =>
          !(args[i - 1] === "--context" || args[i - 1] === "--kube-context") &&
          a !== "--context" &&
          a !== "--kube-context",
      ),
    ].join(" ");
    calls.push([cmd, ...args].join(" "));
    const r = base[key];
    if (!r) return { code: 1, stdout: "", stderr: `unexpected: ${key}` };
    return {
      code: r.code ?? 0,
      stdout: typeof r.stdout === "string" ? r.stdout : JSON.stringify(r.stdout),
      stderr: "",
    };
  };
  return { run, calls };
}

const free = async () => true;

describe("cluster check decisions", () => {
  it("an empty, big-enough cluster is all ok", async () => {
    const { run } = fakeRunner();
    const checks = await runClusterCheck({
      profile: PROFILES.vnext,
      ports: [8080],
      run,
      portFree: free,
    });
    expect(checks.map((c) => `${c.level} ${c.label}`)).toEqual([
      "ok tools",
      "ok cluster",
      "ok capacity",
      "ok ditto operator",
      "ok cert-manager",
      "ok ingress-nginx",
      "ok strimzi",
      "ok CRDs",
      "ok ports",
    ]);
  });

  it("--context is passed to kubectl and helm", async () => {
    const { run, calls } = fakeRunner();
    await runClusterCheck({
      profile: PROFILES.classic,
      context: "colima-x",
      ports: [],
      run,
      portFree: free,
    });
    expect(calls).toContain("kubectl --context colima-x version -o json");
    expect(calls).toContain("helm --kube-context colima-x list -A -o json");
    expect(calls).not.toContain("kubectl config current-context");
  });

  it("missing tools stop early with fail", async () => {
    const run: Runner = async (cmd) => {
      if (cmd === "kubectl")
        throw Object.assign(new Error("spawn kubectl ENOENT"), { code: "ENOENT" });
      return { code: 0, stdout: "v4", stderr: "" };
    };
    const checks = await runClusterCheck({ profile: PROFILES.classic, ports: [], run });
    expect(checks).toEqual([{ level: "fail", label: "tools", detail: "missing on PATH: kubectl" }]);
  });

  it("an unreachable cluster or an old Kubernetes fails", async () => {
    const down = fakeRunner({ "kubectl version -o json": { code: 1, stdout: "" } });
    const a = await runClusterCheck({ profile: PROFILES.classic, ports: [], run: down.run });
    expect(a.at(-1)).toMatchObject({ level: "fail", label: "cluster" });
    expect(a.at(-1)!.detail).toContain('context "colima" does not answer');

    const old = fakeRunner({
      "kubectl version -o json": { stdout: { serverVersion: { gitVersion: "v1.30.2" } } },
    });
    const b = await runClusterCheck({
      profile: PROFILES.classic,
      ports: [],
      run: old.run,
      portFree: free,
    });
    expect(b[1]).toMatchObject({ level: "fail", label: "cluster" });
    expect(b[1]!.detail).toContain("needs >= 1.32");
  });

  it("small nodes, a mismatched operator, a newer Strimzi, missing vNext CRDs, busy ports warn", async () => {
    const { run } = fakeRunner({
      "kubectl get nodes -o json": {
        stdout: { items: [{ status: { allocatable: { cpu: "6", memory: "12Gi" } } }] },
      },
      "helm list -A -o json": {
        stdout: [
          {
            name: "ditto-operator",
            namespace: "ditto",
            chart: "ditto-operator-0.18.1",
            status: "deployed",
          },
          {
            name: "strimzi",
            namespace: "kafka",
            chart: "strimzi-kafka-operator-0.51.0",
            status: "deployed",
          },
          {
            name: "cm",
            namespace: "cert-manager",
            chart: "cert-manager-v1.21.3",
            status: "deployed",
          },
        ],
      },
      "kubectl get crd -o json": {
        stdout: {
          items: [
            {
              metadata: { name: "bigpeers.ditto.live" },
              spec: {
                versions: [
                  { name: "v1alpha1", served: true },
                  { name: "v1alpha2", served: true },
                ],
              },
            },
            { metadata: { name: "certificates.cert-manager.io" }, spec: { versions: [] } },
          ],
        },
      },
    });
    const checks = await runClusterCheck({
      profile: PROFILES.vnext,
      ports: [8080, 8081],
      run,
      portFree: async (p) => p !== 8081,
    });
    const by = Object.fromEntries(checks.map((c) => [c.label, c]));
    expect(by.capacity).toMatchObject({ level: "warn" });
    expect(by.capacity!.detail).toContain("6 CPU, 12.0 GiB");
    expect(by["ditto operator"]).toMatchObject({ level: "warn" });
    expect(by["ditto operator"]!.detail).toContain("dittosh never upgrades an operator");
    expect(by.strimzi).toMatchObject({ level: "warn" });
    expect(by["cert-manager"]).toMatchObject({
      level: "ok",
      detail: "v1.21.3 installed in cert-manager",
    });
    expect(by.CRDs).toMatchObject({ level: "warn" });
    expect(by.CRDs!.detail).toContain("bigpeers serves v1alpha1, v1alpha2; missing vNext CRDs");
    expect(by.ports).toMatchObject({ level: "warn" });
    expect(by.ports!.detail).toContain("in use on this machine: 8081");
  });

  it("a fitting operator is ok", async () => {
    const { run } = fakeRunner({
      "helm list -A -o json": {
        stdout: [
          {
            name: "ditto-operator",
            namespace: "ditto",
            chart: "ditto-operator-1.0.0-experimental.4",
            status: "deployed",
          },
        ],
      },
    });
    const checks = await runClusterCheck({
      profile: PROFILES.vnext,
      ports: [],
      run,
      portFree: free,
    });
    expect(checks.find((c) => c.label === "ditto operator")).toMatchObject({ level: "ok" });
  });

  it("the real port probe sees a listening port", async () => {
    const { portFree } = await import("../../src/cluster/check.js");
    const net = await import("node:net");
    const srv = net.createServer();
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    expect(await portFree(port)).toBe(false);
    await new Promise((r) => srv.close(r));
    expect(await portFree(port)).toBe(true);
  });
});
