import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { expect, it } from 'vitest';

const docs = new URL('../../docs/content/docs/', import.meta.url);

it('lists the AuthFn OTP delivery guide in the docs navigation', () => {
  const navigation = JSON.parse(readFileSync(new URL('meta.json', docs), 'utf8'));
  expect(navigation.pages).toContain('authfn-otp-delivery');
});

it('documents the SendFn bridge and has valid TypeScript examples', () => {
  const page = readFileSync(new URL('authfn-otp-delivery.md', docs), 'utf8');
  for (const name of ['createSendFnDeliveryProvider', 'cloudflareEmailAdapter', 'resendAdapter', 'emailProviders']) {
    expect(page).toContain(name);
  }

  const blocks = [...page.matchAll(/^```ts\r?\n([\s\S]*?)^```\s*$/gm)];
  expect(blocks.length).toBeGreaterThan(0);
  for (const [index, [, code]] of blocks.entries()) {
    const { diagnostics } = ts.transpileModule(code!, {
      reportDiagnostics: true,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext },
    });
    const errors = diagnostics?.map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, '\n'));
    expect(errors, `TypeScript block ${index + 1}`).toEqual([]);
  }
});
