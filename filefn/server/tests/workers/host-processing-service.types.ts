import { createProcessingRoutes, createUploadSessionService, type ProcessingService } from '../../src/index.js';

/**
 * Type checks only, run by `npm run typecheck`: the processing services a host
 * may pass. Written as inline objects, since only those are refused for a
 * property the parameter type does not name.
 */
type UploadConfig = Parameters<typeof createUploadSessionService>[0];

export function acceptsHostProcessingServices(config: Omit<UploadConfig, 'processingService'>, host: ProcessingService) {
  createUploadSessionService({ ...config, processingService: { triggerProcessing: host.triggerProcessing } });
  // Hosts can supply a complete processing service with these methods alone.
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

/** The file and version fields a host could supply before generation marks were added. */
interface PublishedFile {
  fileId: string;
  currentVersionId: string;
  ownerId: string;
  tenantId: string | null;
  visibility: 'private' | 'shared' | 'public';
  policy: string;
  name: string;
  mimeType: string;
  size: number;
}
interface PublishedVersion {
  versionId: string;
  fileId: string;
  storageKey: string;
  mimeType: string;
  size: number;
}

export function acceptsPublishedRecords(
  config: Omit<Parameters<typeof createProcessingRoutes>[0], 'service'>,
  host: ProcessingService,
  file: PublishedFile,
  version: PublishedVersion,
) {
  createProcessingRoutes({
    ...config,
    service: {
      ...host,
      getReadableVersionForFile: async () => ({ file, version }),
      getWritableVersionForFile: async () => ({ file, version }),
    },
  });
}
