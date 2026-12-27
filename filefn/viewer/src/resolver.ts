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
   * storing the result. The host selects the authenticated scope and verifies the response's
   * scope in `load`. Call the resolver's `dispose()` when the viewer is torn down.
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

function isScopedViewerRequest(input: RenderRequest): input is RenderRequest & ScopedViewerRequest {
  return input.intent === 'preview' || input.intent === 'download';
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
      const response = await load(request);
      // Match the key set the cache checks, including keys reported by a proxy.
      const fields: PropertyDescriptorMap = Object.fromEntries(Reflect.ownKeys(response).map((key) => [
        key, Object.getOwnPropertyDescriptor(response, key) ?? { value: undefined },
      ]));
      if (!Object.hasOwn(fields, 'descriptor')) {
        throw new TypeError('A scoped viewer loader must return its own descriptor field');
      }
      const descriptor = { ...response.descriptor };
      checkDescriptorRequest(descriptor, request);
      // Keep all own keys for the cache's shape check and read metadata through the original response.
      for (const key of ['authenticatedScope', 'expiresAt', 'ttlMs'] as const) {
        if (!Object.hasOwn(fields, key)) continue;
        const { enumerable, configurable } = fields[key];
        fields[key] = { enumerable, configurable, get: () => Reflect.get(response, key) };
      }
      return Object.defineProperties({}, {
        ...fields,
        descriptor: { value: descriptor, enumerable: fields.descriptor.enumerable },
      }) as typeof response;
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
    assertActive();
    const activeCache = cache;
    if (!activeCache || !isScopedViewerRequest(input)) {
      return { descriptor: client.resolveRenderable(input), checkDelivery: assertActive };
    }

    // The scope read can advance the generation, so sample it after polling.
    const hasScope = activeCache.getActiveScope() !== null;
    assertActive();
    const generation = activeCache.generation;
    const { fileId, versionId, intent } = input;
    // The client can fall back to a remote descriptor even when it prefers a local file.
    const request = hasScope && !input.preferLocal ? { fileId, versionId, intent } : null;
    return {
      descriptor: request ? activeCache.resolve(request) : client.resolveRenderable(input),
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
