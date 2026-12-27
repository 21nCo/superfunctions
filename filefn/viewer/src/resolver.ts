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

type ScopedViewerRequest = Pick<RenderRequest, 'fileId' | 'versionId'> & {
  intent: 'preview' | 'download';
};

export interface ViewerDescriptorCache {
  resolve(input: ScopedViewerRequest): Promise<RenderDescriptor>;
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
  // before the cache can deliver a local URL to multiple callers waiting on the same load.
  const descriptor = value as RenderDescriptor;
  const { state, source } = descriptor;
  if (state === 'pending-local') {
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
  return descriptor;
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
  return {
    async resolve(input) {
      if (!cache) return client.resolveRenderable(input);
      const { fileId, versionId, intent, preferLocal } = input;
      if (preferLocal || (intent !== 'preview' && intent !== 'download')) {
        return client.resolveRenderable(input);
      }

      assertActive();
      const request = { fileId, versionId, intent };
      const descriptor = await cache.resolve(request);
      assertActive();
      checkDescriptorRequest(descriptor, request);
      return descriptor;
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
  const descriptor = await (input.resolver
    ? input.resolver.resolve(request)
    : input.client.resolveRenderable(request));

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
