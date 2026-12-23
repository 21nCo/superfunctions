import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AuthFnDeliveryProvider, AuthFnDeliveryRequest, AuthFnOtpPurpose } from 'authfn';
import { build } from 'esbuild';
import { build as bundle } from 'tsup';
import ts from 'typescript';
import { describe, expect, expectTypeOf, it } from 'vitest';

import { createAuthFnOtpDelivery } from '../src/authfn';
import type { SendFnEmailClient } from '../src/delivery';
import type { SendEmailParams } from '../src/types';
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

/**
 * Type check one file with the package's compiler options, which read AuthFn from source.
 * Packages named in `installed` are read from the file's own `node_modules` instead.
 */
function typeErrors(file: string, overrides: ts.CompilerOptions, checked = [file], installed: string[] = []) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const config = ts.readConfigFile(`${root}tsconfig.json`, ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  const program = ts.createProgram([file], {
    ...options,
    noEmit: true,
    ...overrides,
    paths: Object.fromEntries(Object.entries(options.paths ?? {}).filter(([name]) => !installed.includes(name))),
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
    });
    expect(errors).toEqual([]);
  }, 60_000);

  it('publishes declarations that CommonJS consumers can type check', async () => {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const declarations = [tsupConfig].flat().find(
      (config) => typeof config === 'object' && config.dts && Object.keys(config.entry ?? {}).join() === 'authfn',
    );
    // Real path, because the compiler reports files by theirs.
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'sendfn-authfn-types-')));
    try {
      // Lay the package out as installed, so its own manifest picks each declaration.
      const installed = join(directory, 'node_modules/sendfn');
      mkdirSync(join(installed, 'src'), { recursive: true });
      copyFileSync(join(root, 'package.json'), join(installed, 'package.json'));
      copyFileSync(join(root, 'src/authfn.d.cts'), join(installed, 'src/authfn.d.cts'));
      await bundle({ ...declarations, config: false, outDir: join(installed, 'dist'), silent: true });
      // The oldest AuthFn in the peer range, as published.
      const oldestAuthFn = dirname(dirname(createRequire(import.meta.url).resolve('authfn-0.10')));
      symlinkSync(oldestAuthFn, join(directory, 'node_modules/authfn'), 'junction');
      const oldestAuthFnTypes = realpathSync(join(oldestAuthFn, 'dist/index.d.ts'));
      const consumer = join(directory, 'consumer.cts');
      writeFileSync(consumer, `
        import { createAuthFnOtpDelivery, type AuthFnOtpDeliveryOptions } from 'sendfn/authfn';
        declare const send: Parameters<typeof createAuthFnOtpDelivery>[0];
        const options: AuthFnOtpDeliveryOptions = { render: ({ code, purpose }) => {
          const known: 'verify-email' | 'sign-in' | 'sign-up' | 'reset-password' = purpose;
          // @ts-expect-error purpose keeps its AuthFn type
          const other: number = purpose;
          return { subject: known, text: code };
        } };
        createAuthFnOtpDelivery(send, options);
        createAuthFnOtpDelivery(send, { render: ({ code, purpose }) => ({ subject: purpose, text: code }) });
      `);

      const node16 = { moduleResolution: ts.ModuleResolutionKind.Node16, declaration: 'src/authfn.d.cts' };
      for (const { module, moduleResolution, declaration } of [
        { module: ts.ModuleKind.Node16, ...node16 },
        { module: ts.ModuleKind.Node18, ...node16 },
        // This resolver ignores "exports" and reads "typesVersions".
        { module: ts.ModuleKind.CommonJS, moduleResolution: ts.ModuleResolutionKind.Node10, declaration: 'dist/authfn.d.ts' },
      ]) {
        const checked = [consumer, join(installed, declaration)];
        const compilerOptions = { module, moduleResolution, skipLibCheck: false };
        // The workspace AuthFn is the newest supported version, the linked one the oldest.
        expect(typeErrors(consumer, compilerOptions, checked)).toEqual([]);
        expect(typeErrors(consumer, compilerOptions, [...checked, oldestAuthFnTypes], ['authfn'])).toEqual([]);
      }

      // The CommonJS declaration is written by hand, so compare its exports with the built one.
      const files = ['src/authfn.d.cts', 'dist/authfn.d.mts'].map((path) => join(installed, path));
      const program = ts.createProgram(files, { module: ts.ModuleKind.Node16 });
      const [required, imported] = files.map((path) => {
        const checker = program.getTypeChecker();
        const symbol = checker.getSymbolAtLocation(program.getSourceFile(path)!);
        return checker.getExportsOfModule(symbol!).map(({ name }) => name).sort();
      });
      expect(required).toContain('createAuthFnOtpDelivery');
      expect(required).toEqual(imported);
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
