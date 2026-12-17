/**
 * Pinned setups for `dittosh cluster init`, one table per CLI release
 * (plans/SDKS-4855-full-http-api.md, Phase F). Every version here was checked
 * live; bump them together and re-run docs/testing-cluster.md.
 */

export type ProfileName = "classic" | "vnext";

export interface Profile {
  name: ProfileName;
  summary: string;
  /** ditto-operator chart (oci://quay.io/ditto-external/ditto-operator). */
  operatorChart: string;
  /** Big Peer `spec.version`. */
  bigPeerVersion: string;
  /** The chart's kubeVersion floor (`helm show chart`), as major.minor. */
  minKube: string;
  /** Operator chart versions an existing install may have and still fit this profile. */
  operatorFits: RegExp;
  /** Kafka brokers in the Big Peer's transaction log (undefined: operator default). */
  kafkaReplicas?: number;
  /** vNext only: the component images (the operator would render tag = Big Peer version). */
  vnext?: { subscription: string; transactionApplier: string; apiServer: string };
}

export const PREREQS = {
  certManager: "v1.21.3",
  ingressNginx: "4.15.1",
  /** Classic breaks above 0.49.0, and one Strimzi serves the whole cluster. */
  strimzi: "0.49.0",
} as const;

export const PORTAL_TAG = "0.6.1";

export const PROFILES: Record<ProfileName, Profile> = {
  classic: {
    name: "classic",
    summary: "classic Big Peer (legacy store), operator 0.18.1, portal",
    operatorChart: "0.18.1",
    bigPeerVersion: "1.66.0",
    minKube: "1.32",
    operatorFits: /^0\.18\./,
  },
  vnext: {
    name: "vnext",
    summary:
      "vNext Big Peer (document store + transaction applier + API server), operator 1.0.0-experimental, portal",
    operatorChart: "1.0.0-experimental.4",
    bigPeerVersion: "1.66.0",
    minKube: "1.32",
    operatorFits: /^1\.0\.0-experimental\./,
    kafkaReplicas: 1,
    vnext: {
      subscription: "quay.io/ditto-external/big-peer-subscription:2.1.0",
      transactionApplier: "quay.io/ditto-external/bp-transaction-applier:2.1.0",
      apiServer: "quay.io/ditto-external/bp-api-server:2.1.0",
    },
  },
};

export function isProfileName(s: string): s is ProfileName {
  return s === "classic" || s === "vnext";
}
