import { fileURLToPath } from 'node:url';
import { createAuthFnClient, createAuthFnRegionalClient } from '@authfn/client';
import { get } from 'svelte/store';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import {
  createAuthFnPasswordChangeStore,
  type getAuthFnClientContext,
  type getAuthFnRegionalClientContext
} from '../index.js';

it('accepts the client types returned by both Svelte context getters', async () => {
  const fetch: typeof globalThis.fetch = async () => Response.json({
    ok: true,
    requestId: 'test-request',
    data: { passwordUpdated: true }
  });
  const client: ReturnType<typeof getAuthFnClientContext>['client'] = createAuthFnClient({ fetch });
  const regionalClient: ReturnType<typeof getAuthFnRegionalClientContext>['client'] = createAuthFnRegionalClient({
    defaultRegionId: 'test-region',
    resolveBaseUrl: () => 'https://auth.example.test/auth',
    clientOptions: { fetch }
  });

  for (const contextClient of [client, regionalClient]) {
    const onComplete = vi.fn();
    const store = createAuthFnPasswordChangeStore(contextClient, { onComplete });
    await store.submitChange({ currentPassword: 'test-old-password', newPassword: 'test-new-password' });
    expect(get(store)).toEqual({ step: 'complete', pending: false, error: null });
    expect(onComplete).toHaveBeenCalledExactlyOnceWith();
  }
});

it('typechecks the password store calls with both Svelte context client types', { timeout: 30_000 }, () => {
  const file = fileURLToPath(import.meta.url);
  const program = ts.createProgram([file], {
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    paths: { '@authfn/client': [fileURLToPath(new URL('../../../client/src/index.ts', import.meta.url))] }
  });
  const diagnostics = ts.getPreEmitDiagnostics(program, program.getSourceFile(file));
  expect(diagnostics.map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, '\n'))).toEqual([]);
});
