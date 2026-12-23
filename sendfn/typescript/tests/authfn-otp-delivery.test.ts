import { fileURLToPath } from 'node:url';
import type { AuthFnDeliveryProvider, AuthFnDeliveryRequest, AuthFnOtpPurpose } from 'authfn';
import { build } from 'esbuild';
import ts from 'typescript';
import { describe, expect, expectTypeOf, it } from 'vitest';

import { createAuthFnOtpDelivery } from '../src/authfn';
import type { SendFnEmailClient } from '../src/delivery';
import type { SendEmailParams } from '../src/types';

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
    const file = fileURLToPath(import.meta.url);
    const root = fileURLToPath(new URL('../', import.meta.url));
    const config = ts.readConfigFile(`${root}tsconfig.json`, ts.sys.readFile);
    const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
    const program = ts.createProgram([file], {
      ...options,
      noEmit: true,
      // Vitest runs this file as an ES module.
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      // Read AuthFn from source, so this also runs before AuthFn is built.
      paths: { ...options.paths, authfn: ['../../authfn/core/src/index.ts'] },
    });
    const source = program.getSourceFile(file);

    const errors = [...program.getSemanticDiagnostics(source), ...program.getSyntacticDiagnostics(source)]
      .map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, '\n'));
    expect(errors).toEqual([]);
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
