import { createUploadSessionService, type ProcessingService } from '../../src/index.js';

/**
 * Type checks only, run by `npm run typecheck`: the processing services a host
 * may pass. Written as inline objects, since only those are refused for a
 * property the parameter type does not name.
 */
type UploadConfig = Parameters<typeof createUploadSessionService>[0];

export function acceptsHostProcessingServices(config: Omit<UploadConfig, 'processingService'>, host: ProcessingService) {
  createUploadSessionService({ ...config, processingService: { triggerProcessing: host.triggerProcessing } });
  // Every method published in 0.9.0, which alone make a whole service.
  createUploadSessionService({
    ...config,
    processingService: {
      attachClientArtifact: host.attachClientArtifact,
      backfillMissingRenders: host.backfillMissingRenders,
      cleanupOrphanedArtifacts: host.cleanupOrphanedArtifacts,
      getArtifactDownloadStreamForFile: host.getArtifactDownloadStreamForFile,
      getArtifactDownloadUrl: host.getArtifactDownloadUrl,
      getArtifactDownloadUrlForFile: host.getArtifactDownloadUrlForFile,
      getReadableVersionForFile: host.getReadableVersionForFile,
      getWritableVersionForFile: host.getWritableVersionForFile,
      isEnabled: () => true,
      listArtifacts: host.listArtifacts,
      listArtifactsForFile: host.listArtifactsForFile,
      processJob: host.processJob,
      requireWritableFile: host.requireWritableFile,
      runProcessing: host.runProcessing,
      triggerProcessing: async () => ({ enqueued: false }),
    } satisfies ProcessingService,
  });
}
