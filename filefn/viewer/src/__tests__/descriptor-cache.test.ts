import { describe, expect, it, vi } from 'vitest';
import {
  createViewerResolver,
  resolveViewerSource,
  type RenderDescriptor,
  type ViewerDescriptorCache,
  type ViewerResolverOptions,
} from '../index.js';

const scope = {
  authority: 'https://files.example.test',
  principalId: 'test-principal',
  tenantId: 'test-tenant',
  sessionGeneration: 1,
};
const request = { fileId: 'file_test', versionId: 'ver_first', intent: 'preview' } as const;

type CachePolicy = Parameters<NonNullable<ViewerResolverOptions['createDescriptorCache']>>[0];
type ScopedRequest = Parameters<ViewerDescriptorCache['resolve']>[0] & { signal: AbortSignal };
type BoundResponse = { descriptor: RenderDescriptor; authenticatedScope?: typeof scope; ttlMs: number };

// Exercise the real client cache without making the viewer package depend on the client.
const { createDownloadDescriptorCache } = await vi.importActual<{
  createDownloadDescriptorCache(options: CachePolicy & {
    scope: typeof scope;
    resolve(input: ScopedRequest): Promise<BoundResponse>;
  }): ViewerDescriptorCache & { readonly size: number };
}>('../../../client/src/downloads/descriptor-cache.ts');

function render(input: Parameters<ViewerDescriptorCache['resolve']>[0]): RenderDescriptor {
  const { fileId, versionId = 'ver_current', intent } = input;
  return {
    fileId,
    versionId,
    intent,
    state: 'ready',
    mimeType: 'image/png',
    name: 'example.png',
    size: 120,
    source: { mode: 'original', url: `/files/${fileId}/${versionId}/${intent}` },
  };
}

async function load(input: ScopedRequest): Promise<BoundResponse> {
  return { descriptor: render(input), authenticatedScope: scope, ttlMs: 60_000 };
}

function setup(resolve = vi.fn(load)) {
  const client = { resolveRenderable: vi.fn().mockResolvedValue(render(request)) };
  const createDescriptorCache = vi.fn((policy: CachePolicy) => createDownloadDescriptorCache({
    ...policy,
    scope,
    resolve,
  }));
  const resolver = createViewerResolver(client, { createDescriptorCache });
  const cache = createDescriptorCache.mock.results[0].value;
  return { cache, client, resolve, resolver };
}

describe('scoped viewer descriptor resolution', () => {
  it('reuses a pinned preview and loads download intent and another version separately', async () => {
    const { client, resolve, resolver } = setup();

    const first = await resolveViewerSource({ resolver, ...request });
    expect(first.url).toBe('/files/file_test/ver_first/preview');
    expect(await resolveViewerSource({ resolver, ...request })).toEqual(first);
    expect((await resolveViewerSource({ resolver, ...request, intent: 'download' })).url)
      .toBe('/files/file_test/ver_first/download');
    expect((await resolveViewerSource({ resolver, ...request, versionId: 'ver_second' })).url)
      .toBe('/files/file_test/ver_second/preview');
    expect(resolve).toHaveBeenCalledTimes(3);
    expect(client.resolveRenderable).not.toHaveBeenCalled();
    resolver.dispose();
  });

  it('loads the current version each time', async () => {
    const { cache, resolve, resolver } = setup();
    const current = { fileId: request.fileId, intent: request.intent };
    resolve.mockResolvedValueOnce({ descriptor: render(request), authenticatedScope: scope, ttlMs: 60_000 });

    expect((await resolver.resolve(current)).versionId).toBe('ver_first');
    expect((await resolver.resolve(current)).versionId).toBe('ver_current');
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(cache.size).toBe(0);
    resolver.dispose();
  });

  it('forwards unscoped requests to the existing client without reuse', async () => {
    const descriptor = render(request);
    const client = { resolveRenderable: vi.fn().mockResolvedValue(descriptor) };
    const resolver = createViewerResolver(client);

    expect(await resolver.resolve(request)).toBe(descriptor);
    expect(await resolver.resolve(request)).toBe(descriptor);
    expect(client.resolveRenderable.mock.calls).toEqual([[request], [request]]);
    resolver.dispose();
  });

  it('keeps local-preferring requests and other render intents on the existing client path', async () => {
    const { cache, client, resolve, resolver } = setup();
    const local: RenderDescriptor = {
      ...render(request), state: 'pending-local', source: { mode: 'original', url: 'blob:example-local' },
    };
    client.resolveRenderable.mockResolvedValue(local);
    await resolver.resolve(request);

    expect((await resolveViewerSource({ resolver, ...request, preferLocal: true })).url).toBe('blob:example-local');
    expect(await resolver.resolve({ ...request, intent: 'thumbnail' })).toBe(local);
    expect(await resolver.resolve({ ...request, intent: 'full' })).toBe(local);
    expect(client.resolveRenderable).toHaveBeenCalledTimes(3);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(1);
    resolver.dispose();
  });

  it.each<Pick<RenderDescriptor, 'state' | 'source'>>([
    { state: 'pending-local', source: { mode: 'placeholder', placeholderKind: 'pdf-processing' } },
    { state: 'ready', source: { mode: 'original', url: ' BLOB:example-local ' } },
    { state: 'ready', source: { mode: 'original', url: 'data:image/png,example-local' } },
  ])('refuses a scoped loader response with state $state and source $source.mode', async (fields) => {
    const { cache, client, resolve, resolver } = setup();
    resolve.mockResolvedValueOnce({ descriptor: { ...render(request), ...fields }, authenticatedScope: scope, ttlMs: 60_000 });

    await expect(resolver.resolve(request)).rejects.toBeInstanceOf(TypeError);
    expect(cache.size).toBe(0);
    expect(client.resolveRenderable).not.toHaveBeenCalled();
    resolver.dispose();
  });

  it('rechecks processing placeholders for a ready source', async () => {
    const { cache, resolve, resolver } = setup();
    const placeholder = { mode: 'placeholder', placeholderKind: 'pdf-processing' } as const;
    resolve.mockResolvedValueOnce({
      descriptor: { ...render(request), state: 'processing', source: placeholder }, authenticatedScope: scope, ttlMs: 60_000,
    });

    expect((await resolveViewerSource({ resolver, ...request })).placeholderKind).toBe('pdf-processing');
    expect(cache.size).toBe(0);
    expect((await resolver.resolve(request)).state).toBe('ready');
    expect(resolve).toHaveBeenCalledTimes(2);
    resolver.dispose();
  });

  it('refuses an unbound response without falling back to the unscoped client', async () => {
    const { cache, client, resolve, resolver } = setup();
    resolve.mockResolvedValueOnce({ descriptor: render(request), ttlMs: 60_000 });

    await expect(resolver.resolve(request)).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_BINDING_REQUIRED' });
    expect(cache.size).toBe(0);
    expect(client.resolveRenderable).not.toHaveBeenCalled();
    resolver.dispose();
  });

  it('refuses a response for another file version even when its scope matches', async () => {
    const { resolve, resolver } = setup();
    resolve.mockResolvedValueOnce({
      descriptor: render({ ...request, versionId: 'ver_second' }), authenticatedScope: scope, ttlMs: 60_000,
    });

    await expect(resolver.resolve(request)).rejects.toThrow('does not match the requested file, version or intent');
    resolver.dispose();
  });

  it('disposes cached entries, fences a pending load, and refuses subsequent scoped calls', async () => {
    const { cache, client, resolve, resolver } = setup();
    const loaded = await resolver.resolve(request);
    expect(cache.size).toBe(1);
    let finish!: (answer: BoundResponse) => void;
    const result = new Promise<BoundResponse>((done) => { finish = done; });
    let started!: (input: ScopedRequest) => void;
    const start = new Promise<ScopedRequest>((done) => { started = done; });
    resolve.mockImplementationOnce((input) => {
      started(input);
      return result;
    });
    const pending = resolver.resolve({ ...request, versionId: 'ver_second' });
    const input = await start;

    resolver.dispose();
    expect(input.signal.aborted).toBe(true);
    await expect(pending).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_DISPOSED' });
    finish(await load(input));
    expect(cache.size).toBe(0);
    await expect(resolver.resolve(request)).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_DISPOSED' });
    expect(client.resolveRenderable).not.toHaveBeenCalled();

    const next = setup();
    expect(await next.resolver.resolve(request)).toEqual(loaded);
    expect(next.resolve).toHaveBeenCalledOnce();
    next.resolver.dispose();
  });
});
