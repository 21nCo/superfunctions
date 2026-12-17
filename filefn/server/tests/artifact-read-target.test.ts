import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import type { StorageAdapter } from '@superfunctions/storage';
import { describe, expect, it } from 'vitest';
import { createFileFn, createProcessingService, type Processor } from '../src/index.js';
import { createEventEmitter } from '../src/events.js';
import { createPolicyRegistry } from '../src/policies.js';
import { processAndSettle } from './helpers/processing-settled.js';

const owner = { principalId: 'owner', tenantId: 'tenant' };
const SOURCE_BYTES = new Uint8Array([1, 2, 3]);
const ARTIFACT_BYTES = new TextEncoder().encode('thumbnail-bytes');

/** Storage that keeps objects per target and signs download URLs that name the target they were signed for. */
function createTargetedStorage() {
  const objects = new Map<string, Uint8Array>();
  const keyOf = (input: { key: string; target?: string }) => `${input.target}:${input.key}`;
  const storage: StorageAdapter = {
    name: 'targeted-test',
    capabilities: { signedUploadUrls: false, signedDownloadUrls: true, multipart: false, proxyStreamingUpload: true, proxyStreamingDownload: true },
    async statObject(input) {
      const bytes = objects.get(keyOf(input));
      if (!bytes) throw Object.assign(new Error('Object not found'), { code: 'STORAGE_NOT_FOUND' });
      return { key: input.key, size: bytes.byteLength };
    },
    async deleteObject(input) { objects.delete(keyOf(input)); },
    async openUploadStream(input) {
      const chunks: Uint8Array[] = [];
      return new WritableStream<Uint8Array>({
        write(chunk) { chunks.push(chunk); },
        close() { objects.set(keyOf(input), Buffer.concat(chunks)); },
      });
    },
    async openDownloadStream(input) {
      const bytes = objects.get(keyOf(input));
      if (!bytes) throw Object.assign(new Error('Object not found'), { code: 'STORAGE_NOT_FOUND' });
      return new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } });
    },
    async signDownloadUrl(input) {
      return { url: `https://signed.test/${input.target}/${input.key}` };
    },
  };
  return { storage, objects, keyOf };
}

const processor: Processor = {
  name: 'thumbnail',
  supportedMimeTypes: ['image/png'],
  async process(input) {
    return { success: true, artifacts: [{ kind: 'thumbnail-small', data: ARTIFACT_BYTES, mimeType: 'image/png', storageKey: `${input.storageKey}-thumb.png` }] };
  },
};

/** One FileFn over shared data whose policy puts artifacts in `artifactStorageTarget`. */
function build(shared: { database: ReturnType<typeof memoryAdapter>; storage: StorageAdapter }, artifactStorageTarget: string) {
  return createFileFn({
    database: shared.database,
    storage: shared.storage,
    namespace: 'filefn',
    policies: [{ name: 'photos', visibility: 'private', storageTarget: 'sources', artifactStorageTarget }],
    processing: { enabled: true, processors: [processor] },
  });
}

async function publishUnderTargetA() {
  const { storage, objects, keyOf } = createTargetedStorage();
  const targeted = { objects, keyOf };
  const shared = { database: memoryAdapter(), storage };
  const before = build(shared, 'target-a');
  objects.set(keyOf({ key: 'src/one.png', target: 'sources' }), SOURCE_BYTES);
  const imported = await before.services.files.importObject({
    storageKey: 'src/one.png', principalId: 'owner', tenantId: 'tenant', fileName: 'one.png', mimeType: 'image/png', size: SOURCE_BYTES.byteLength, policy: 'photos',
  });
  await processAndSettle(before, imported.file.fileId, owner, imported.version.versionId);
  const [artifact] = await before.services.processing.listArtifactsForFile(imported.file.fileId, owner);
  expect(objects.has(keyOf({ key: artifact.storageKey, target: 'target-a' }))).toBe(true);
  // The policy's artifact target changes after publication; the object stays in target-a.
  const after = build(shared, 'target-b');
  return { after, artifact, fileId: imported.file.fileId, shared, ...targeted };
}

describe('artifact reads after the policy artifact target changes', () => {
  it('signs a file-scoped download for the target the artifact was published to', async () => {
    const { after, artifact, fileId } = await publishUnderTargetA();
    const { processing } = after.services;
    const expected = `https://signed.test/target-a/${artifact.storageKey}`;

    expect((await processing.getArtifactDownloadUrlForFile(fileId, artifact.artifactId, owner)).url).toBe(expected);
  });

  it('signs the unscoped service download for the target the artifact was published to', async () => {
    const { artifact, shared } = await publishUnderTargetA();
    const service = createProcessingService({
      db: shared.database,
      storage: shared.storage,
      events: createEventEmitter(),
      namespace: 'filefn',
      processors: [],
      enabled: true,
      policies: createPolicyRegistry([{ name: 'photos', visibility: 'private', storageTarget: 'sources', artifactStorageTarget: 'target-b' }]),
    });

    expect((await service.getArtifactDownloadUrl(artifact.artifactId, owner)).url).toBe(`https://signed.test/target-a/${artifact.storageKey}`);
  });

  it('proxies the bytes from the target the artifact was published to', async () => {
    const { after, artifact, fileId } = await publishUnderTargetA();

    const { stream } = await after.services.processing.getArtifactDownloadStreamForFile(fileId, artifact.artifactId, owner);

    expect(new Uint8Array(await new Response(stream).arrayBuffer())).toEqual(ARTIFACT_BYTES);
  });

  it("signs the render descriptor's artifact URL for the published target", async () => {
    const { after, artifact, fileId } = await publishUnderTargetA();

    const descriptor = await after.services.files.getRenderDescriptor(fileId, { intent: 'thumbnail' }, owner);

    expect(descriptor.source.mode).toBe('artifact');
    expect(descriptor.source).toMatchObject({ url: `https://signed.test/target-a/${artifact.storageKey}` });
  });

  it('deletes the object from the target it was published to', async () => {
    const { after, artifact, fileId, objects, keyOf } = await publishUnderTargetA();
    const published = keyOf({ key: artifact.storageKey, target: 'target-a' });
    expect(objects.has(published)).toBe(true);

    await after.deleteFile({ fileId }, owner);

    expect(objects.has(published)).toBe(false);
  });
});
