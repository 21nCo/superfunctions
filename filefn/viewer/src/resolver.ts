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

const captureScopedDelivery = Symbol('captureScopedDelivery');

export interface ViewerResolver {
  resolve(input: RenderRequest): Promise<RenderDescriptor>;
  [captureScopedDelivery]?(input: RenderRequest): (() => void) | undefined;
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
   * Omit the factory in viewers without an authenticated scope.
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
        typeof source.url !== 'string' || !source.url.trim()) {
      throw new TypeError('A scoped viewer descriptor requires a source URL');
    }
    const url = new URL(source.url, 'https://filefn.invalid');
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new TypeError('A scoped viewer descriptor requires an HTTP(S) source');
    }
  }
  return { ...descriptor, source };
}

function usesDescriptorCache(input: RenderRequest): input is RenderRequest & ScopedViewerRequest {
  return !input.preferLocal && (input.intent === 'preview' || input.intent === 'download');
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
): ViewerResolver & { dispose(): void } {
  const cache = options.createDescriptorCache?.({
    validate: validateRemoteDescriptor,
    shouldCache: (descriptor) => descriptor.state === 'ready' && descriptor.source.mode !== 'placeholder',
    wrapLoader: (load) => async (request) => {
      const response = await load(request);
      checkDescriptorRequest(response.descriptor, request);
      return response;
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
  function captureDeliveryCheck(activeCache: ViewerDescriptorCache): () => void {
    assertActive();
    // The scope read can advance the generation, so sample it after polling.
    const scope = activeCache.getActiveScope();
    const generation = activeCache.generation;
    return () => {
      assertActive();
      const activeScope = activeCache.getActiveScope();
      assertActive();
      if (!scope || !activeScope || activeCache.generation !== generation) {
        throw Object.assign(new Error('Scoped viewer descriptor invalidated by scope change'), {
          code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE',
        });
      }
    };
  }
  return {
    async resolve(input) {
      if (!cache || !usesDescriptorCache(input)) {
        return client.resolveRenderable(input);
      }

      const { fileId, versionId, intent } = input;
      const request = { fileId, versionId, intent };
      const checkDelivery = captureDeliveryCheck(cache);
      const descriptor = await cache.resolve(request);
      checkDescriptorRequest(descriptor, request);
      checkDelivery();
      return descriptor;
    },
    [captureScopedDelivery](input) {
      if (cache && usesDescriptorCache(input)) return captureDeliveryCheck(cache);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      cache?.dispose();
    },
  };
}

export async function resolveViewerSource(input: RenderRequest & (
  | { client: FileFnClientLike; resolver?: never }
  | { resolver: ViewerResolver; client?: never }
)): Promise<ViewerSource> {
  const request = {
    fileId: input.fileId,
    intent: input.intent,
    versionId: input.versionId,
    preferLocal: input.preferLocal,
  };
  const checkDelivery = input.resolver?.[captureScopedDelivery]?.(request);
  const descriptor = await (input.resolver
    ? input.resolver.resolve(request)
    : input.client.resolveRenderable(request));
  const source = toViewerSource(descriptor);
  // Source conversion awaits the resolver, so its own delivery also needs a scope check.
  checkDelivery?.();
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
