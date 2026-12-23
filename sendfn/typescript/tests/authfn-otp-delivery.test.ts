import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AuthFnDeliveryProvider, AuthFnDeliveryRequest, AuthFnOtpPurpose } from 'authfn';
import { build } from 'esbuild';
import { build as bundle } from 'tsup';
import ts from 'typescript';
import { describe, expect, expectTypeOf, it } from 'vitest';

import { createAuthFnOtpDelivery } from '../src/authfn';
import type { SendFnEmailClient } from '../src/delivery';
import type { SendEmailParams } from '../src/types';
import { importAsEsm } from '../scripts/authfn-require-types.mjs';
import tsupConfig from '../tsup.config';

type Transaction = Awaited<ReturnType<SendFnEmailClient['email']>>;

function emailClient(status: Transaction['status'] = 'sent') {
  const sent: SendEmailParams[] = [];
  const now = new Date('2026-01-01T00:00:00.000Z');
  const client: SendFnEmailClient = {
    async email(params) {
      sent.push(params);
      return {
        id: 'test-transaction', provider: 'test', providerMessageId: null, status,
        userId: params.userId, to: params.to, from: 'sender@example.test', subject: params.subject ?? '',
        templateId: null, templateData: null, metadata: {}, createdAt: now, updatedAt: now,
        sentAt: null, deliveredAt: null, bouncedAt: null, complainedAt: null,
      };
    },
  };
  return { client, sent };
}

function otpRequest(purpose: AuthFnOtpPurpose = 'sign-in'): AuthFnDeliveryRequest {
  return {
    channel: 'email',
    kind: 'authfn.otp',
    challengeId: 'test-challenge',
    userId: 'test-challenge',
    purpose,
    email: 'recipient@example.test',
    to: 'recipient@example.test',
    code: '000000',
    subject: 'AuthFn subject',
    text: 'AuthFn text',
    html: '<p>AuthFn html</p>',
  };
}

/** Type check one file with the package's compiler options, which read AuthFn from source. */
function typeErrors(file: string, overrides: ts.CompilerOptions, checked = [file]) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const config = ts.readConfigFile(`${root}tsconfig.json`, ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  const program = ts.createProgram([file], {
    ...options,
    noEmit: true,
    ...overrides,
    paths: { ...options.paths, ...overrides.paths },
  });
  return checked.flatMap((path) => {
    const source = program.getSourceFile(path);
    if (!source) throw new Error(`Not in the program: ${path}`);
    return [...program.getSemanticDiagnostics(source), ...program.getSyntacticDiagnostics(source)]
      .map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, '\n'));
  });
}

describe('createAuthFnOtpDelivery', () => {
  it.each<AuthFnOtpPurpose>(['verify-email', 'sign-in', 'sign-up', 'reset-password'])(
    'renders a %s message from the purpose and code',
    async (purpose) => {
      const { client, sent } = emailClient();
      const delivery = createAuthFnOtpDelivery(client, {
        render: (request) => {
          expectTypeOf(request).toEqualTypeOf<AuthFnDeliveryRequest>();
          expectTypeOf(request.purpose).toEqualTypeOf<AuthFnOtpPurpose>();
          expectTypeOf(request.code).toEqualTypeOf<string>();
          return { subject: `Code for ${request.purpose}`, text: `Use ${request.code}` };
        },
      });

      await expect(delivery.send(otpRequest(purpose))).resolves.toMatchObject({ sent: true });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        to: 'recipient@example.test',
        subject: `Code for ${purpose}`,
        text: 'Use 000000',
        html: '<p>AuthFn html</p>',
      });
    },
  );

  it('sends the subject, text and html from AuthFn without a renderer', async () => {
    const { client, sent } = emailClient();

    await createAuthFnOtpDelivery(client).send(otpRequest());

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      userId: 'test-challenge',
      to: 'recipient@example.test',
      subject: 'AuthFn subject',
      text: 'AuthFn text',
      html: '<p>AuthFn html</p>',
    });
  });

  it.each([
    { status: 'pending', acceptPending: undefined, sent: false },
    { status: 'pending', acceptPending: false, sent: false },
    { status: 'pending', acceptPending: true, sent: true },
    { status: 'failed', acceptPending: true, sent: false },
    { status: 'sent', acceptPending: undefined, sent: true },
  ] as const)('reports $status with acceptPending $acceptPending as sent: $sent', async ({ status, acceptPending, sent }) => {
    const delivery = createAuthFnOtpDelivery(emailClient(status).client, { acceptPending });

    await expect(delivery.send(otpRequest())).resolves.toEqual({
      sent,
      metadata: { provider: 'test', transactionId: 'test-transaction' },
    });
  });

  it('type checks against AuthFn without a type argument', () => {
    expectTypeOf(createAuthFnOtpDelivery).returns.toExtend<AuthFnDeliveryProvider>();
    // Vitest does not check types when it runs, so compile this file here.
    const errors = typeErrors(fileURLToPath(import.meta.url), {
      // Vitest runs this file as an ES module.
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      // The build step this file imports is plain JavaScript.
      allowJs: true,
    });
    expect(errors).toEqual([]);
  }, 60_000);

  it('publishes a require declaration that CommonJS consumers can type check', async () => {
    const declarations = [tsupConfig].flat().find(
      (config) => typeof config === 'object' && config.dts && Object.keys(config.entry ?? {}).join() === 'authfn',
    );
    const directory = mkdtempSync(join(tmpdir(), 'sendfn-authfn-types-'));
    try {
      await bundle({ ...declarations, config: false, format: ['cjs'], outDir: directory, silent: true });
      const declaration = join(directory, 'authfn.d.ts');
      writeFileSync(declaration, importAsEsm(readFileSync(declaration, 'utf8')));
      const consumer = join(directory, 'consumer.cts');
      writeFileSync(consumer, `
        import { createAuthFnOtpDelivery } from 'sendfn/authfn';
        declare const send: Parameters<typeof createAuthFnOtpDelivery>[0];
        createAuthFnOtpDelivery(send, { render: ({ code, purpose }) => {
          const known: 'verify-email' | 'sign-in' | 'sign-up' | 'reset-password' = purpose;
          // @ts-expect-error purpose keeps its AuthFn type
          const other: number = purpose;
          return { subject: known, text: code };
        } });
      `);

      for (const module of [ts.ModuleKind.Node16, ts.ModuleKind.Node18]) {
        expect(typeErrors(consumer, {
          module,
          moduleResolution: ts.ModuleResolutionKind.Node16,
          skipLibCheck: false,
          paths: { 'sendfn/authfn': [declaration] },
        }, [consumer, declaration])).toEqual([]);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);

  it.each(['authfn', 'index', 'edge'])('keeps AuthFn out of the %s bundle at runtime', async (entry) => {
    const { metafile } = await build({
      entryPoints: [fileURLToPath(new URL(`../src/${entry}.ts`, import.meta.url))],
      bundle: true, write: false, metafile: true, platform: 'node', packages: 'external', outdir: 'dist',
      logLevel: 'silent',
    });

    const imports = Object.values(metafile.outputs).flatMap((output) => output.imports.map(({ path }) => path));
    expect(imports.filter((path) => /^authfn(\/|$)/.test(path))).toEqual([]);
    expect(Object.keys(metafile.inputs).filter((path) => path.includes('authfn/core/'))).toEqual([]);
  });
});
