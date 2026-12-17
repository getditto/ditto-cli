# Live verification: `dittosh cluster` (M10 Phase F)

How the generated setups were verified, and what to re-run when a pin in
`src/cluster/profiles.ts` changes. The user guide is `docs/local-cluster.md`.

## Method

On a separate Colima profile (never the default one), for each profile:

1. `colima start -p dittosh-f --kubernetes --cpu 6 --memory 12 --disk 60`, then
   `kubectl config use-context <previous>` (Colima switches the context).
2. `dittosh cluster check --profile <p> --context colima-dittosh-f`.
3. `dittosh cluster init --profile <p> --context colima-dittosh-f --dir <dir>`.
4. Run **every printed command exactly as printed**, in order, from `<dir>`.
5. Run the M10 scenario sets from `<dir>` (its `.env`): Phase 0 (28 `server`
   scenarios), Phase B (9 login/token), Phase C (34 legacy), Phase D (47
   operator, i.e. `docs/testing-operator.md`), an attachment round trip, and a
   `server login` through a throwaway Auth Webhook provider with the token used
   for doctor, `execute`, and every `legacy` command.
6. Run the printed teardown; check for leftovers.
7. `colima delete -p dittosh-f`.

## Results (2026-12-17, Kubernetes v1.35.0+k3s1, Helm 4.3.1)

### classic (operator 0.18.1, Big Peer 1.66.0)

- [x] `cluster check`: all ok except a capacity warning (6 CPU / 11.7 GiB).
- [x] Steps 1 to 3 exit 0; Big Peer `Ready` after 456 s on 6 CPU / 12 GiB.
- [x] Port-forwards answer (operator `/healthz` 200, portal via the ingress 200).
- [x] From the generated `.env`: `server doctor` and `operator doctor` green;
  INSERT then SELECT return the row. **The generated API key (scrypt hash of
  the body) authenticates.**
- [x] Phase 0/B/C scenarios: as on the `retail` cluster, plus revocations listing
  works on 1.66.0. Phase D: all 47 scenarios give the same exit codes as on
  `retail` (updates hit the operator bug).
- [x] Webhook login (provider picked up by the auth server within ~3 min of the
  patch): token accepted by doctor and by `legacy write/find/findbyid/count`.
- [ ] Attachments: upload answers HTTP 500 (`Generic S3 error … 169.254.169.254`).
  The classic store defaults to S3; operator 0.18.1 accepts
  `spec.attachments.backend.inMemory` but passes nothing to the API server, so
  `cluster init` sets nothing. Not available on a local classic setup.
- [x] Teardown (the first version uninstalled the operator while its finalizers
  were still pending and orphaned `BigPeerStore` + two store StatefulSets; the
  printed teardown now waits for the operator's resources to go first).

### vnext (operator 1.0.0-experimental.1, then .4; images 2.1.0; 1 Kafka broker)

- [x] Steps 1 to 4 exit 0 (77 s, .4: 91 s), including the client-PEM step.
- [x] `Ready` never turns True (it waits on `BigPeerStoreReady`; vNext disables
  the store) on both operator versions, so the printed wait covers Kafka, the
  document store, the transaction applier, the subscription servers, and the API
  server instead: all met.
- [x] Port-forwards: operator, portal (ingress), API server, auth server.
- [x] `server doctor` / `operator doctor` green; INSERT then SELECT returns the
  row on the second try (applier lag, as the README warns).
- [x] Phase B and C scenarios identical to classic; Phase D identical to classic
  (the update bug is present in .1 and .4).
- [x] Attachments: upload + `get --wait` round trip byte-identical.
- [x] Webhook login through `--auth-url http://localhost:8083` (auth-server
  port-forward; vNext has no ingress for `/_ditto/auth`): token works for doctor,
  `execute`, and `legacy count`.
- [ ] RBAC roles/users and revocations: the vNext API server answers 404.
- [x] Teardown: operator resources gone after 46 s, operator uninstalled, no
  pods left; the Big Peer's KafkaTopics stay Terminating (topic deletion
  disabled) and the printed finalizer-removal command clears them.
- [x] Pin bumped to 1.0.0-experimental.4 (passes everything .1 does).

### Helm 4

`helm install --wait` marked a healthy cert-manager release `failed` (its CRD
stayed "InProgress" to Helm 4's watcher although Established). The printed
steps no longer use `--wait`; each install is followed by
`kubectl wait --for=condition=Available deployment --all`.
