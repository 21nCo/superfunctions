import { describe, expect, it, vi } from 'vitest';
import {
  createViewerResolver,
  resolveViewerSource,
  type RenderDescriptor,
  type ViewerDescriptorCache,
  type ViewerResolverOptions,
} from '../index.js';

const request = { fileId: 'file_test', versionId: 'ver_first', intent: 'preview' } as const;

type CachePolicy = Parameters<NonNullable<ViewerResolverOptions['createDescriptorCache']>>[0];
type ScopedRequest = Parameters<ViewerDescriptorCache['resolve']>[0];
type LoaderResponse = { descriptor: RenderDescriptor };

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

async function load(input: ScopedRequest): Promise<LoaderResponse> {
  return { descriptor: render(input) };
}

function createTestCache(policy: CachePolicy, loader: typeof load) {
  const entries = new Map<string, RenderDescriptor>();
  const wrapped = policy.wrapLoader(loader);
  type Scope = { principalId: string; sessionGeneration: number };
  let scope: Scope | null = { principalId: 'principal_test', sessionGeneration: 1 };
  let polledScope: Scope | null = scope;
  let generation = 0;
  return {
    get size() { return entries.size; },
    get generation() { return generation; },
    setScope(next: Scope | null) { scope = next; },
    getActiveScope() {
      if (polledScope !== scope) {
        polledScope = scope;
        generation += 1;
        entries.clear();
      }
      return polledScope;
    },
    resolve: vi.fn(async (input: ScopedRequest) => {
      const key = JSON.stringify([input.fileId, input.versionId, input.intent]);
      const hit = entries.get(key);
      if (hit) return hit;
      const { descriptor } = await wrapped(input);
      const validated = policy.validate(descriptor);
      if (input.versionId !== undefined && policy.shouldCache(validated)) {
        entries.set(key, validated);
      }
      return validated;
    }),
    dispose: vi.fn(() => entries.clear()),
  };
}

function setup(resolve = vi.fn(load)) {
  const client = { resolveRenderable: vi.fn().mockResolvedValue(render(request)) };
  const createDescriptorCache = vi.fn((policy: CachePolicy) => createTestCache(policy, resolve));
  const resolver = createViewerResolver(client, { createDescriptorCache });
  const cache = createDescriptorCache.mock.results[0].value;
  const [policy] = createDescriptorCache.mock.calls[0];
  return { cache, client, policy, resolve, resolver };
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
    resolve.mockResolvedValueOnce({ descriptor: render(request) });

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

  it('uses the uncached client for fresh preview and download requests after sign-out', async () => {
    const { cache, client, resolver } = setup();
    await resolver.resolve(request);
    cache.setScope(null);
    const download = { ...request, intent: 'download' } as const;
    client.resolveRenderable.mockResolvedValueOnce(render(download));

    expect((await resolveViewerSource({ resolver, ...download })).url).toBe('/files/file_test/ver_first/download');
    expect(await resolver.resolve(request)).toEqual(render(request));
    expect(client.resolveRenderable).toHaveBeenCalledTimes(2);
    expect(cache.resolve).toHaveBeenCalledOnce();
    expect(cache.size).toBe(0);
    resolver.dispose();
  });

  it.each(['sign-in', 'sign-in and sign-out'])('rejects pending guest results after %s', async (transition) => {
    const { cache, client, resolver } = setup();
    cache.setScope(null);
    const descriptor = resolver.resolve(request);
    const source = resolveViewerSource({ resolver, ...request });

    cache.setScope({ principalId: 'principal_test', sessionGeneration: 2 });
    if (transition === 'sign-in and sign-out') {
      cache.getActiveScope();
      cache.setScope(null);
    }

    for (const result of [descriptor, source]) {
      await expect(result).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' });
    }
    expect(client.resolveRenderable).toHaveBeenCalledTimes(2);
    expect(cache.resolve).not.toHaveBeenCalled();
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

  it.each([
    { intent: 'preview', initialScope: null },
    { intent: 'download', initialScope: { principalId: 'principal_test', sessionGeneration: 1 } },
  ] as const)('fences a local-preferring $intent across an authentication change', async ({ intent, initialScope }) => {
    const { cache, client, resolver } = setup();
    const input = { ...request, intent, preferLocal: true };
    cache.setScope(initialScope);
    client.resolveRenderable.mockResolvedValue(render(input));
    const pending = [resolver.resolve(input), resolveViewerSource({ resolver, ...input })];

    cache.setScope({ principalId: 'principal_other', sessionGeneration: 2 });

    for (const result of pending) {
      await expect(result).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' });
    }
    expect(client.resolveRenderable.mock.calls).toEqual([[input], [input]]);
    expect(cache.resolve).not.toHaveBeenCalled();
    resolver.dispose();
  });

  it.each<Pick<RenderDescriptor, 'state' | 'source'>>([
    { state: 'pending-local', source: { mode: 'placeholder', placeholderKind: 'pdf-processing' } },
    { state: 'ready', source: { mode: 'original', url: ' BLOB:example-local ' } },
    { state: 'ready', source: { mode: 'original', url: 'data:image/png,example-local' } },
    ...[
      'example.png',
      '//example.test/file.png',
      '/\\example.test/file.png',
      'https:example.png',
      ' https://example.test/file.png ',
      '/files/exa\tmple.png',
    ].map((url) => ({ state: 'ready', source: { mode: 'original', url } }) as const),
  ])('refuses a scoped loader response with invalid fields (%j)', async (fields) => {
    const { cache, client, resolve, resolver } = setup();
    resolve.mockResolvedValueOnce({ descriptor: { ...render(request), ...fields } });

    await expect(resolver.resolve(request)).rejects.toBeInstanceOf(TypeError);
    expect(cache.size).toBe(0);
    expect(client.resolveRenderable).not.toHaveBeenCalled();
    resolver.dispose();
  });

  it('rechecks processing placeholders for a ready source', async () => {
    const { cache, resolve, resolver } = setup();
    const placeholder = { mode: 'placeholder', placeholderKind: 'pdf-processing' } as const;
    resolve.mockResolvedValueOnce({
      descriptor: { ...render(request), state: 'processing', source: placeholder },
    });

    expect((await resolveViewerSource({ resolver, ...request })).placeholderKind).toBe('pdf-processing');
    expect(cache.size).toBe(0);
    expect((await resolver.resolve(request)).state).toBe('ready');
    expect(resolve).toHaveBeenCalledTimes(2);
    resolver.dispose();
  });

  it.each(['/files/example.png', 'https://example.test/file.png', 'http://example.test/file.png'])(
    'validates and stores the same snapshot of the source URL %s', async (url) => {
      const { resolve, resolver } = setup();
      const readUrl = vi.fn(() => url);
      const source = { mode: 'original' as const, get url() { return readUrl(); } };
      resolve.mockResolvedValueOnce({ descriptor: { ...render(request), source } });

      expect((await resolveViewerSource({ resolver, ...request })).url).toBe(url);
      expect((await resolveViewerSource({ resolver, ...request })).url).toBe(url);
      expect(readUrl).toHaveBeenCalledOnce();
      resolver.dispose();
    },
  );

  it('propagates cache errors without falling back to the unscoped client', async () => {
    const { cache, client, resolver } = setup();
    const failure = new Error('Cache rejected the response binding');
    cache.resolve.mockRejectedValueOnce(failure);

    await expect(resolver.resolve(request)).rejects.toBe(failure);
    expect(client.resolveRenderable).not.toHaveBeenCalled();
    resolver.dispose();
  });

  it.each<Partial<ScopedRequest>>([
    { fileId: 'file_other' }, { versionId: 'ver_second' }, { intent: 'download' },
  ])('rejects and does not store a mismatched response (%j)', async (fields) => {
    const { cache, resolve, resolver } = setup();
    resolve.mockResolvedValueOnce({ descriptor: render({ ...request, ...fields }) });

    await expect(resolver.resolve(request)).rejects.toThrow('does not match the requested file, version or intent');
    expect(cache.size).toBe(0);
    expect(await resolver.resolve(request)).toEqual(render(request));
    expect(resolve).toHaveBeenCalledTimes(2);
    resolver.dispose();
  });

  it('stores the checked snapshot when the wrapper and descriptor getters change', async () => {
    const { cache, resolve, resolver } = setup();
    const valid = render(request);
    const wrong = render({ ...request, fileId: 'file_other' });
    const readFile = vi.fn(() => wrong.fileId).mockReturnValueOnce(valid.fileId);
    const descriptor = { ...valid, get fileId() { return readFile(); } };
    const readDescriptor = vi.fn(() => wrong).mockReturnValueOnce(descriptor);
    resolve.mockResolvedValueOnce({ get descriptor() { return readDescriptor(); } });

    expect(await resolver.resolve(request)).toEqual(valid);
    expect(await resolver.resolve(request)).toEqual(valid);
    expect(cache.size).toBe(1);
    expect(readDescriptor).toHaveBeenCalledOnce();
    expect(readFile).toHaveBeenCalledOnce();
    expect(resolve).toHaveBeenCalledOnce();
    resolver.dispose();
  });

  it('leaves the cache empty when a changing getter first returns a mismatch', async () => {
    const { cache, resolve, resolver } = setup();
    const valid = render(request);
    const readDescriptor = vi.fn(() => valid)
      .mockReturnValueOnce(render({ ...request, versionId: 'ver_second' }));
    resolve.mockResolvedValueOnce({ get descriptor() { return readDescriptor(); } });

    await expect(resolver.resolve(request)).rejects.toThrow('does not match the requested file, version or intent');
    expect(cache.size).toBe(0);
    expect(readDescriptor).toHaveBeenCalledOnce();
    expect(await resolver.resolve(request)).toEqual(valid);
    expect(resolve).toHaveBeenCalledTimes(2);
    resolver.dispose();
  });

  it('passes through ordinary reads of the loader metadata and preserves its own keys', async () => {
    const { policy, resolver } = setup();
    const readBinding = vi.fn(() => ({ principalId: 'principal_test' }));
    const expiresAt = new Date('2030-01-01T00:00:00Z');
    const response = {
      descriptor: render(request),
      get authenticatedScope() { return readBinding.call(this); },
      expiresAt,
      ttlMs: 1000,
    };
    Object.defineProperty(response, 'authenticatedScope', { enumerable: false });
    const readMetadata = vi.fn(Reflect.get);
    const original = new Proxy(response, {
      get: readMetadata,
    });
    const wrapped = policy.wrapLoader(() => original);

    const result = await wrapped(request);
    expect(Reflect.ownKeys(result)).toEqual(Reflect.ownKeys(original));
    expect(Object.keys(result)).toEqual(Object.keys(original));
    expect(result.descriptor).toEqual(render(request));
    expect(result.authenticatedScope).toEqual({ principalId: 'principal_test' });
    expect(result.expiresAt).toBe(expiresAt);
    expect(result.ttlMs).toBe(1000);
    expect(readBinding).toHaveBeenCalledOnce();
    expect(readBinding.mock.contexts[0]).toBe(original);
    for (const key of ['authenticatedScope', 'expiresAt', 'ttlMs']) {
      expect(readMetadata).toHaveBeenCalledWith(response, key, original);
    }
    resolver.dispose();
  });

  it.each(['then', Symbol('unexpected wrapper field')])(
    'rejects an unexpected own loader field (%s) before cache admission', async (key) => {
      const { cache, resolve, resolver } = setup();
      const response = Object.defineProperty({ descriptor: render(request) }, key, { value: undefined });
      resolve.mockResolvedValueOnce(response);

      await expect(resolver.resolve(request)).rejects.toThrow('unexpected own field');
      expect(cache.size).toBe(0);
      expect(await resolver.resolve(request)).toEqual(render(request));
      expect(resolve).toHaveBeenCalledTimes(2);
      resolver.dispose();
    },
  );

  it.each([
    { name: 'guest preview', input: request },
    { name: 'local-preferring preview', input: { ...request, preferLocal: true } },
    { name: 'thumbnail', input: { ...request, intent: 'thumbnail' } as const },
    { name: 'full render', input: { ...request, intent: 'full' } as const },
    { name: 'resolver without a cache', input: request },
  ])('rejects direct dispatch and delivery after disposal for $name', async ({ name, input }) => {
    const fixture = setup();
    const { cache, client } = fixture;
    const resolver = name === 'resolver without a cache' ? createViewerResolver(client) : fixture.resolver;
    if (name === 'guest preview') cache.setScope(null);

    const descriptor = resolver.resolve(input);
    const source = resolveViewerSource({ resolver, ...input });
    resolver.dispose();

    const disposed = { code: 'FILEFN_DESCRIPTOR_CACHE_DISPOSED' };
    await expect(descriptor).rejects.toMatchObject(disposed);
    await expect(source).rejects.toMatchObject(disposed);
    await expect(resolver.resolve(input)).rejects.toMatchObject(disposed);
    await expect(resolveViewerSource({ resolver, ...input })).rejects.toMatchObject(disposed);
    expect(client.resolveRenderable).toHaveBeenCalledTimes(2);
    expect(cache.resolve).not.toHaveBeenCalled();
  });

  it('rejects an already fulfilled cache hit if disposal happens before delivery', async () => {
    const { cache, client, resolve, resolver } = setup();
    await resolver.resolve(request);
    expect(cache.size).toBe(1);
    const pending = resolveViewerSource({ resolver, ...request });

    resolver.dispose();
    await expect(pending).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_DISPOSED' });
    expect(cache.dispose).toHaveBeenCalledOnce();
    expect(cache.size).toBe(0);
    expect(resolve).toHaveBeenCalledOnce();
    await expect(resolver.resolve(request)).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_DISPOSED' });
    expect(cache.resolve).toHaveBeenCalledTimes(2);
    expect(client.resolveRenderable).not.toHaveBeenCalled();
  });

  it('refuses a pending cache result delivered after disposal', async () => {
    const { cache, resolver } = setup();
    let finish!: (descriptor: RenderDescriptor) => void;
    cache.resolve.mockReturnValueOnce(new Promise((done) => { finish = done; }));
    const pending = resolver.resolve(request);

    resolver.dispose();
    finish(render(request));
    await expect(pending).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_DISPOSED' });
  });

  it.each([
    { name: 'sign-out', scope: null },
    { name: 'account switch', scope: { principalId: 'principal_other', sessionGeneration: 1 } },
    { name: 'reauthentication', scope: { principalId: 'principal_test', sessionGeneration: 2 } },
  ])('refuses to deliver a fulfilled cache hit after $name', async ({ scope }) => {
    const { cache, client, resolve, resolver } = setup();
    await resolver.resolve(request);
    const pending = resolver.resolve(request);

    cache.setScope(scope);
    await expect(pending).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' });
    expect(resolve).toHaveBeenCalledOnce();
    expect(client.resolveRenderable).not.toHaveBeenCalled();
    resolver.dispose();
  });

  it.each([
    { code: 'FILEFN_DESCRIPTOR_CACHE_DISPOSED', change: ({ resolver }: ReturnType<typeof setup>) => resolver.dispose() },
    { code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE', change: ({ cache }: ReturnType<typeof setup>) => cache.setScope(null) },
  ])('checks for $code between descriptor and source delivery', async ({ code, change }) => {
    const fixture = setup();
    const { cache, resolver } = fixture;
    await resolver.resolve(request);

    // The hit fulfills immediately; the queued change runs before the source resumes.
    queueMicrotask(() => change(fixture));
    const pending = resolveViewerSource({ resolver, ...request });
    await expect(pending).rejects.toMatchObject({ code });
    expect(cache.resolve).toHaveBeenCalledTimes(2);
    resolver.dispose();
  });

  it('rejects a resolve-only wrapper at the source boundary', async () => {
    const { cache, resolver } = setup();
    await resolver.resolve(request);
    const wrapper = { resolve: vi.fn(resolver.resolve) };

    // @ts-expect-error A resolve-only wrapper does not preserve the source delivery check.
    const pending = resolveViewerSource({ resolver: wrapper, ...request });
    await expect(pending).rejects.toThrow('requires a resolver created by createViewerResolver');
    expect(wrapper.resolve).not.toHaveBeenCalled();
    expect(cache.resolve).toHaveBeenCalledOnce();
    resolver.dispose();
  });
});
