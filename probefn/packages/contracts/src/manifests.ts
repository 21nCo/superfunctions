import type { BrowserEngine, DeterministicSettings, SessionMode } from './config.js';
import { SCHEMA_VERSION, type SchemaVersion } from './envelopes.js';
import { persistedMacosTarget, type PersistedMacosTarget } from './flow.js';

export { SCHEMA_VERSION };

export interface RunManifest {
  schemaVersion: SchemaVersion;
  sessionId: string;
  runId: string;
  mode: SessionMode;
  browser: BrowserEngine;
  /** Present when the run drives a native application; `browser` then holds the default engine and is unused. */
  target?: PersistedMacosTarget;
  artifactRoot: string;
  startedAt: string;
  endedAt?: string;
  status: 'running' | 'completed' | 'failed';
  deterministic: DeterministicSettings;
  unstable?: boolean;
  devServer?: {
    mode: 'attach' | 'spawn';
    name: string;
    url: string;
    resolvedUrl?: string;
    readyPattern?: string;
    pid?: number;
  };
}

export const CHECKPOINT_REDACTION_VERSION = 1;

export interface CheckpointArtifact {
  kind: 'screenshot' | 'dom' | 'ax' | 'layout' | 'styles' | 'trace' | 'video';
  path: string;
  sha256: string;
  /** Number of substitutions in this text artifact. Older manifests omit it. */
  redactionCount?: number;
  /** Identifies text entries whose digest and count come from the redacted write payload. */
  redactionVersion?: typeof CHECKPOINT_REDACTION_VERSION;
}

export interface CheckpointManifest {
  schemaVersion: SchemaVersion;
  checkpointId: string;
  sessionId: string;
  runId: string;
  browser: BrowserEngine;
  name: string;
  url: string;
  viewport: {
    width: number;
    height: number;
  };
  unstable?: boolean;
  artifacts: CheckpointArtifact[];
  /** Total substitutions across the checkpoint's text snapshots. */
  redactionCount?: number;
  createdAt: string;
}

export function createRunManifest(
  input: Omit<RunManifest, 'schemaVersion'>,
): RunManifest {
  return {
    schemaVersion: SCHEMA_VERSION,
    ...input,
    ...(input.target ? { target: persistedMacosTarget(input.target) } : {}),
  };
}
