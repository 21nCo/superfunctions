export const pathKinds = ["success", "cancel", "error", "empty", "persistence"] as const;
type BasePathKind = typeof pathKinds[number];
type CustomPathKind = `custom:${string}`;
export type PathKind = BasePathKind | CustomPathKind;
export type Proof =
  | { flow: string; manual?: never; notApplicable?: never }
  | { manual: string; flow?: never; notApplicable?: never }
  | { notApplicable: string; flow?: never; manual?: never };

export interface SubFeature {
  id: string;
  title: string;
  reach: string;
  ownedPaths?: string[];
  paths: Record<BasePathKind, Proof> & Partial<Record<CustomPathKind, Proof>>;
}

export interface FeatureMap {
  schemaVersion: 1;
  id: string;
  title: string;
  ownedPaths: string[];
  entryPoints: string[];
  invariants?: string[];
  subFeatures: SubFeature[];
}

export type FailureCode =
  | "FEATURE_MAP_PARSE"
  | "FEATURE_MAP_MISSING_FIELD"
  | "FEATURE_MAP_MALFORMED"
  | "FEATURE_MAP_ID_MISMATCH"
  | "FEATURE_MAP_DUPLICATE_ID"
  | "FEATURE_MAP_PATH_KIND_MISSING"
  | "FEATURE_MAP_PATH_KIND_UNKNOWN"
  | "FEATURE_MAP_PROOF_INVALID"
  | "FEATURE_MAP_GLOB_UNSUPPORTED"
  | "FEATURE_MAP_FLOW_NOT_FOUND";

export interface FeatureMapFailure {
  code: FailureCode;
  path?: string;
  detail?: { kind?: string; file?: string; message?: string };
}

export type FeatureMapResult =
  | { ok: true; map: FeatureMap; failures: [] }
  | { ok: false; failures: FeatureMapFailure[] };
