import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  UploadPartCommand,
  type GetObjectCommandOutput,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type {
  SignedUrlConstraints,
  StorageAdapter,
  StorageAdapterCapabilities,
  StorageObjectStat,
} from '../types.js';
import {
  assertMultipartParts,
  assertValidSignedUrlExpiry,
  createNotFoundError,
  isNotFoundError,
} from './errors.js';
import { readS3ProbeBody } from './s3-probe-body.js';

interface S3LikeClient {
  send(command: unknown): Promise<any>;
}

export interface S3CompatibleAdapterConfig {
  name: string;
  bucket: string;
  client: S3LikeClient;
  capabilities?: StorageAdapterCapabilities;
  statNotFoundErrorNames?: string[];
  downloadNotFoundErrorNames?: string[];
}

const DEFAULT_CAPABILITIES: StorageAdapterCapabilities = {
  signedUploadUrls: true,
  signedDownloadUrls: true,
  multipart: true,
  proxyStreamingUpload: false,
  proxyStreamingDownload: true,
};

export function createS3CompatibleStorageAdapter(config: S3CompatibleAdapterConfig): StorageAdapter {
  const {
    name,
    bucket,
    client,
    capabilities = { ...DEFAULT_CAPABILITIES },
    statNotFoundErrorNames = ['NotFound'],
    downloadNotFoundErrorNames = ['NoSuchKey'],
  } = config;

  async function probeMissingObject(key: string): Promise<StorageObjectStat> {
    const command = new GetObjectCommand({ Bucket: bucket, Key: key, Range: 'bytes=0-0' });
    // This probe is a single read, even when the SDK would normally retry a failure.
    command.middlewareStack.add((next) => next, {
      name: 'retryMiddleware', step: 'finalizeRequest', priority: 'high', override: true,
    });
    let s3ErrorDocument = false;
    let emptySizeDocument = false;
    let hasS3RequestId = false;
    let emptyObject = false;
    // The SDK extracts the code after discarding the XML root. Bound the
    // original body before checking the envelope and returning it to the SDK.
    command.middlewareStack.add((next) => async (args) => {
      const result = await next(args);
      const response = result.response as {
        statusCode: number;
        headers: Record<string, string>;
        body?: Parameters<typeof readS3ProbeBody>[0];
      };
      hasS3RequestId = Boolean(response.headers['x-amz-request-id']);
      if (response.statusCode >= 300 && response.body) {
        const bytes = await readS3ProbeBody(response.body);
        if (!bytes) throw createNotFoundError();
        response.body = bytes;
        if (response.statusCode === 404 || response.statusCode === 416) {
          const xml = new TextDecoder().decode(bytes).trim();
          const envelope = /^(?:<\?xml\s[^?]*\?>\s*)?<([\w.-]+:|)Error(?:\s[^>]*)?>([\s\S]*)<\/\1Error\s*>$/.exec(xml);
          // Check the original fields before relying on the SDK's error details.
          const tags = /<!--[\s\S]*?-->|<(?:[\w.-]+:)?(Code|Key|Error|ActualObjectSize)(?=[\s/>])/g;
          const fields = [...(envelope?.[2] ?? '').matchAll(tags)].map((match) => match[1]);
          const oneCode = fields.filter((field) => field === 'Code').length === 1 && !fields.includes('Error');
          s3ErrorDocument = oneCode && fields.filter((field) => field === 'Key').length === 1;
          emptySizeDocument = oneCode && fields.filter((field) => field === 'ActualObjectSize').length === 1;
        }
      }
      emptyObject = hasS3RequestId && response.statusCode === 416 && response.headers['content-range'] === 'bytes */0';
      return result;
    }, { name: 'inspectObjectProbeResponse', step: 'deserialize', priority: 'low' });
    let response: GetObjectCommandOutput;
    try {
      response = await client.send(command);
      await response.Body?.transformToWebStream().cancel();
    } catch (error) {
      const miss = error as { name?: string; Key?: unknown; ActualObjectSize?: unknown; $metadata?: { httpStatusCode?: number } } | null;
      const confirmedEmptySize = hasS3RequestId && emptySizeDocument && miss?.$metadata?.httpStatusCode === 416 &&
        miss.name === 'InvalidRange' && (miss.ActualObjectSize === '0' || miss.ActualObjectSize === 0);
      if (emptyObject || confirmedEmptySize) return { key, size: 0 };
      const confirmed = s3ErrorDocument && miss?.$metadata?.httpStatusCode === 404 && miss.name === 'NoSuchKey' && miss.Key === key;
      throw createNotFoundError(undefined, confirmed ? key : undefined);
    }
    const contentRange = /^bytes 0-0\/([1-9]\d*)$/.exec(response.ContentRange ?? '');
    const { httpStatusCode } = response.$metadata;
    // A proxy can return its own ETag and honor Range on a fallback page.
    if (!hasS3RequestId) throw createNotFoundError();
    if (httpStatusCode === 206 && response.ContentLength !== undefined && response.ContentLength !== 1) throw createNotFoundError();
    const size = httpStatusCode === 206
      ? Number(contentRange?.[1])
      : httpStatusCode === 200 && response.ETag ? response.ContentLength : undefined;
    if (size === undefined || size < 0 || !Number.isSafeInteger(size)) throw createNotFoundError();
    return {
      key,
      size,
      contentType: response.ContentType,
      etag: response.ETag,
      lastModifiedAt: response.LastModified?.toISOString(),
    };
  }

  return {
    name,
    capabilities,

    async statObject({ key }): Promise<StorageObjectStat> {
      try {
        const response = await client.send(
          new HeadObjectCommand({
            Bucket: bucket,
            Key: key,
          })
        );

        return {
          key,
          size: response.ContentLength ?? 0,
          contentType: response.ContentType,
          etag: response.ETag,
          lastModifiedAt: response.LastModified?.toISOString(),
        };
      } catch (err: unknown) {
        if (isNotFoundError(err, { statusCode: 404 })) {
          return probeMissingObject(key);
        }
        if (isNotFoundError(err, { names: statNotFoundErrorNames })) {
          throw createNotFoundError();
        }
        throw err;
      }
    },

    async deleteObject(input: { key: string }): Promise<void> {
      await client.send(
        new DeleteObjectCommand({
          Bucket: bucket,
          Key: input.key,
        })
      );
    },

    async signUploadUrl(input: {
      key: string;
      expiresInSeconds: number;
      constraints?: SignedUrlConstraints;
    }): Promise<{ url: string; headers?: Record<string, string> }> {
      assertValidSignedUrlExpiry(input.expiresInSeconds);
      const command = new PutObjectCommand({
        Bucket: bucket,
        Key: input.key,
        ContentType: input.constraints?.contentType,
        ContentLength: input.constraints?.contentLength,
      });

      const url = await getSignedUrl(client as any, command, {
        expiresIn: input.expiresInSeconds,
      });

      const headers: Record<string, string> = {};
      if (input.constraints?.contentType) {
        headers['Content-Type'] = input.constraints.contentType;
      }

      return {
        url,
        headers: Object.keys(headers).length > 0 ? headers : undefined,
      };
    },

    async signDownloadUrl(input: {
      key: string;
      expiresInSeconds: number;
      constraints?: { responseContentType?: string };
    }): Promise<{ url: string; headers?: Record<string, string> }> {
      assertValidSignedUrlExpiry(input.expiresInSeconds);
      const command = new GetObjectCommand({
        Bucket: bucket,
        Key: input.key,
        ResponseContentType: input.constraints?.responseContentType,
      });

      const url = await getSignedUrl(client as any, command, {
        expiresIn: input.expiresInSeconds,
      });

      return { url };
    },

    async createMultipartUpload(input: {
      key: string;
      contentType?: string;
      metadata?: Record<string, string>;
    }): Promise<{ uploadId: string }> {
      const response = await client.send(
        new CreateMultipartUploadCommand({
          Bucket: bucket,
          Key: input.key,
          ContentType: input.contentType,
          Metadata: input.metadata,
        })
      );

      if (!response.UploadId) {
        throw new Error('Failed to create multipart upload: no UploadId returned');
      }

      return { uploadId: response.UploadId };
    },

    async signMultipartUploadPartUrl(input: {
      key: string;
      uploadId: string;
      partNumber: number;
      expiresInSeconds: number;
      constraints?: SignedUrlConstraints;
    }): Promise<{ url: string; headers?: Record<string, string> }> {
      assertValidSignedUrlExpiry(input.expiresInSeconds);
      const command = new UploadPartCommand({
        Bucket: bucket,
        Key: input.key,
        UploadId: input.uploadId,
        PartNumber: input.partNumber,
        ContentLength: input.constraints?.contentLength,
      });

      const url = await getSignedUrl(client as any, command, {
        expiresIn: input.expiresInSeconds,
      });

      return { url };
    },

    async completeMultipartUpload(input: {
      key: string;
      uploadId: string;
      parts: Array<{ partNumber: number; etag: string }>;
    }): Promise<void> {
      assertMultipartParts(input.parts);

      await client.send(
        new CompleteMultipartUploadCommand({
          Bucket: bucket,
          Key: input.key,
          UploadId: input.uploadId,
          MultipartUpload: {
            Parts: [...input.parts]
              .sort((a, b) => a.partNumber - b.partNumber)
              .map((part) => ({
                PartNumber: part.partNumber,
                ETag: part.etag,
              })),
          },
        })
      );
    },

    async abortMultipartUpload(input: { key: string; uploadId: string }): Promise<void> {
      await client.send(
        new AbortMultipartUploadCommand({
          Bucket: bucket,
          Key: input.key,
          UploadId: input.uploadId,
        })
      );
    },

    async openDownloadStream(input: {
      key: string;
      range?: { start: number; endInclusive: number };
    }): Promise<ReadableStream> {
      const command = new GetObjectCommand({
        Bucket: bucket,
        Key: input.key,
        Range: input.range ? `bytes=${input.range.start}-${input.range.endInclusive}` : undefined,
      });

      try {
        const response = await client.send(command);
        if (!response.Body) {
          throw new Error('No body in response');
        }
        return response.Body.transformToWebStream();
      } catch (err: unknown) {
        if (isNotFoundError(err, { names: downloadNotFoundErrorNames, statusCode: 404 })) {
          throw createNotFoundError();
        }
        throw err;
      }
    },
  };
}
