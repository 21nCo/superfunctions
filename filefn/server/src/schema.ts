import type { TableSchema, TableSchemaMap } from '@superfunctions/db';

export interface FileFnSchemaOptions {
  namespace?: string;
  /**
   * Declare what `@superfunctions/db` needs to serve the built-in list with
   * `findRelatedPage` (Memory, or Drizzle on PostgreSQL): the `filePermissions`
   * to `files` relation (the SQL migration generator emits no foreign key for it) and the
   * ordered indexes of both tables. Pass the same option to the adapter's
   * `adapterSchema` and to `superfunctions generate`. The files list index
   * (`updatedAt` descending, `fileId` ascending, unique) is declared but not
   * generated: create it by hand, as the listing docs show. Without this
   * option, or on another adapter, listing uses the portable reads.
   */
  relatedPaging?: boolean;
}

export function getSchema(options: FileFnSchemaOptions = {}): { version: number; schemas: TableSchema[] } {
  const ns = options.namespace || 'filefn';
  const relatedPaging = options.relatedPaging === true;

  const files: TableSchema = {
    modelName: 'files',
    fields: {
      fileId: { type: 'string', required: true, unique: true },
      currentVersionId: { type: 'string', required: true },
      generationId: { type: 'string', required: false },
      originVersionId: { type: 'string', required: false },
      ownerId: { type: 'string', required: true },
      tenantId: { type: 'string', required: false },
      visibility: { type: 'string', required: true },
      policy: { type: 'string', required: true },
      mimeType: { type: 'string', required: true },
      size: { type: 'number', required: true },
      name: { type: 'string', required: true },
      metadata: { type: 'json', required: false },
      createdAt: { type: 'string', required: true },
      updatedAt: { type: 'string', required: true },
    },
    indexes: [
      { name: `${ns}_files_owner_idx`, fields: ['ownerId'] },
      { name: `${ns}_files_tenant_idx`, fields: ['tenantId'] },
      // List reads for `GET /` (`updatedAt` and file ID, scanned backward for
      // older rows and forward inside one `updatedAt` group) for tenant
      // visibility and ownership.
      { name: `${ns}_files_tenant_list_idx`, fields: ['tenantId', 'visibility', 'updatedAt', 'fileId'] },
      { name: `${ns}_files_owner_list_idx`, fields: ['ownerId', 'tenantId', 'updatedAt', 'fileId'] },
    ],
    ...(relatedPaging && {
      relatedPageIndexes: [{
        fields: [{ field: 'updatedAt', direction: 'desc' }, { field: 'fileId', direction: 'asc' }],
        unique: true,
      }],
    }),
  };

  const fileVersions: TableSchema = {
    modelName: 'fileVersions',
    fields: {
      versionId: { type: 'string', required: true, unique: true },
      fileId: { type: 'string', required: true },
      generationId: { type: 'string', required: false },
      storageKey: { type: 'string', required: true },
      storageTarget: { type: 'string', required: false },
      mimeType: { type: 'string', required: true },
      size: { type: 'number', required: true },
      checksumSha256Base64: { type: 'string', required: false },
      tenantId: { type: 'string', required: false },
      createdAt: { type: 'string', required: true },
    },
    indexes: [
      { name: `${ns}_versions_file_idx`, fields: ['fileId'] },
      { name: `${ns}_versions_checksum_idx`, fields: ['checksumSha256Base64', 'tenantId'] },
    ],
  };

  const uploadSessions: TableSchema = {
    modelName: 'uploadSessions',
    fields: {
      uploadSessionId: { type: 'string', required: true, unique: true },
      status: { type: 'string', required: true },
      policy: { type: 'string', required: true },
      fileId: { type: 'string', required: false },
      fileName: { type: 'string', required: true },
      mimeType: { type: 'string', required: true },
      size: { type: 'number', required: true },
      uploadMode: { type: 'string', required: true },
      chunkSizeBytes: { type: 'number', required: true },
      totalParts: { type: 'number', required: true },
      storageKey: { type: 'string', required: true },
      storageUploadId: { type: 'string', required: false },
      // Lowercase for migration generators that emit unquoted column names.
      uploadtarget: { type: 'string', required: false },
      ownerId: { type: 'string', required: true },
      tenantId: { type: 'string', required: false },
      metadata: { type: 'json', required: false },
      // Both key columns are unique twice over, because schema generators read
      // different forms: the field flag gives Prisma its @unique; the named
      // index below is what Kysely creates and what every migration diff
      // reconciles on an existing table. FileFn rereads a keyed init's key in
      // any case. Bounded, so MySQL can index them: a scoped key, pending or
      // admitted, is under 80 characters, and a legacy raw key at most 255
      // (input validation).
      scopedIdempotencyKey: { type: 'string', required: false, unique: true, maxLength: 80 },
      // Read, never given a value: raw keys stored by 0.6 and earlier, and
      // scoped keys stored by 0.7 and 0.8.
      idempotencyKey: { type: 'string', required: false, unique: true, maxLength: 255 },
      idempotencyPayloadHash: { type: 'string', required: false },
      // Lowercase: the CLI adds a column to an existing table unquoted, and
      // PostgreSQL folds an unquoted name to lowercase.
      admission: { type: 'string', required: false, maxLength: 16 },
      completionVersionId: { type: 'string', required: false },
      completionClaim: { type: 'string', required: false },
      completionStitchBuckets: { type: 'json', required: false },
      completionPublication: { type: 'json', required: false },
      uploadSessionToken: { type: 'string', required: false },
      uploadSessionTokenHash: { type: 'string', required: false },
      expiresAt: { type: 'string', required: true },
      createdAt: { type: 'string', required: true },
    },
    indexes: [
      { name: `${ns}_sessions_idem_idx`, fields: ['idempotencyKey'], unique: true },
      { name: `${ns}_sessions_scoped_idem_idx`, fields: ['scopedIdempotencyKey'], unique: true },
      { name: `${ns}_sessions_expires_idx`, fields: ['expiresAt'] },
    ],
  };

  const uploadParts: TableSchema = {
    modelName: 'uploadParts',
    fields: {
      uploadSessionId: { type: 'string', required: true },
      partNumber: { type: 'number', required: true },
      etag: { type: 'string', required: true },
      size: { type: 'number', required: true },
      checksumSha256Base64: { type: 'string', required: false },
    },
    indexes: [
      { name: `${ns}_parts_session_idx`, fields: ['uploadSessionId'] },
    ],
    constraints: [
      { name: `${ns}_parts_unique`, type: 'unique', fields: ['uploadSessionId', 'partNumber'] },
    ],
  };

  const filePermissions: TableSchema = {
    modelName: 'filePermissions',
    fields: {
      permissionId: { type: 'string', required: true, unique: true },
      fileId: {
        type: 'string',
        required: true,
        ...(relatedPaging && { references: { model: 'files', field: 'fileId' } }),
      },
      userId: { type: 'string', required: false },
      role: { type: 'string', required: false },
      tenantId: { type: 'string', required: false },
      canRead: { type: 'boolean', required: true },
      canWrite: { type: 'boolean', required: true },
      canDelete: { type: 'boolean', required: true },
      canShare: { type: 'boolean', required: true },
      expiresAt: { type: 'string', required: false },
      createdAt: { type: 'string', required: true },
    },
    indexes: [
      { name: `${ns}_perms_file_idx`, fields: ['fileId'] },
      { name: `${ns}_perms_user_idx`, fields: ['userId'] },
      ...(relatedPaging ? [
        { name: `${ns}_perms_user_read_idx`, fields: ['userId', 'canRead', 'fileId', 'expiresAt'] },
        { name: `${ns}_perms_tenant_read_idx`, fields: ['tenantId', 'canRead', 'fileId', 'expiresAt'] },
      ] : []),
    ],
    ...(relatedPaging && {
      relatedPageIndexes: ['userId', 'tenantId'].map((holder) => ({
        fields: [holder, 'canRead', 'fileId', 'expiresAt'].map((field) => ({ field, direction: 'asc' as const })),
      })),
    }),
  };

  const fileShares: TableSchema = {
    modelName: 'fileShares',
    fields: {
      tokenHash: { type: 'string', required: true, unique: true },
      fileId: { type: 'string', required: true },
      versionId: { type: 'string', required: false },
      expiresAt: { type: 'string', required: false },
      requiresAuth: { type: 'boolean', required: true },
      maxDownloads: { type: 'number', required: false },
      downloads: { type: 'number', required: true },
      createdAt: { type: 'string', required: true },
      revokedAt: { type: 'string', required: false },
    },
    indexes: [
      { name: `${ns}_shares_file_idx`, fields: ['fileId'] },
    ],
  };

  const fileArtifacts: TableSchema = {
    modelName: 'fileArtifacts',
    fields: {
      artifactId: { type: 'string', required: true, unique: true },
      fileId: { type: 'string', required: true },
      versionId: { type: 'string', required: true },
      generationId: { type: 'string', required: false },
      kind: { type: 'string', required: true },
      storageKey: { type: 'string', required: true },
      mimeType: { type: 'string', required: true },
      size: { type: 'number', required: false },
      metadata: { type: 'json', required: false },
      createdAt: { type: 'string', required: true },
    },
    indexes: [
      { name: `${ns}_artifacts_file_idx`, fields: ['fileId'] },
      { name: `${ns}_artifacts_version_idx`, fields: ['versionId'] },
    ],
  };

  return {
    // 2: uploadSessions.admission, the bounded unique idempotencyKey (FILE-92),
    // and the files list indexes (FILE-99).
    // 3: uploadSessions.scopedIdempotencyKey and its unique index (FILE-44),
    // completionStitchBuckets (FILE-173), and the nullable generationId on
    // files, fileVersions and fileArtifacts (FILE-197), and fileVersions.storageTarget (FILE-217).
    // 4: uploadSessions.uploadtarget (FILE-174).
    version: 4,
    schemas: [files, fileVersions, uploadSessions, uploadParts, filePermissions, fileShares, fileArtifacts],
  };
}

export function getSchemaMap(options: FileFnSchemaOptions = {}): TableSchemaMap {
  const { schemas } = getSchema(options);
  return Object.fromEntries(schemas.map(s => [s.modelName, s]));
}
