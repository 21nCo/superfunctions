import {
  type LegacyPendingUploadSummary,
  type OfflineQueueStageResult,
  OfflineQueueError,
  type OfflineQueueDirectoryHandle,
  type OfflineQueueUsage,
} from './queue-contract.js';
import type { QueueContext } from './queue-context.js';
import {
  sha256Hex,
  LEGACY_CLAIMS_DIR,
  getFile,
  isNotFound,
  isQuotaError,
  snapshot,
  legacyIncarnation,
  type LegacyClaim,
  requireId,
  randomId,
  writeFile,
  isPrincipalMismatch,
  MISMATCH_REFUSAL,
  isAbort,
} from './queue-support.js';
import { assertValidExplicitFileId, generateFileId } from '../upload-manager.js';
import { OPFSStore, type PendingUpload } from './opfs-store.js';

export async function listLegacyUploads(this: QueueContext): Promise<LegacyPendingUploadSummary[]> {
  const store = this.legacyStore();
  return this.disclosing(() =>
    this.transact(
      async () => {
        const summaries: LegacyPendingUploadSummary[] = [];
        for (const uploadSessionId of await store.listPendingUploads()) {
          // Metadata only: listing never reads a staged file's bytes.
          const upload = await store.getPendingUploadMetadata(uploadSessionId);
          if (!upload) continue;
          summaries.push({
            uploadSessionId,
            ...(upload.fileId ? { fileId: upload.fileId } : {}),
            fileName: upload.fileName,
            mimeType: upload.mimeType,
            size: upload.size,
            createdAt: upload.createdAt,
          });
        }
        return summaries;
      },
      { disclose: true },
    ),
  );
}

export async function migrateLegacyUpload(
  this: QueueContext,
  uploadSessionId: string,
  options: { ownershipVerified: true; entryId?: string },
): Promise<OfflineQueueStageResult> {
  this.assertUsable();
  if (options?.ownershipVerified !== true) {
    throw new OfflineQueueError('FILEFN_QUEUE_MIGRATION_UNVERIFIED', 'Migration needs independent ownership evidence', {
      uploadSessionId,
    });
  }
  const store = this.legacyStore();
  const claimName = (await sha256Hex(JSON.stringify(['legacy', uploadSessionId]))).slice(0, 40);
  const claimsDirName = (await sha256Hex(this.legacyRootDirName)).slice(0, 40);
  // The migration's source identity: the legacy root and its upload, as
  // claims are kept per root (legacy session IDs are only unique per root).
  const source = `${claimsDirName}:${uploadSessionId}`;
  const claimsDir = async (root: OfflineQueueDirectoryHandle) => {
    const claims = await root.getDirectoryHandle(LEGACY_CLAIMS_DIR, { create: true });
    return claims.getDirectoryHandle(claimsDirName, { create: true });
  };
  // Reading creates nothing: a missing claims directory means no claim.
  const readClaim = async (root: OfflineQueueDirectoryHandle): Promise<Blob | null> => {
    try {
      const claims = await root.getDirectoryHandle(LEGACY_CLAIMS_DIR);
      return await getFile(await claims.getDirectoryHandle(claimsDirName), claimName);
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  };
  const partitionId = await this.partitionId();
  // Out of storage while preparing, reading or claiming: the typed capacity
  // refusal. Nothing is removed, so the legacy upload (and a claim already
  // written) stays and a retry completes the migration.
  const quotaRefusal = async (): Promise<OfflineQueueStageResult> => {
    let usage: OfflineQueueUsage = { entries: 0, bytes: 0 };
    try {
      usage = await this.usage();
    } catch (error) {
      if (!isQuotaError(error)) throw error;
    }
    return { status: 'refused', reason: 'capacity', limit: 'quota', usage, limits: this.limits };
  };
  // Fenced at the outermost boundary, after the legacy lock (whose
  // coordinator may return late) and every transaction inside it.
  return this.disclosing<OfflineQueueStageResult>(
    (after) =>
      this.withLegacyLock(async () => {
        // Read under the partition lock and the principal check, like every other read.
        let found;
        try {
          found = await this.readLegacyForMigration(readClaim, store, uploadSessionId);
        } catch (error) {
          if (isQuotaError(error)) return quotaRefusal();
          throw error;
        }
        const claim = found.claim;
        const claimedHere =
          claim !== null &&
          claim !== 'unreadable' &&
          claim.partitionId === partitionId &&
          claim.queueRoot === this.rootDirName;
        if (claim !== null && !claimedHere) {
          // Another destination (partition or queue root) admitted it, or the
          // claim cannot be read: its own retry removes the record.
          return { status: 'refused', reason: 'already-migrated' } as const;
        }
        const legacy = found.legacy;
        if (!legacy) {
          if (claimedHere) {
            // Admitted here and removed since (by another tab's migration, say): the entry it became.
            let admitted;
            try {
              admitted = await this.transact(
                async (root) => {
                  const partitionDir = await this.partitionDir(root);
                  const { records, cancelled } = await this.scanIn(partitionDir);
                  const record = records.find((r) => r.migratedFrom === source);
                  const gone =
                    cancelled.some((r) => r.migratedFrom === source) ||
                    (await this.loadMeta(partitionDir)).migrated.includes(source);
                  return { record, gone };
                },
                { disclose: true },
              );
            } catch (error) {
              if (isQuotaError(error)) return quotaRefusal();
              throw error;
            }
            if (admitted.record) return { status: 'staged', entry: snapshot(admitted.record) } as const;
            if (admitted.gone) return { status: 'refused', reason: 'already-migrated' } as const;
          }
          throw new OfflineQueueError('FILEFN_QUEUE_NOT_FOUND', 'Legacy upload not found', { uploadSessionId });
        }
        assertValidExplicitFileId(legacy.fileId);
        const incarnation = await legacyIncarnation(legacy);
        if (claimedHere && (claim as LegacyClaim).incarnation !== incarnation) {
          // The record was rewritten under the same upload ID after this
          // admission took it (its cleanup was interrupted, say): another
          // incarnation. It is neither admitted under this claim nor removed.
          return { status: 'refused', reason: 'already-migrated' } as const;
        }
        const fileId = legacy.fileId ?? generateFileId();
        // A retry recovers the admission its claim names (entry ID included),
        // whatever entry ID it asks for.
        const entryId = claimedHere ? (claim as LegacyClaim).entryId : requireId(options.entryId ?? fileId, 'entryId');
        const admissionId = claimedHere ? (claim as LegacyClaim).admissionId : randomId('adm');
        if (!claimedHere) {
          // Written before the entry: no other destination (partition or
          // queue root) admits it from here on.
          const written: LegacyClaim = {
            v: 2,
            partitionId,
            queueRoot: this.rootDirName,
            entryId,
            uploadSessionId,
            admissionId,
            incarnation,
          };
          try {
            await this.transact(async (root) => {
              await writeFile(await claimsDir(root), claimName, JSON.stringify(written), this.state.txFence);
            });
          } catch (error) {
            if (isQuotaError(error)) return quotaRefusal();
            throw error;
          }
        }
        const result = await this.stageBytes(
          {
            entryId,
            // Never supersedes an existing entry: that is refused as a generation conflict.
            expectedGeneration: 0,
            policy: legacy.policy,
            file: new Blob([]),
            fileName: legacy.fileName,
            mimeType: legacy.mimeType,
            fileId,
            metadata: legacy.metadata,
            localSource: legacy.localSource,
          },
          legacy.fileData,
          { source, key: legacy.idempotencyKey, keyShared: found.keyShared, admissionId },
          after,
        );
        if (
          result.status === 'refused' &&
          (result.reason === 'generation-conflict' ||
            result.reason === 'publication-pending' ||
            result.reason === 'capacity')
        ) {
          // Refused in the transaction that found no admission of this upload
          // in the partition: nothing was admitted. The claim goes (still under
          // the legacy lock), so a retry may choose a free entry ID; one that
          // committed, or whose outcome is unknown (a principal switch), keeps
          // its claim and destination.
          await this.transact(async (root) => {
            let claims: OfflineQueueDirectoryHandle;
            try {
              claims = await (await root.getDirectoryHandle(LEGACY_CLAIMS_DIR)).getDirectoryHandle(claimsDirName);
            } catch (error) {
              if (isNotFound(error)) return;
              throw error;
            }
            if (await getFile(claims, claimName)) await this.removePath(claims, claimName);
          });
          return result;
        }
        if (result.status === 'staged' || (result.status === 'refused' && result.reason === 'already-migrated')) {
          // Removed under the partition lock, behind the principal check; the
          // claim stays. A switch during that cleanup keeps the entry and its
          // admission with their owner, and this caller gets no entry of it.
          // The same transaction reads the record and the entry again: only
          // the incarnation this admission took is removed, and only while the
          // partition's entry from it is this admission's (or that entry is
          // gone). A record rewritten in the meantime stays, refused.
          let removal: 'removed' | 'kept';
          try {
            removal = await this.transact(async (root) => {
              const current = await store.readPendingUploadConfirmed(uploadSessionId);
              if (!current) return 'removed';
              if ((await legacyIncarnation(current)) !== incarnation) return 'kept';
              const partitionDir = await this.partitionDir(root);
              const admitted = Object.values(await this.scanIn(partitionDir))
                .flat()
                .find((record) => record.migratedFrom === source);
              const ours = admitted
                ? admitted.migrationAdmission === admissionId
                : (await this.loadMeta(partitionDir)).migrated.includes(source);
              if (!ours) return 'kept';
              await this.state.txFence!();
              await store.deletePendingUpload(uploadSessionId);
              return 'removed';
            });
          } catch (error) {
            if (isPrincipalMismatch(error)) return { status: 'refused', reason: 'principal-mismatch' } as const;
            throw error;
          }
          if (removal === 'kept') return { status: 'refused', reason: 'already-migrated' } as const;
        }
        return result;
      }),
    MISMATCH_REFUSAL,
  );
}

// ---- internals ----

/** The legacy upload, the partition that claimed it (if any) and whether its key is shared, read behind the principal check. */
export async function readLegacyForMigration(
  this: QueueContext,
  readClaim: (root: OfflineQueueDirectoryHandle) => Promise<Blob | null>,
  store: OPFSStore,
  uploadSessionId: string,
): Promise<{ claim: LegacyClaim | 'unreadable' | null; legacy: PendingUpload | null; keyShared: boolean }> {
  return this.transact(
    async (root) => {
      const blob = await readClaim(root);
      // A read error propagates (it says nothing about the claim). Content
      // that does not parse is a claim write that never committed (OPFS
      // commits on close): no claim. A committed claim that does not name a
      // whole destination is never taken for "no claim": that would admit
      // the upload twice.
      let claim: LegacyClaim | 'unreadable' | null = null;
      if (blob) {
        const text = await blob.text();
        let parsed: Partial<LegacyClaim> | null = null;
        try {
          parsed = JSON.parse(text) as Partial<LegacyClaim>;
        } catch {
          parsed = null;
        }
        if (parsed !== null) {
          claim =
            typeof parsed === 'object' &&
            typeof parsed.partitionId === 'string' &&
            typeof parsed.queueRoot === 'string' &&
            typeof parsed.entryId === 'string' &&
            typeof parsed.admissionId === 'string'
              ? (parsed as LegacyClaim)
              : 'unreadable';
        }
      }
      // Only a confirmed absence is "no record": any other read failure
      // throws and the migration fails retryably, keeping claim and record.
      const legacy = await store.readPendingUploadConfirmed(uploadSessionId);
      let keyShared = false;
      if (legacy?.idempotencyKey !== undefined) {
        for (const other of await store.listPendingUploads()) {
          if (other === uploadSessionId) continue;
          let otherKey: string | undefined;
          try {
            const metadata = await store.readPendingMetadataConfirmed(other);
            if (!metadata) continue;
            otherKey = metadata.idempotencyKey;
          } catch (error) {
            if (isQuotaError(error)) throw error;
            // A sibling that cannot be read may share the key: never take it over on a read that proves nothing.
            keyShared = true;
            break;
          }
          if (otherKey === legacy.idempotencyKey) {
            keyShared = true;
            break;
          }
        }
      }
      return { claim, legacy, keyShared };
    },
    { disclose: true },
  );
}

/** Runs `fn` under the lock of the legacy directory, shared by every partition and tab. */
export async function withLegacyLock<T>(this: QueueContext, fn: () => Promise<T>): Promise<T> {
  this.assertUsable();
  try {
    return await this.coordinator!.request(
      `filefn-offline-legacy:${this.legacyRootDirName}`,
      { signal: this.lifetime.signal },
      fn,
    );
  } catch (error) {
    if (this.state.disposed && isAbort(error))
      throw new OfflineQueueError('FILEFN_QUEUE_DISPOSED', 'Offline queue was disposed');
    throw error;
  }
}

export function legacyStore(this: QueueContext): OPFSStore {
  const getRoot = this.getRoot!;
  return new OPFSStore({ rootDir: this.legacyRootDirName, getRoot });
}
