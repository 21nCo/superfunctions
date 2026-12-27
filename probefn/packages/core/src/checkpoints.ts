import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import path from 'node:path';

import { createProbefnError, isProbefnError } from '@probefn/contracts/errors';
import { CHECKPOINT_REDACTION_VERSION, type CheckpointArtifact, type CheckpointManifest } from '@probefn/contracts/manifests';
import { createSuccessEnvelope } from '@probefn/contracts/envelopes';
import { ArtifactStore, ArtifactCapTracker } from '@probefn/storage';

import { redactCheckpointHtml, type CheckpointLiveFormValue, type CheckpointTextCredential } from './checkpoint-html.js';
import { createCheckpointValueRanges, createCheckpointValueRedactor, createSnapshotRedactor, serializeCheckpointSnapshot } from './checkpoint-redaction.js';
import type { EventDeltaSummary } from './deltas.js';

export { sensitiveCheckpointFormSelector } from './checkpoint-html.js';

export interface ViewportSize {
  width: number;
  height: number;
}

/**
 * Live values are keyed by the exclusive end offset of their serialized start tags.
 * Form values belong to controls outside the markup, such as those in shadow roots.
 */
export class CapturedCheckpointDom {
  constructor(
    readonly html: string,
    readonly liveValues: ReadonlyMap<number, CheckpointLiveFormValue>,
    readonly formValues: readonly string[] = [],
  ) {}
}

/** An accessibility snapshot whose source masked form values in the same capture. */
export class CapturedCheckpointAccessibility {
  constructor(
    readonly snapshot: string,
    readonly formValues: readonly string[],
    readonly redactionCount: number,
    readonly marked?: { snapshot: string; marker: string },
  ) {}
}

const metadataRedactions = new WeakMap<object, {
  count: number; formValues: readonly string[]; marked: { snapshot: object; marker: string } | undefined;
}>();

/** Carry capture-time substitutions and samples without serializing the form values. */
export function recordCheckpointMetadataRedactions<T extends object>(
  snapshot: T, count: number, formValues: readonly string[] = [], marker?: string,
): T {
  const marked = marker && count ? { snapshot, marker } : undefined;
  const published = marked ? replaceMetadataMarker(snapshot, marked.marker) as T : snapshot;
  metadataRedactions.set(published, { count, formValues, marked });
  return published;
}

function replaceMetadataMarker(value: unknown, marker: string): unknown {
  if (typeof value === 'string') return value.replaceAll(marker, '[REDACTED]');
  if (Array.isArray(value)) return value.map(entry => replaceMetadataMarker(entry, marker));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, replaceMetadataMarker(entry, marker)]));
}

export interface CheckpointCaptureSource {
  url(): string;
  viewportSize(): ViewportSize;
  screenshot(): Promise<Uint8Array>;
  domSnapshot(): Promise<string | { html: string }>;
  /** Live sources must bind sensitive control values to their own accessibility capture. */
  accessibilitySnapshot(): Promise<unknown>;
  /** Register layout and styles with recordCheckpointMetadataRedactions when capturing sensitive controls. */
  layoutSnapshot(): Promise<unknown>;
  stylesSnapshot?(): Promise<unknown>;
  videoCapture?(): Promise<Uint8Array>;
  /** Preferred bounded-file path; the consumer must be invoked exactly once. */
  videoCaptureStream?(consume: (video: { byteLength: number; chunks: AsyncIterable<Uint8Array> }) => Promise<void>): Promise<void>;
}

export interface CreateCheckpointOptions {
  repoRoot: string;
  artifactStore: ArtifactStore;
  sessionId: string;
  runId: string;
  browser: 'chromium' | 'firefox' | 'webkit';
  name: string;
  source: CheckpointCaptureSource;
  delta: EventDeltaSummary;
  /** Additional per-checkpoint byte allowance; cannot increase the persisted run cap. */
  artifactCapBytes?: number;
  includeStyles?: boolean;
  includeVideo?: boolean;
  includeTrace?: boolean;
  unstable?: boolean;
  /** Also mask structured snapshot fields such as admin-supplied authorization or cookie metadata. */
  redactSensitiveSnapshotKeys?: boolean;
  tracePath?: string | null;
  now?: () => string;
}

export interface CreatedCheckpoint {
  checkpointId: string;
  manifestPath: string;
  artifacts: string[];
  analyzerWarnings: string[];
  newConsoleErrors: number;
  newPageErrors: number;
  newNetworkFailures: number;
}

export async function createCheckpoint(
  options: CreateCheckpointOptions,
): Promise<CreatedCheckpoint> {
  if (options.includeTrace && !options.tracePath) {
    throw createProbefnError({ code: 'E_CHECKPOINT_CAPTURE_FAILED', message: 'A requested trace must be finalized before creating the checkpoint.', retryable: false });
  }
  const now = options.now ?? (() => new Date().toISOString());
  const checkpointId = `chk_${sanitizeCheckpointName(options.name)}`;
  const checkpointPaths = options.artifactStore.getCheckpointPaths(options.runId, options.name);
  const writtenPaths: string[] = [];
  if (options.artifactCapBytes !== undefined && (!Number.isSafeInteger(options.artifactCapBytes) || options.artifactCapBytes < 0)) {
    throw createProbefnError({ code: 'E_CONFIG_INVALID', message: 'Checkpoint artifactCapBytes must be a non-negative safe integer.', retryable: false });
  }
  const budget = options.artifactCapBytes === undefined ? undefined : new ArtifactCapTracker(options.artifactCapBytes);
  const writeArtifact = async (relative: string, contents: string | Uint8Array) => {
    const reservation = budget?.reserve(typeof contents === 'string' ? Buffer.byteLength(contents) : contents.byteLength, relative);
    try { const result = await options.artifactStore.writeArtifact(relative, contents); reservation?.commit(); return result; }
    catch (error) { reservation?.release(); throw error; }
  };

  try {
    const url = options.source.url();
    const viewport = options.source.viewportSize();
    const screenshot = await options.source.screenshot();
    const { source } = options;
    const capture = await source.domSnapshot();
    const boundDom = capture instanceof CapturedCheckpointDom ? capture : undefined;
    const domSnapshot = validateDomSnapshot(boundDom ? { html: boundDom.html } : capture);
    const formValues = new Set(boundDom?.formValues);
    const textCredentials: CheckpointTextCredential[] = [];
    const sensitiveFields = { present: false };
    const redactKeys = options.redactSensitiveSnapshotKeys;
    // Accessibility also samples controls that the DOM markup does not contain.
    const accessibility = await source.accessibilitySnapshot();
    const boundAccessibility = accessibility instanceof CapturedCheckpointAccessibility ? accessibility : undefined;
    for (const value of boundAccessibility?.formValues ?? []) formValues.add(value);
    const layout = await source.layoutSnapshot();
    const styles = options.includeStyles ? await source.stylesSnapshot?.() : undefined;
    const metadataOf = (snapshot: unknown) => snapshot && typeof snapshot === 'object'
      ? metadataRedactions.get(snapshot) : undefined;
    // Each capture can observe a value that has changed by the next one, while a copy of it remains.
    for (const snapshot of [layout, styles]) {
      for (const value of metadataOf(snapshot)?.formValues ?? []) formValues.add(value);
    }
    // The DOM scan below also adds values of hidden inputs and masked attributes. No accessibility
    // row exists for those, so they are matched as copies and do not require a bound capture.
    const controlsSampled = formValues.size > 0;
    const dom = serializeCheckpointSnapshot(
      domSnapshot, text => redactCheckpointHtml(text, formValues, sensitiveFields, textCredentials,
        values => createCheckpointValueRanges(values, [], { literalMarkers: true }), boundDom?.liveValues),
    );
    const requiresBinding = controlsSampled || sensitiveFields.present;
    if (requiresBinding && !boundAccessibility) {
      throw new Error('Checkpoint source must bind accessibility redaction to the captured sensitive controls');
    }
    const axSnapshot = validateAccessibilitySnapshot(
      boundAccessibility ? { snapshot: boundAccessibility.marked?.snapshot ?? boundAccessibility.snapshot } : accessibility,
    );

    const captures: Array<{ kind: 'ax' | 'layout' | 'styles'; path: string; snapshot: unknown }> = [
      { kind: 'ax', path: checkpointPaths.axPath, snapshot: axSnapshot },
      { kind: 'layout', path: checkpointPaths.layoutPath, snapshot: layout },
    ];
    if (styles !== undefined) captures.push({ kind: 'styles', path: checkpointPaths.stylesPath, snapshot: styles });
    const redactValue = createCheckpointValueRedactor(formValues, textCredentials, { literalMarkers: true });
    const snapshots = [
      { kind: 'dom' as const, path: checkpointPaths.domPath, ...dom },
      ...captures.map(({ kind, path, snapshot }) => {
        const metadata = kind === 'ax' ? undefined : metadataOf(snapshot);
        if (kind !== 'ax' && requiresBinding && !metadata) {
          throw new Error(`Checkpoint source must bind ${kind} redaction to the captured sensitive controls`);
        }
        const marker = kind === 'ax' ? boundAccessibility?.marked?.marker : metadata?.marked?.marker;
        const localRedact = marker
          ? createCheckpointValueRedactor(formValues, textCredentials, { literalMarkers: true, captureMarker: marker })
          : redactValue;
        const redacted = serializeCheckpointSnapshot(
          metadata?.marked?.snapshot ?? snapshot, createSnapshotRedactor(localRedact, kind), redactKeys, key => localRedact(key, false),
        );
        // A wider replacement can absorb a capture mask. Count only the masks still present.
        const parts = marker ? redacted.contents.split(marker) : [redacted.contents];
        const captureCount = marker ? parts.length - 1 : kind === 'ax' ? boundAccessibility?.redactionCount : metadata?.count;
        return { kind, path, contents: parts.join('[REDACTED]'), redactionCount: redacted.redactionCount + (captureCount ?? 0) };
      }),
    ];

    await writeArtifact(checkpointPaths.screenshotPath, screenshot);
    writtenPaths.push(checkpointPaths.screenshotPath);
    const snapshotArtifacts: CheckpointArtifact[] = [];
    for (const snapshot of snapshots) {
      const artifact = await buildArtifactRecord(options.repoRoot, snapshot.path, snapshot.kind, snapshot.contents);
      await writeArtifact(snapshot.path, snapshot.contents);
      writtenPaths.push(snapshot.path);
      snapshotArtifacts.push({
        ...artifact,
        redactionCount: snapshot.redactionCount,
        redactionVersion: CHECKPOINT_REDACTION_VERSION,
      });
    }

    if (options.includeVideo) {
      if (options.source.videoCaptureStream) {
        let accepting = true;
        let pending: Promise<void> | undefined;
        let protocolError: Error | undefined;
        const consume: Parameters<NonNullable<CheckpointCaptureSource['videoCaptureStream']>>[0] = video => {
          if (!accepting || pending || !Number.isSafeInteger(video.byteLength) || video.byteLength <= 0) {
            protocolError = new Error('Requested video stream is invalid, duplicate, or late');
            const rejected = Promise.reject<void>(protocolError);
            void rejected.catch(() => undefined);
            return rejected;
          }
          pending = (async () => {
            const reservation = budget?.reserve(video.byteLength, checkpointPaths.videoPath);
            try {
              await options.artifactStore.writeArtifactStream(checkpointPaths.videoPath, async (write, assertCanWrite) => {
                assertCanWrite(video.byteLength);
                let bytes = 0;
                for await (const chunk of video.chunks) {
                  if (!(chunk instanceof Uint8Array) || bytes + chunk.byteLength > video.byteLength) throw new Error('Video changed during capture');
                  await write(chunk); bytes += chunk.byteLength;
                }
                if (bytes !== video.byteLength) throw new Error('Video changed during capture');
              });
              writtenPaths.push(checkpointPaths.videoPath);
              reservation?.commit();
            } catch (error) { reservation?.release(); throw error; }
          })();
          // Retain ownership even if a producer ignores the returned promise.
          void pending.catch(() => undefined);
          return pending;
        };
        try { await options.source.videoCaptureStream(consume); }
        finally { accepting = false; await pending; }
        if (protocolError) throw protocolError;
        if (!pending) throw new Error('Requested video stream was not provided');
      } else {
        if (!options.source.videoCapture) throw new Error('Requested video capture is unavailable');
        const video = await options.source.videoCapture();
        if (!video.byteLength) throw new Error('Requested video capture is empty');
        await writeArtifact(checkpointPaths.videoPath, video);
        writtenPaths.push(checkpointPaths.videoPath);
      }
    }

    const artifacts: CheckpointArtifact[] = [
      await buildArtifactRecord(options.repoRoot, checkpointPaths.screenshotPath, 'screenshot', screenshot),
      ...snapshotArtifacts,
    ];

    if (options.includeVideo) artifacts.push(await buildArtifactRecord(options.repoRoot, checkpointPaths.videoPath, 'video'));

    if (options.includeTrace && options.tracePath) {
      artifacts.push(await buildArtifactRecord(options.repoRoot, options.tracePath, 'trace'));
    }

    const manifest: CheckpointManifest = {
      schemaVersion: '1.0',
      checkpointId,
      sessionId: options.sessionId,
      runId: options.runId,
      browser: options.browser,
      name: options.name,
      url: redactValue(url, false).value,
      viewport,
      ...(options.unstable ? { unstable: true } : {}),
      artifacts,
      redactionCount: snapshots.reduce((total, snapshot) => total + snapshot.redactionCount, 0),
      createdAt: now(),
    };
    budget?.assertCanWrite(Buffer.byteLength(`${JSON.stringify(manifest, null, 2)}\n`), checkpointPaths.manifestPath);
    const manifestPath = await options.artifactStore.writeCheckpointManifest(
      options.runId,
      options.name,
      manifest,
    );

    return {
      checkpointId,
      manifestPath,
      artifacts: artifacts.map((artifact) => artifact.path),
      analyzerWarnings: [],
      newConsoleErrors: options.delta.newConsoleErrors,
      newPageErrors: options.delta.newPageErrors,
      newNetworkFailures: options.delta.newNetworkFailures,
    };
  } catch (error) {
    await cleanupArtifacts(options.artifactStore, writtenPaths);
    if (isProbefnError(error) && error.code === 'E_STORAGE_CAP_EXCEEDED') throw error;
    throw createProbefnError({
      code: 'E_CHECKPOINT_CAPTURE_FAILED',
      message: 'Required checkpoint artifacts could not be captured.',
      retryable: true,
      cause: error,
    });
  }
}

function validateDomSnapshot(snapshot: unknown): string | { html: string } {
  if (typeof snapshot === 'string') return snapshot;
  const html = readSnapshotProperty(snapshot, 'html');
  if (html !== undefined) return { html };
  throw new Error('Checkpoint DOM must be an HTML string or an object containing only an html string');
}

function validateAccessibilitySnapshot(snapshot: unknown): string | { snapshot: string } {
  if (typeof snapshot === 'string') return snapshot;
  const aria = readSnapshotProperty(snapshot, 'snapshot');
  if (aria !== undefined) return { snapshot: aria };
  throw new Error('Checkpoint accessibility must be a string or an object containing only a snapshot string');
}

function readSnapshotProperty(snapshot: unknown, key: string): string | undefined {
  if (!snapshot || typeof snapshot !== 'object' || Reflect.ownKeys(snapshot).length !== 1) return;
  const property = Object.getOwnPropertyDescriptor(snapshot, key);
  if (typeof property?.value === 'string') return property.value;
  return undefined;
}

export function checkpointSuccessEnvelope(result: CreatedCheckpoint) {
  return createSuccessEnvelope({
    checkpointId: result.checkpointId,
    artifacts: result.artifacts,
    newConsoleErrors: result.newConsoleErrors,
    newPageErrors: result.newPageErrors,
    newNetworkFailures: result.newNetworkFailures,
    analyzerWarnings: result.analyzerWarnings,
  });
}

async function buildArtifactRecord(
  repoRoot: string,
  relativePath: string,
  kind: CheckpointArtifact['kind'],
  contents?: string | Uint8Array,
): Promise<CheckpointArtifact> {
  const hash = createHash('sha256');
  if (contents !== undefined) hash.update(contents);
  else for await (const chunk of createReadStream(path.resolve(repoRoot, relativePath))) hash.update(chunk as Buffer);
  return {
    kind,
    path: relativePath,
    sha256: hash.digest('hex'),
  };
}

async function cleanupArtifacts(store: ArtifactStore, relativePaths: string[]): Promise<void> {
  await Promise.all(relativePaths.map(relativePath => store.deleteArtifact(relativePath)));
}

function sanitizeCheckpointName(value: string): string {
  return value
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}
