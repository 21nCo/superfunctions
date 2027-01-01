export type RenderIntent = 'thumbnail' | 'preview' | 'full' | 'download';
export type RenderState = 'ready' | 'processing' | 'pending-local' | 'unsupported';
export type RenderPlaceholderKind = 'generic-file' | 'pdf-processing' | 'unsupported-preview';

export interface RenderDescriptor {
  fileId: string;
  versionId: string;
  intent: RenderIntent;
  state: RenderState;
  mimeType: string;
  name: string;
  size: number;
  source:
    | {
        mode: 'artifact';
        artifactId: string;
        artifactKind: string;
        url: string;
        headers?: Record<string, string>;
      }
    | {
        mode: 'original';
        url: string;
        headers?: Record<string, string>;
      }
    | {
        mode: 'placeholder';
        placeholderKind: RenderPlaceholderKind;
      };
  warnings?: string[];
}

interface RenderRequest {
  fileId: string;
  intent: RenderIntent;
  versionId?: string;
  preferLocal?: boolean;
}

export interface FileFnClientLike {
  resolveRenderable(input: RenderRequest): Promise<RenderDescriptor>;
}

export interface ViewerResolver {
  resolve(input: RenderRequest): Promise<RenderDescriptor>;
}

const startResolution = Symbol('startResolution');

interface ViewerResolution {
  descriptor: Promise<RenderDescriptor>;
  checkDelivery(descriptor: RenderDescriptor): void;
}

/** A resolver created by createViewerResolver, with its source delivery check intact. */
export interface ViewerSourceResolver extends ViewerResolver {
  [startResolution](input: RenderRequest): ViewerResolution;
}

type ScopedViewerRequest = Pick<RenderRequest, 'fileId' | 'versionId'> & {
  intent: 'preview' | 'download';
};

export interface ViewerDescriptorCache {
  resolve(input: ScopedViewerRequest): Promise<RenderDescriptor>;
  /** Polls the host-selected scope when the cache uses a scope reader. */
  getActiveScope(): object | null;
  /** Advances when an active scope or authenticated session is invalidated. */
  readonly generation: number;
  dispose(): void;
}

export interface ViewerResolverOptions {
  /**
   * Opts into a dedicated FileFn descriptor cache for this resolver. Pass the supplied
   * `validate` and `shouldCache` callbacks to `createDownloadDescriptorCache`. Use
   * `resolve: wrapLoader(load)` so the cache checks file, pinned version and intent before
   * storing the result. The answer of `load` must hold plain data fields: a getter in it, its
   * scope or its descriptor is refused. The host selects the authenticated scope and verifies the
   * response's scope in `load`. Call the resolver's `dispose()` when the viewer is torn down.
   * Requests without an active scope use the client directly.
   */
  createDescriptorCache?: (policy: {
    validate(descriptor: unknown): RenderDescriptor;
    shouldCache(descriptor: RenderDescriptor): boolean;
    wrapLoader<Request extends ScopedViewerRequest, Response extends { descriptor: RenderDescriptor }>(
      load: (request: Request) => Response | Promise<Response>,
    ): (request: Request) => Promise<Response>;
  }) => ViewerDescriptorCache;
}

export interface ViewerSource {
  fileId: string;
  versionId: string;
  intent: RenderIntent;
  state: RenderState;
  mimeType: string;
  name: string;
  size: number;
  url?: string;
  headers?: Record<string, string>;
  placeholderKind?: RenderPlaceholderKind;
  warnings?: string[];
  revoke?: () => void;
}

function createBlobRevoke(url: string): (() => void) | undefined {
  if (!url.startsWith('blob:')) {
    return undefined;
  }
  if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') {
    return undefined;
  }
  return () => {
    URL.revokeObjectURL(url);
  };
}

function isRemoteDescriptorUrl(url: string): boolean {
  if (url.trim() !== url || /[\u0000-\u0020\u007f]/.test(url)) return false;
  if (url.startsWith('/')) return !url.startsWith('//') && !url.startsWith('/\\');
  if (!/^https?:\/\//i.test(url)) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function validateRemoteDescriptor(value: unknown): RenderDescriptor {
  // The host's loader decodes the render response. Enforce the viewer's remote-only boundary
  // on the snapshot that the cache will copy for its callers.
  const descriptor = { ...(value as RenderDescriptor) };
  const source = { ...descriptor.source };
  if (descriptor.state === 'pending-local') {
    throw new TypeError('A scoped viewer descriptor cannot refer to a queued file');
  }
  if (source.mode !== 'placeholder') {
    if ((source.mode !== 'artifact' && source.mode !== 'original') ||
        typeof source.url !== 'string' || !isRemoteDescriptorUrl(source.url)) {
      throw new TypeError('A scoped viewer descriptor requires an HTTP(S) URL or root-relative path');
    }
  }
  return { ...descriptor, source };
}

/** Reads each own field once. A getter could give the check and the cache different answers. */
function readDataFields(value: object): Record<PropertyKey, PropertyDescriptor> {
  const fields: Record<PropertyKey, PropertyDescriptor> = Object.getOwnPropertyDescriptors(value);
  const getter = Reflect.ownKeys(fields).find((key) => !('value' in fields[key]));
  if (getter === undefined) return fields;
  throw new TypeError(`A scoped viewer loader must return plain data fields, but "${String(getter)}" is a getter`);
}

/** Copies nested data. Prototypes are kept, so that the cache still refuses class instances. */
function copyData<T>(value: T, seen = new Map<unknown, unknown>()): T {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return new Date(Date.prototype.getTime.call(value)) as T;
  if (seen.has(value)) return seen.get(value) as T;
  const fields = readDataFields(value);
  const copy = Array.isArray(value) ? [] : Object.create(Object.getPrototypeOf(value));
  seen.set(value, copy);
  for (const key of Reflect.ownKeys(fields)) fields[key].value = copyData(fields[key].value, seen);
  return Object.defineProperties(copy, fields);
}

function copyScope(scope: unknown): unknown {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return scope;
  const fields = readDataFields(scope);
  // The cache also reads inherited fields. Dropping one here would weaken its scope comparison.
  const inherited = ['authority', 'principalId', 'tenantId', 'sessionGeneration']
    .find((key) => !Object.hasOwn(fields, key) && key in scope);
  if (inherited === undefined) return Object.defineProperties(Object.create(null), fields);
  throw new TypeError(`A scoped viewer loader must return "${inherited}" as an own field of its scope`);
}

function checkDescriptorRequest(descriptor: RenderDescriptor, request: ScopedViewerRequest): void {
  if (descriptor.fileId !== request.fileId || descriptor.intent !== request.intent ||
      (request.versionId !== undefined && descriptor.versionId !== request.versionId)) {
    throw new TypeError('Scoped viewer descriptor does not match the requested file, version or intent');
  }
}

export function createViewerResolver(
  client: FileFnClientLike,
  options: ViewerResolverOptions = {},
): ViewerSourceResolver & { dispose(): void } {
  const cache = options.createDescriptorCache?.({
    validate: validateRemoteDescriptor,
    shouldCache: (descriptor) => descriptor.state === 'ready' && descriptor.source.mode !== 'placeholder',
    wrapLoader: (load) => async (request) => {
      const fields = readDataFields(await load(request));
      const keys = Reflect.ownKeys(fields);
      if (keys.some((key) => key !== 'descriptor' && key !== 'authenticatedScope' &&
          key !== 'expiresAt' && key !== 'ttlMs')) {
        throw new TypeError('A scoped viewer loader returned an unexpected own field');
      }
      if (!keys.includes('descriptor')) {
        throw new TypeError('A scoped viewer loader must return its own descriptor field');
      }
      const descriptor = { ...copyData(fields.descriptor.value) };
      checkDescriptorRequest(descriptor, request);
      fields.descriptor.value = descriptor;
      if (fields.authenticatedScope) fields.authenticatedScope.value = copyScope(fields.authenticatedScope.value);
      if (fields.expiresAt) fields.expiresAt.value = copyData(fields.expiresAt.value);
      return Object.defineProperties(Object.create(null), fields);
    },
  });
  let disposed = false;
  function assertActive(): void {
    if (disposed) {
      throw Object.assign(new Error('Scoped viewer resolver is disposed'), {
        code: 'FILEFN_DESCRIPTOR_CACHE_DISPOSED',
      });
    }
  }
  function begin(input: RenderRequest): ViewerResolution {
    // Reading a field can run host code that disposes the resolver, so read before the check.
    const { fileId, versionId, intent, preferLocal } = input;
    assertActive();
    const direct = { fileId, versionId, intent, preferLocal };
    const activeCache = cache;
    if (!activeCache) {
      return { descriptor: client.resolveRenderable(direct), checkDelivery: assertActive };
    }

    // The scope read can advance the generation, so sample it after polling.
    const hasScope = activeCache.getActiveScope() !== null;
    assertActive();
    const generation = activeCache.generation;
    // The client can fall back to a remote descriptor even when it prefers a local file.
    const cacheableIntent = intent === 'preview' || intent === 'download';
    const request = hasScope && cacheableIntent && !preferLocal ? { fileId, versionId, intent } : null;
    return {
      descriptor: request ? activeCache.resolve(request) : client.resolveRenderable(direct),
      checkDelivery(descriptor) {
        if (request) checkDescriptorRequest(descriptor, request);
        assertActive();
        const stillHasScope = activeCache.getActiveScope() !== null;
        assertActive();
        if (stillHasScope !== hasScope || activeCache.generation !== generation) {
          throw Object.assign(new Error('Scoped viewer descriptor invalidated by scope change'), {
            code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE',
          });
        }
      },
    };
  }
  return {
    async resolve(input) {
      const resolution = begin(input);
      const descriptor = await resolution.descriptor;
      resolution.checkDelivery(descriptor);
      return descriptor;
    },
    [startResolution]: begin,
    dispose() {
      if (disposed) return;
      disposed = true;
      cache?.dispose();
    },
  };
}

export async function resolveViewerSource(input: RenderRequest & (
  | { client: FileFnClientLike; resolver?: never }
  | { resolver: ViewerSourceResolver; client?: never }
)): Promise<ViewerSource> {
  const request = {
    fileId: input.fileId,
    intent: input.intent,
    versionId: input.versionId,
    preferLocal: input.preferLocal,
  };
  const { resolver } = input;
  if (!resolver) return toViewerSource(await input.client.resolveRenderable(request));
  if (typeof resolver[startResolution] !== 'function') {
    throw new TypeError('Source resolution requires a resolver created by createViewerResolver');
  }
  const resolution = resolver[startResolution](request);
  const descriptor = await resolution.descriptor;
  const source = toViewerSource(descriptor);
  resolution.checkDelivery(descriptor);
  return source;
}

function toViewerSource(descriptor: RenderDescriptor): ViewerSource {
  if (descriptor.source.mode === 'placeholder') {
    return {
      fileId: descriptor.fileId,
      versionId: descriptor.versionId,
      intent: descriptor.intent,
      state: descriptor.state,
      mimeType: descriptor.mimeType,
      name: descriptor.name,
      size: descriptor.size,
      placeholderKind: descriptor.source.placeholderKind,
      warnings: descriptor.warnings,
    };
  }

  return {
    fileId: descriptor.fileId,
    versionId: descriptor.versionId,
    intent: descriptor.intent,
    state: descriptor.state,
    mimeType: descriptor.mimeType,
    name: descriptor.name,
    size: descriptor.size,
    url: descriptor.source.url,
    headers: descriptor.source.headers,
    warnings: descriptor.warnings,
    revoke: createBlobRevoke(descriptor.source.url),
  };
}
