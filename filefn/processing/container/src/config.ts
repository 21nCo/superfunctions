import type { Processor } from '@filefn/server';
import type { R2StorageConfig } from '@superfunctions/storage-r2';

export type ContainerEnv = Record<string, string | undefined>;

/** Processors the image can run. Audio and video are not offered yet. */
export const CONTAINER_PROCESSORS = ['thumbnail', 'svg-raster', 'pdf-preview', 'ocr'] as const;
export type ContainerProcessorName = (typeof CONTAINER_PROCESSORS)[number];

export interface ContainerConfig {
  port: number;
  token?: string;
  storage: R2StorageConfig;
  /** `memory`, or an ES module specifier whose default export creates the database adapter. */
  database: string;
  namespace?: string;
  /** Names of the processors the container runs: the stock selection, or the host's own processors. */
  processors: string[];
  maxRetries?: number;
  maxConcurrentJobs: number;
  /** Milliseconds a job request waits for a free slot before 503. */
  maxJobWaitMs: number;
  maxBodyBytes: number;
  ocrLanguage: string;
}

export class ContainerConfigError extends Error {
  constructor(message: string) {
    super(`FILEFN_CONTAINER_CONFIG_INVALID: ${message}`);
    this.name = 'ContainerConfigError';
  }
}

function text(env: ContainerEnv, key: string): string | undefined {
  const value = env[key]?.trim();
  return value || undefined;
}

function required(env: ContainerEnv, key: string): string {
  const value = text(env, key);
  if (value === undefined) throw new ContainerConfigError(`${key} is required`);
  return value;
}

function integer(env: ContainerEnv, key: string, fallback: number | undefined, min: number, max: number): number | undefined {
  const value = text(env, key);
  if (value === undefined) return fallback;
  const parsed = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new ContainerConfigError(`${key} must be an integer from ${min} to ${max}`);
  }
  return parsed;
}

export function resolveContainerProcessors(value?: string): ContainerProcessorName[] {
  const names = (value?.trim() || CONTAINER_PROCESSORS.join(','))
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  if (names.length === 0) throw new ContainerConfigError('FILEFN_PROCESSORS must name at least one processor');
  for (const name of names) {
    if (!(CONTAINER_PROCESSORS as readonly string[]).includes(name)) {
      throw new ContainerConfigError(`FILEFN_PROCESSORS: unknown processor "${name}" (use ${CONTAINER_PROCESSORS.join(', ')})`);
    }
  }
  if (names.includes('thumbnail')) names.push('svg-raster');
  return [...new Set(names)] as ContainerProcessorName[];
}

/** `type/subtype`, with or without parameters. FileFn matches no partial wildcard such as `image/*`. */
const MIME_TYPE = /^[^\s/*;]+\/[^\s/*;]+[ \t]*(;.*)?$/;

function isProcessorMimeType(value: unknown): boolean {
  return typeof value === 'string' && (value === '*/*' || MIME_TYPE.test(value));
}

/** Copies an array by index, so a gap is an `undefined` entry the checks see. */
function entriesOf(list: unknown[]): unknown[] {
  return Array.from({ length: list.length }, (_, index) => list[index]);
}

/**
 * Checks the processors a host passes to `startContainer` and returns them as
 * a new list. The list is the complete set: an empty or invalid one is
 * refused, never replaced by stock processors. Names may repeat, because FileFn
 * tells processors with the same name apart by their position.
 */
export function resolveHostProcessors(value: unknown): Processor[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ContainerConfigError('processors must be an array with at least one processor (leave the option out to run the FILEFN_PROCESSORS selection)');
  }
  return entriesOf(value).map((item, index) => {
    const processor = item as Partial<Processor> | null | undefined;
    if (typeof processor?.name !== 'string' || processor.name.trim() === '') {
      throw new ContainerConfigError(`processors[${index}] must have a name`);
    }
    const types: unknown = processor.supportedMimeTypes;
    if (!Array.isArray(types) || types.length === 0 || !entriesOf(types).every(isProcessorMimeType)) {
      throw new ContainerConfigError(`processors[${index}] ("${processor.name}") must list its supported MIME types, each as type/subtype or */*`);
    }
    if (typeof processor.process !== 'function') {
      throw new ContainerConfigError(`processors[${index}] ("${processor.name}") must have a process function`);
    }
    return processor as Processor;
  });
}

function jurisdiction(env: ContainerEnv): R2StorageConfig['jurisdiction'] {
  const value = text(env, 'FILEFN_R2_JURISDICTION');
  if (value === undefined || value === 'eu' || value === 'fedramp') return value;
  throw new ContainerConfigError('FILEFN_R2_JURISDICTION must be eu or fedramp');
}

/**
 * Reads the container's configuration from its environment. Storage is the
 * FileFn R2 adapter (an S3-compatible `FILEFN_R2_ENDPOINT` such as MinIO
 * replaces the account endpoint); the database is `FILEFN_DATABASE`. With
 * `hostProcessors`, those are the processors and `FILEFN_PROCESSORS` is not read.
 */
export function readContainerConfig(env: ContainerEnv, hostProcessors?: readonly Processor[]): ContainerConfig {
  const endpoint = text(env, 'FILEFN_R2_ENDPOINT');
  const ocrLanguage = text(env, 'FILEFN_OCR_LANGUAGE') ?? 'eng';
  if (!/^\w+(\+\w+)*$/.test(ocrLanguage)) {
    throw new ContainerConfigError('FILEFN_OCR_LANGUAGE must be tesseract language codes joined by +');
  }
  const storage: R2StorageConfig = {
    accountId: endpoint ? text(env, 'FILEFN_R2_ACCOUNT_ID') ?? 'endpoint' : required(env, 'FILEFN_R2_ACCOUNT_ID'),
    bucket: required(env, 'FILEFN_R2_BUCKET'),
    accessKeyId: required(env, 'FILEFN_R2_ACCESS_KEY_ID'),
    secretAccessKey: required(env, 'FILEFN_R2_SECRET_ACCESS_KEY'),
  };
  const region = text(env, 'FILEFN_R2_REGION');
  const storageJurisdiction = jurisdiction(env);
  if (endpoint) storage.endpoint = endpoint;
  if (region) storage.region = region;
  if (storageJurisdiction) storage.jurisdiction = storageJurisdiction;

  // Without a token anyone who reaches the port can run (and force) jobs for
  // any file, so one is required unless the deployment opts out explicitly.
  const token = text(env, 'FILEFN_CONTAINER_TOKEN');
  // Read raw: a blank value is refused too, not treated as unset.
  const allowUnauthenticated = env.FILEFN_CONTAINER_ALLOW_UNAUTHENTICATED;
  if (allowUnauthenticated !== undefined && allowUnauthenticated !== 'true' && allowUnauthenticated !== 'false') {
    throw new ContainerConfigError('FILEFN_CONTAINER_ALLOW_UNAUTHENTICATED must be true or false');
  }
  if (!token && allowUnauthenticated !== 'true') {
    throw new ContainerConfigError(
      'FILEFN_CONTAINER_TOKEN is required (set FILEFN_CONTAINER_ALLOW_UNAUTHENTICATED=true only when nothing but a trusted caller can reach the container)',
    );
  }

  return {
    port: integer(env, 'PORT', 8080, 0, 65_535)!,
    token,
    storage,
    database: required(env, 'FILEFN_DATABASE'),
    namespace: text(env, 'FILEFN_NAMESPACE'),
    processors: hostProcessors?.map((processor) => processor.name) ?? resolveContainerProcessors(env.FILEFN_PROCESSORS),
    maxRetries: integer(env, 'FILEFN_PROCESSING_MAX_RETRIES', undefined, 0, 1_000),
    maxConcurrentJobs: integer(env, 'FILEFN_CONTAINER_MAX_CONCURRENT_JOBS', 2, 1, 64)!,
    maxJobWaitMs: integer(env, 'FILEFN_CONTAINER_JOB_WAIT_MS', 60_000, 0, 600_000)!,
    maxBodyBytes: integer(env, 'FILEFN_CONTAINER_MAX_BODY_BYTES', 256 * 1024, 1_024, 16 * 1024 * 1024)!,
    ocrLanguage,
  };
}
