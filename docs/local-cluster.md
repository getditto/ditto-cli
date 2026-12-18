# A local Ditto cluster with `dittosh cluster`

`dittosh cluster` writes everything a working local Ditto setup needs (helm
values, Big Peer manifests, and a `.env` for `dittosh server` / `dittosh
operator`) and prints the helm and kubectl commands to run. **It never installs,
upgrades, or deletes anything itself:** you run the commands, so you stay in
control of the cluster, and the files double as documentation you can edit and
commit (except `.env`, which holds a key).

Two pinned profiles:

| | `classic` | `vnext` |
|---|---|---|
| Big Peer | classic (legacy store + Data API), `1.66.0` | document store (MongoDB) + transaction applier + API server, images `2.1.0` |
| Operator chart | `0.18.1` | `1.0.0-experimental.4`, with the bundled MongoDB (Percona) operator |
| HTTP API reached through | the ingress (`http://localhost:8081/<app-id>`) | a port-forward to the API server (`http://localhost:8082/<app-id>`) |
| `server login` auth URL | the default (the ingress) | `--auth-url http://localhost:8083` (an auth-server port-forward) |
| Attachments | not on a local cluster: the classic store defaults to S3 (upload answers 500) | work (round trip verified) |
| RBAC roles/users, revocations | yes | not served by the vNext API server (404) |
| Kafka brokers | operator default | 1 (`--kafka-replicas` to raise) |
| Prerequisites | cert-manager `v1.21.3`, ingress-nginx `4.15.1`, Strimzi `0.49.0` | same |
| Portal | `portal-self-managed` `0.6.1`, at `http://portal.localhost:8081` | same |

Both add the `__playgroundProvider` with a generated shared token, so Ditto SDK
devices can connect, plus an API key (only its scrypt hash is in the manifest)
and a `ditto-portal-admin` service account for the portal and `dittosh operator`.

> **vNext caveat:** the new protocol server and subscription evaluator are not
> shipped yet, so SDK sync still goes through the existing subscription servers,
> switched to read from MongoDB. Writes go API server, then Kafka, then the
> transaction applier, then MongoDB, so a read right after a write can lag by a
> few seconds.

## 1. A cluster

Any Kubernetes 1.32 or later works. On a Mac, a separate Colima profile keeps it
apart from whatever else you run (it also switches kubectl's current context to
it; switch back with `kubectl config use-context <old>` when you are done):

```bash
colima start -p dittosh --kubernetes --cpu 6 --memory 12
```

6 CPUs and 12 GiB were enough for either profile in testing (`cluster check`
warns below 8 CPU / 16 GiB, the comfortable size).

## 2. Preflight

```bash
dittosh cluster check --profile classic --context colima-dittosh
```

Read-only (`kubectl get`/`version`, `helm list`). It reports the tools, the
Kubernetes version, capacity, already installed charts (and whether an existing
Ditto operator fits the profile: dittosh never upgrades one, so a mismatch means
a separate cluster), the Ditto CRDs, and whether the port-forward ports are free.
Exit 3 when something blocks the setup.

## 3. Generate

```bash
dittosh cluster init --profile classic --context colima-dittosh
```

Writes `./ditto-classic/` (`--dir` to choose; an existing non-empty directory
needs `--force`) and prints the numbered steps, also saved as its `README.md`.
Useful flags: `--name` (Big Peer, default `example`), `--namespace` (`ditto`),
`--app`, `--operator-version`, `--big-peer-version`, `--kafka-replicas`, and
`--operator-port` / `--ingress-port` / `--api-port` for the port-forwards
(8080 / 8081 / 8082). With `--context`, every printed command names it, so they
never act on another cluster by accident.

## 4. Run the steps

Run them in order from the generated directory: prerequisites, the operator
(`helm install … -f operator-values.yaml`), `kubectl apply -f bigpeer.yaml`, the
vNext client-PEM step, a wait for the Big Peer, the port-forwards (keep them
running), and the operator token:

```bash
export DITTOSH_OPERATOR_TOKEN=$(kubectl create token ditto-portal-admin -n ditto \
  --audience=portal-self-managed --duration=24h)
```

The same token logs you into the portal.

## 5. Use it

From the generated directory, `dittosh` reads the `.env`:

```bash
dittosh server doctor
dittosh operator doctor
dittosh server execute "INSERT INTO cars DOCUMENTS ({'_id':'c1','color':'blue'})"
dittosh server execute "SELECT * FROM cars"
dittosh operator apps create my-app
dittosh operator api-keys create my-app ci --write all --server-env
```

## 6. Tear down

Big Peer resources before the operator (the printed step 8 or 9):

```bash
kubectl delete -f bigpeer.yaml
helm uninstall ditto-operator --namespace ditto
```

or delete the whole Colima profile: `colima delete -p dittosh`.

## Troubleshooting

- **The vNext subscription pod sits in `ContainerCreating` (FailedMount):** the
  client-PEM secret does not exist yet; run that step once the docstore's
  `…-docstore-ssl` secret appears.
- **`dittosh operator` gets 401:** the token lacks `--audience=portal-self-managed`.
- **Ports in use:** an old port-forward still runs; stop it, or generate with
  other `--*-port` values.
- **The vNext Big Peer never reports `Ready`:** with operators 1.0.0-experimental.1
  and .4 it waits on `BigPeerStoreReady`, and vNext disables the store. The
  printed steps wait on Kafka, the document store, the transaction applier,
  the subscription servers, and the API server instead.
- **Operator updates fail with HTTP 500 "metadata.managedFields must be nil":**
  a known operator bug in every tested version (0.18.1 through
  1.0.0-experimental.4); `dittosh operator` explains it. Delete and recreate.
- **`cluster check` warns about Strimzi:** classic Big Peers need exactly 0.49.0,
  and one Strimzi serves the whole cluster.
