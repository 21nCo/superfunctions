import type { FileFn } from '../../src/index.js';

/**
 * Resolves when the next processing run completes or fails, and removes both
 * listeners then, so repeated calls on one instance do not pile them up.
 */
export function nextProcessingSettled(events: FileFn['events']): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = () => {
      events.off('processing.completed', done);
      events.off('processing.failed', done);
      resolve();
    };
    events.on('processing.completed', done);
    events.on('processing.failed', done);
  });
}

/** Triggers processing of one version and resolves once that run has completed or failed. */
export async function processAndSettle(
  fileFn: FileFn,
  fileId: string,
  context: Parameters<FileFn['services']['processing']['triggerProcessingForFile']>[1],
  versionId: string,
): Promise<void> {
  const settled = nextProcessingSettled(fileFn.events);
  await fileFn.services.processing.triggerProcessingForFile(fileId, context, versionId);
  await settled;
}

const GENERATED_KEY_BODY = String.raw`filefn\/generated-artifacts\/art_[a-z0-9]+-[A-Za-z0-9_-]+`;

/** The key FileFn gives a generated artifact: `suffix` is a regular expression source for the end of the key (an extension, or nothing). */
export function generatedArtifactKeyPattern(suffix = '', { anchored = true } = {}): RegExp {
  return new RegExp(`${anchored ? '^' : ''}${GENERATED_KEY_BODY}${suffix}${anchored ? '$' : ''}`);
}
