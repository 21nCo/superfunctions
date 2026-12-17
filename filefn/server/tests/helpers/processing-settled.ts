import type { FileFn } from '../../src/index.js';

/** The ids a processing event carries. */
interface ProcessingRunRef {
  fileId: string;
  versionId: string;
}

const SETTLE_TIMEOUT_MS = 10_000;

/**
 * Resolves when the next processing run completes or fails (for `run` only, when given), and removes both
 * listeners then. Rejects after a timeout, so a run that emits neither event fails the test clearly.
 */
export function nextProcessingSettled(events: FileFn['events'], run?: ProcessingRunRef): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      events.off('processing.completed', onEvent);
      events.off('processing.failed', onEvent);
    };
    const onEvent = (payload: Partial<ProcessingRunRef>) => {
      if (run && (payload.fileId !== run.fileId || payload.versionId !== run.versionId)) return;
      cleanup();
      resolve();
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('processing emitted neither processing.completed nor processing.failed'));
    }, SETTLE_TIMEOUT_MS);
    events.on('processing.completed', onEvent);
    events.on('processing.failed', onEvent);
  });
}

/** Triggers processing of one version and resolves once that run has completed or failed. */
export async function processAndSettle(
  fileFn: FileFn,
  fileId: string,
  context: Parameters<FileFn['services']['processing']['triggerProcessingForFile']>[1],
  versionId: string,
): Promise<void> {
  const settled = nextProcessingSettled(fileFn.events, { fileId, versionId });
  await fileFn.services.processing.triggerProcessingForFile(fileId, context, versionId);
  await settled;
}

const GENERATED_KEY_BODY = String.raw`filefn\/generated-artifacts\/art_[a-z0-9]+-[A-Za-z0-9_-]+`;

/** The key FileFn gives a generated artifact: `suffix` is a regular expression source for the end of the key (an extension, or nothing). */
export function generatedArtifactKeyPattern(suffix = '', { anchored = true } = {}): RegExp {
  return new RegExp(`${anchored ? '^' : ''}${GENERATED_KEY_BODY}${suffix}${anchored ? '$' : ''}`);
}
