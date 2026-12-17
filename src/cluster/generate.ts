import crypto from "node:crypto";
import { type GeneratedApiKey, generateApiKey, generateSharedToken } from "./keys.js";
import { PORTAL_TAG, PREREQS, type Profile } from "./profiles.js";

/**
 * `dittosh cluster init`: everything needed for a working local setup, as
 * files the user reads and applies, plus the numbered commands to run. Nothing
 * here touches a cluster. Pure: randomness and the clock are injectable, so
 * the output is snapshot-tested per profile.
 */

export interface InitOptions {
  profile: Profile;
  /** BigPeer resource name. */
  name: string;
  namespace: string;
  app: string;
  keyName: string;
  /** Operator chart override (default: the profile's pin). */
  operatorChart?: string;
  bigPeerVersion?: string;
  kafkaReplicas?: number;
  /** kubectl/helm context added to every printed command (default: the current one). */
  context?: string;
  /** Local ports for the port-forwards. */
  operatorPort: number;
  ingressPort: number;
  /** vNext: the API server port-forward. */
  apiPort: number;
  /** vNext: the auth server port-forward (server login --auth-url). */
  authPort?: number;
  dir: string;
  random?: (n: number) => Buffer;
  uuid?: () => string;
}

export interface GeneratedFile {
  path: string;
  content: string;
  mode: number;
}

export interface Step {
  title: string;
  commands: string[];
  note?: string;
}

export interface InitResult {
  files: GeneratedFile[];
  steps: Step[];
  appId: string;
  serverUrl: string;
  operatorUrl: string;
}

const q = (s: string) => JSON.stringify(s);

/** What the operator creates per Big Peer and finalizes itself (it must still run while they go). */
const CHILD_KINDS = "bigpeers,bigpeerstores,bigpeersubscriptions,bigpeerapps,bigpeerapikeys";

export function generateInit(o: InitOptions): InitResult {
  const random = o.random ?? crypto.randomBytes;
  const appId = (o.uuid ?? crypto.randomUUID)();
  const key = generateApiKey(random);
  const sharedToken = generateSharedToken(random);
  const p = o.profile;
  const chart = o.operatorChart ?? p.operatorChart;
  const bpVersion = o.bigPeerVersion ?? p.bigPeerVersion;
  const kafkaReplicas = o.kafkaReplicas ?? p.kafkaReplicas;
  const vnext = p.name === "vnext";
  const operatorUrl = `http://localhost:${o.operatorPort}`;
  const serverUrl = vnext
    ? `http://localhost:${o.apiPort}/${appId}`
    : `http://localhost:${o.ingressPort}/${appId}`;

  const values = operatorValues(o, vnext);
  const manifest = bigPeerManifest(o, { appId, key, sharedToken, bpVersion, kafkaReplicas, vnext });
  const env = [
    `# Written by dittosh cluster init (${p.name}). Holds the raw API key and shared token: keep it private.`,
    `DITTOSH_SERVER_URL=${serverUrl}`,
    `DITTOSH_SERVER_API_KEY=${key.raw}`,
    `DITTOSH_OPERATOR_URL=${operatorUrl}`,
    `DITTOSH_OPERATOR_NAMESPACE=${o.namespace}`,
    `DITTOSH_OPERATOR_BIG_PEER=${o.name}`,
    `DITTOSH_CLUSTER_APP_ID=${appId}`,
    `DITTOSH_CLUSTER_SHARED_TOKEN=${sharedToken}`,
    "",
  ].join("\n");
  const steps = initSteps(o, { chart, vnext, serverUrl });
  const readme = renderReadme(o, steps);
  return {
    appId,
    serverUrl,
    operatorUrl,
    steps,
    files: [
      { path: "operator-values.yaml", content: values, mode: 0o644 },
      { path: "bigpeer.yaml", content: manifest, mode: 0o644 },
      { path: ".env", content: env, mode: 0o600 },
      { path: "README.md", content: readme, mode: 0o644 },
    ],
  };
}

function operatorValues(o: InitOptions, vnext: boolean): string {
  return `# Helm values for oci://quay.io/ditto-external/ditto-operator (dittosh cluster init, ${o.profile.name}).
operator:
  api:
    # The management API checks Kubernetes service-account tokens (TokenReview)
    # minted with the portal-self-managed audience.
    authMode: k8s-token
portal:
  enabled: true
  image:
    tag: ${q(PORTAL_TAG)}
  config:
    bigPeerName: ${q(o.name)}
    # The portal runs in your browser: these are the port-forwards' addresses.
    operatorApiUrl: ${q(`http://localhost:${o.operatorPort}`)}
    bigPeerBaseUrl: ${q(vnext ? `http://localhost:${o.apiPort}` : `http://localhost:${o.ingressPort}`)}
  ingress:
    enabled: true
    className: nginx
    hosts:
      - host: portal.localhost
        paths:
          - path: /
            pathType: Prefix
${
  vnext
    ? `# The vNext document store renders as a Percona Server for MongoDB cluster;
# without its operator the docstore is never reconciled.
psmdb-operator:
  enabled: true
  watchAllNamespaces: true
`
    : ""
}`;
}

interface ManifestInput {
  appId: string;
  key: GeneratedApiKey;
  sharedToken: string;
  bpVersion: string;
  kafkaReplicas?: number;
  vnext: boolean;
}

const RW = `read: { everything: true, queriesByCollection: {} }
            write: { everything: true, queriesByCollection: {} }`;

function bigPeerManifest(o: InitOptions, m: ManifestInput): string {
  const { name, namespace: ns } = o;
  const pre = `ditto-${name}-docstore`;
  const header = `# Generated by dittosh cluster init (${o.profile.name}). Apply with: kubectl apply -f bigpeer.yaml
# Big Peer ${q(name)}, app ${q(o.app)} (${m.appId}), API key ${q(o.keyName)} (raw key in .env only).
`;
  const auth = `  auth:
    providers:
      # Lets Ditto SDK devices connect ("Online Playground" identity + this shared token).
      __playgroundProvider:
        anonymous:
          permission:
            ${RW}
          sessionLength: 630000
          sharedToken: ${q(m.sharedToken)}`;
  const kafka =
    m.kafkaReplicas !== undefined
      ? `  transactions:
    kafka:
      strimzi:
        replicas: ${m.kafkaReplicas}
`
      : "";

  const bigPeer = m.vnext
    ? `# The Big Peer, vNext flavor: legacy store and Data API disabled, data plane
# served by the document store + transaction applier + API server.
apiVersion: ditto.live/v1alpha1
kind: BigPeer
metadata:
  name: ${name}
  namespace: ${ns}
spec:
  version: ${q(m.bpVersion)}
${auth}
  cdc:
    network:
      kafkaExternalListener:
        # Only Kafka Data Bridges need the external listener; with it on,
        # Strimzi blocks until each broker's Ingress gets an address.
        enabled: false
  store:
    enable: false
  api:
    enable: false
  transactionApplier:
    enable: true
  apiServer:
    enable: true
${kafka}  # Read path: subscription servers read from the document store
  # (STORE_BACKEND=mongo). The connection string and TLS material come from the
  # Percona-generated secrets ${pre}-*.
  subscriptions:
    image: ${q(m.vnext ? o.profile.vnext!.subscription : "")}
    template:
      pod:
        volumes:
          - name: document-store-ca
            secret:
              secretName: ${pre}-ca-cert
              items:
                - { key: ca.crt, path: ca.crt }
          - name: document-store-client
            secret:
              # Created by hand after the docstore is up (step 5 of the README).
              secretName: ${pre}-client-pem
              items:
                - { key: client.pem, path: client.pem }
      replicaContainer:
        volumeMounts:
          - { name: document-store-ca, mountPath: /etc/document-store-ca, readOnly: true }
          - { name: document-store-client, mountPath: /etc/document-store-client, readOnly: true }
        env:
          - { name: STORE_BACKEND, value: "mongo" }
          - name: STORE_MONGODB_CONNECTION_STRING_SOURCE
            valueFrom:
              secretKeyRef:
                name: ${pre}-custom-user-secret-conn-str
                key: applier_mongos_connectionString
          - name: STORE_MONGODB_CONNECTION_STRING
            value: "$(STORE_MONGODB_CONNECTION_STRING_SOURCE)&tlsCAFile=/etc/document-store-ca/ca.crt&tlsCertificateKeyFile=/etc/document-store-client/client.pem"
          - { name: STORE_MONGODB_DATABASE, value: bp_transaction_applier }
---
# The document store (MongoDB) the applier writes and the read path serves.
apiVersion: ditto.live/v1alpha1
kind: BigPeerDocumentStoreConfig
metadata:
  name: ${name}
  namespace: ${ns}
  labels: { ditto.live/big-peer: ${name} }
spec:
  provisioning:
    psmdb:
      shardReplicas: 1
      configServerReplicas: 1
      mongosCount: 1
---
# Image tag redirects: without these the operator renders the applier and API
# server at the Big Peer version, a tag the public vNext repositories lack.
apiVersion: ditto.live/v1alpha1
kind: BigPeerTransactionApplierConfig
metadata:
  name: ${name}
  namespace: ${ns}
  labels: { ditto.live/big-peer: ${name} }
spec:
  image: ${o.profile.vnext!.transactionApplier}
---
apiVersion: ditto.live/v1alpha1
kind: BigPeerApiServerConfig
metadata:
  name: ${name}
  namespace: ${ns}
  labels: { ditto.live/big-peer: ${name} }
spec:
  image: ${o.profile.vnext!.apiServer}
`
    : `# The Big Peer (classic: legacy store + Data API), routed by the ingress at host localhost.
apiVersion: ditto.live/v1alpha1
kind: BigPeer
metadata:
  name: ${name}
  namespace: ${ns}
spec:
  version: ${q(m.bpVersion)}
  network:
    ingress:
      host: localhost
${auth}
${kafka}`;

  const common = `---
apiVersion: ditto.live/v1alpha1
kind: BigPeerApp
metadata:
  name: ${o.app}
  namespace: ${ns}
  labels: { ditto.live/big-peer: ${name} }
spec:
  appId: ${q(m.appId)}
---
# Only the scrypt hash of the key body is stored. The prefix is unique per Big
# Peer on the cluster; the raw key (prefix + body) is in .env.
apiVersion: ditto.live/v1alpha1
kind: BigPeerApiKey
metadata:
  name: ${o.keyName}
  namespace: ${ns}
  labels: { ditto.live/app: ${o.app} }
spec:
  prefix: ${q(m.key.prefix)}
  hash: ${q(m.key.hash)}
  version: 0
  expiresAt: "2100-01-01T00:00:00Z"
  permissions:
    remoteQuery: true
    read: { everything: true, queriesByCollection: {} }
    write: { everything: true, queriesByCollection: {} }
---
# Portal and \`dittosh operator\` login identity: mint a token for it with
#   kubectl create token ditto-portal-admin -n ${ns} --audience=portal-self-managed
apiVersion: v1
kind: ServiceAccount
metadata:
  name: ditto-portal-admin
  namespace: ${ns}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: ditto-portal-admin
  namespace: ${ns}
rules:
  - apiGroups: ["ditto.live"]
    resources: ["*"]
    verbs: ["get", "list", "watch", "create", "update", "patch", "delete"]
  - apiGroups: [""]
    resources: ["secrets", "configmaps", "events"]
    verbs: ["get", "list", "watch"]
  - apiGroups: ["apps"]
    resources: ["deployments", "statefulsets"]
    verbs: ["get", "list", "watch"]
  - apiGroups: ["kafka.strimzi.io"]
    resources: ["kafkatopics", "kafkas", "kafkausers"]
    verbs: ["get", "list", "watch"]
  - apiGroups: ["networking.k8s.io"]
    resources: ["ingresses"]
    verbs: ["get", "list", "watch"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: ditto-portal-admin
  namespace: ${ns}
subjects:
  - kind: ServiceAccount
    name: ditto-portal-admin
    namespace: ${ns}
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: ditto-portal-admin
`;
  return `${header}${bigPeer}${common}`;
}

function initSteps(
  o: InitOptions,
  s: { chart: string; vnext: boolean; serverUrl: string },
): Step[] {
  const kc = o.context ? ` --context ${o.context}` : "";
  const hc = o.context ? ` --kube-context ${o.context}` : "";
  const ns = o.namespace;
  const pre = `ditto-${o.name}-docstore`;
  const steps: Step[] = [
    {
      title: "Prerequisites: cert-manager, ingress-nginx, Strimzi (skip any already installed)",
      commands: [
        `helm install cert-manager cert-manager --repo https://charts.jetstack.io --version ${PREREQS.certManager} --namespace cert-manager --create-namespace --set crds.enabled=true --set startupapicheck.enabled=false --set prometheus.enabled=false${hc}`,
        `kubectl${kc} -n cert-manager wait --for=condition=Available deployment --all --timeout=10m`,
        `helm install ingress-nginx ingress-nginx --repo https://kubernetes.github.io/ingress-nginx --version ${PREREQS.ingressNginx} --namespace nginx --create-namespace${hc}`,
        `kubectl${kc} -n nginx wait --for=condition=Available deployment --all --timeout=10m`,
        `helm install strimzi strimzi-kafka-operator --repo https://strimzi.io/charts --version ${PREREQS.strimzi} --namespace kafka --create-namespace --set watchAnyNamespace=true${hc}`,
        `kubectl${kc} -n kafka wait --for=condition=Available deployment --all --timeout=10m`,
      ],
      note:
        `Strimzi stays at ${PREREQS.strimzi}: classic Big Peers break above it, and one Strimzi serves the whole cluster. ` +
        "The kubectl waits replace helm --wait, whose Helm 4 default can mark a healthy cert-manager install failed.",
    },
    {
      title: `Ditto Operator ${s.chart} (with the portal${s.vnext ? " and the MongoDB operator" : ""})`,
      commands: [
        `helm install ditto-operator oci://quay.io/ditto-external/ditto-operator --version ${s.chart} --namespace ${ns} --create-namespace -f operator-values.yaml${hc}`,
        `kubectl${kc} -n ${ns} wait --for=condition=Available deployment --all --timeout=10m`,
        `kubectl${kc} wait --for condition=established --timeout=120s crd/bigpeers.ditto.live${s.vnext ? " crd/bigpeerdocumentstoreconfigs.ditto.live" : ""}`,
      ],
    },
    {
      title: "Big Peer, app, API key, and the portal login identity",
      commands: [`kubectl${kc} apply -f bigpeer.yaml`],
    },
  ];
  if (s.vnext) {
    steps.push({
      title:
        "vNext: assemble the document store client PEM (once the docstore is up, a few minutes)",
      commands: [
        `until kubectl${kc} -n ${ns} get secret ${pre}-ssl >/dev/null 2>&1; do sleep 5; done`,
        `kubectl${kc} -n ${ns} get secret ${pre}-ssl -o jsonpath='{.data.tls\\.crt}' | base64 -d > client.pem && echo >> client.pem && kubectl${kc} -n ${ns} get secret ${pre}-ssl -o jsonpath='{.data.tls\\.key}' | base64 -d >> client.pem`,
        `kubectl${kc} -n ${ns} create secret generic ${pre}-client-pem --from-file=client.pem=client.pem && rm client.pem`,
      ],
      note: "Until this secret exists the subscription pod sits in ContainerCreating (FailedMount). It recovers on its own.",
    });
  }
  steps.push(
    {
      title: "Wait for the Big Peer",
      commands: s.vnext
        ? [
            // Ready never turns True on a vNext Big Peer (operators 1.0.0-experimental.1 and .4): it
            // waits on BigPeerStoreReady, and vNext disables the store. Wait on what runs.
            ...["KafkaReady", "DocumentStoreReady", "TransactionApplierReady"].map(
              (c) =>
                `kubectl${kc} -n ${ns} wait bigpeer/${o.name} --for=condition=${c} --timeout=20m`,
            ),
            `kubectl${kc} -n ${ns} wait bigpeersubscription/ditto-${o.name} --for=condition=SubserversReady --timeout=20m`,
            `kubectl${kc} -n ${ns} rollout status statefulset/ditto-${o.name}-api-server --timeout=10m`,
            `kubectl${kc} -n ${ns} get pods`,
          ]
        : [
            `kubectl${kc} -n ${ns} wait bigpeer/${o.name} --for=condition=Ready --timeout=20m`,
            `kubectl${kc} -n ${ns} get pods`,
          ],
      note: s.vnext
        ? `Expect ditto-${o.name}-api-server-0, -auth-server, -docstore-{cfg,mongos,rs0}-0, -log-* (Kafka), -subscription-*, -transaction-applier-0. A first install pulls many images; 10 minutes is normal.`
        : `Expect ditto-${o.name}-api-*, -auth-server-*, -store-*, -subscription-*, and -log-* (Kafka). A first install takes several minutes.`,
    },
    {
      title: "Port-forwards (keep them running in another terminal)",
      commands: [
        `kubectl${kc} -n ${ns} port-forward svc/ditto-operator ${o.operatorPort}:80`,
        `kubectl${kc} -n nginx port-forward svc/ingress-nginx-controller ${o.ingressPort}:80`,
        ...(s.vnext
          ? [
              `kubectl${kc} -n ${ns} port-forward pod/ditto-${o.name}-api-server-0 ${o.apiPort}:8080`,
              `kubectl${kc} -n ${ns} port-forward svc/ditto-${o.name}-auth-server ${o.authPort ?? 8083}:7070`,
            ]
          : []),
      ],
      note: s.vnext
        ? `The ingress serves the portal (http://portal.localhost:${o.ingressPort}); the API server port-forward serves the HTTP API; ` +
          `the auth server one serves logins (dittosh server login --auth-url http://localhost:${o.authPort ?? 8083}).`
        : `The ingress serves both the HTTP API and the portal (http://portal.localhost:${o.ingressPort}).`,
    },
    {
      title: "Operator token (for dittosh operator and the portal login)",
      commands: [
        `export DITTOSH_OPERATOR_TOKEN=$(kubectl${kc} create token ditto-portal-admin -n ${ns} --audience=portal-self-managed --duration=24h)`,
      ],
    },
    {
      title: `Verify, from ${o.dir} (dittosh reads its .env)`,
      commands: [
        "dittosh server doctor",
        "dittosh operator doctor",
        `dittosh server execute "INSERT INTO cars DOCUMENTS ({'_id':'c1','color':'blue'})"`,
        `dittosh server execute "SELECT * FROM cars"`,
      ],
      note: s.vnext
        ? "Reads are served once the transaction applier has applied the write: if the SELECT is empty, retry after a few seconds."
        : undefined,
    },
    {
      title: "Teardown (Big Peer resources before the operator)",
      commands: [
        `kubectl${kc} delete -f bigpeer.yaml`,
        // kubectl returns before the operator has removed what it created; its
        // finalizers need it running, so wait before uninstalling it.
        `until [ -z "$(kubectl${kc} -n ${ns} get ${CHILD_KINDS} -o name 2>/dev/null)" ]; do sleep 5; done`,
        `helm uninstall ditto-operator --namespace ${ns}${hc}`,
      ],
      note:
        "The Big Peer's Kafka disables topic deletion, so its KafkaTopics can stay Terminating after this. " +
        `If they block deleting the namespace: kubectl${kc} -n ${ns} get kafkatopic -o name | xargs -I{} kubectl${kc} -n ${ns} patch {} --type merge -p '{"metadata":{"finalizers":null}}'`,
    },
  );
  return steps;
}

export function renderSteps(steps: Step[]): string {
  return steps
    .map((st, i) => {
      const body = st.commands.map((c) => `   ${c}`).join("\n");
      return `${i + 1}. ${st.title}\n${body}${st.note ? `\n   # ${st.note}` : ""}`;
    })
    .join("\n\n");
}

const VNEXT_CAVEAT =
  "vNext caveat: the new protocol server and subscription evaluator are not shipped yet, so SDK sync still goes " +
  "through the existing subscription servers, switched to read from MongoDB. Writes go API server, then Kafka, " +
  "then the transaction applier, then MongoDB.";

export function caveat(profile: Profile): string | undefined {
  return profile.name === "vnext" ? VNEXT_CAVEAT : undefined;
}

function renderReadme(o: InitOptions, steps: Step[]): string {
  const sections = steps
    .map(
      (st, i) =>
        `## ${i + 1}. ${st.title}\n\n\`\`\`bash\n${st.commands.join("\n")}\n\`\`\`\n${st.note ? `\n${st.note}\n` : ""}`,
    )
    .join("\n");
  const c = caveat(o.profile);
  return `# Local Ditto ${o.profile.name} setup (${o.name})

Generated by \`dittosh cluster init --profile ${o.profile.name}\`: ${o.profile.summary}.
Nothing has been installed. Run the steps below against the cluster in
\`kubectl config current-context\`${o.context ? ` (here: \`${o.context}\`)` : ""}.

Files: \`operator-values.yaml\` (operator chart values), \`bigpeer.yaml\` (Big Peer,
app, API key hash, portal login identity), \`.env\` (mode 0600: the raw API key,
the playground shared token, and the URLs \`dittosh server\` / \`dittosh operator\`
read from this directory).
${c ? `\n${c}\n` : ""}
${sections}`;
}
