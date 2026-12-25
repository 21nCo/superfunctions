import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  cloudflareEmailAdapter,
  connectedMailboxAdapter,
  createSendFn,
  createSendFnDeliveryProvider,
  resendAdapter,
  type EmailFailureClass,
  type EmailProvider,
  type SendFnEdgeConfig,
} from '../src/edge';
import { isBareEmail } from '../src/email/address';
import { CLOUDFLARE_EMAIL_ERROR_CODES } from '../src/email/cloudflare-email-adapter';
import { createEmailFailoverRunner, resolveEmailProviderList } from '../src/email/failover';
import type { SendEmailResponse } from '../src/email/provider';
import { EmailProviderError } from '../src/errors';

const unreadable = () => { throw new Error('unreadable'); };
const message = { userId: 'test-user', to: 'ada@example.com', subject: 'Your code', text: '123456' };
const request = { from: 'hello@example.com', to: ['ada@example.com'], subject: 'Your code', text: '123456' };

function sent(name: string): SendEmailResponse {
  return { success: true, providerMessageId: `${name}-message`, timestamp: new Date() };
}

function failed(failureClass?: unknown, code = 'TEST_FAILURE', retryable = false): SendEmailResponse {
  return {
    success: false,
    timestamp: new Date(),
    error: { code, message: `message for ${code}`, retryable, failureClass: failureClass as EmailFailureClass },
  };
}

function fakeProvider(name: string, send: () => unknown = () => sent(name), supportsIdempotency = true) {
  return {
    name,
    capabilities: {
      supportsIdempotency, supportsTemplates: false, supportsAttachments: true, supportsBulkSend: false,
      supportsScheduling: false, maxRecipientsPerEmail: 50, maxAttachmentSize: 1024,
    },
    initialize: vi.fn(async () => {}),
    sendEmail: vi.fn(async (_request: unknown) => send() as SendEmailResponse),
    sendBulkEmail: vi.fn(async () => []),
    validateEmail: vi.fn(isBareEmail),
    isHealthy: vi.fn(async () => true),
    close: vi.fn(async () => {}),
  } satisfies EmailProvider;
}

async function rejection(promise: Promise<unknown>): Promise<EmailProviderError> {
  const error = await promise.then(() => undefined, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(EmailProviderError);
  return error as EmailProviderError;
}

function client(emailProviders: EmailProvider[], config: Partial<SendFnEdgeConfig> = {}) {
  return createSendFn({ emailProviders, email: { from: 'Acme <hello@example.com>' }, ...config });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ordered email provider list configuration', () => {
  it('refuses both settings and an empty list at construction', () => {
    const provider = fakeProvider('first');
    expect(() => createSendFn({ emailProvider: provider, emailProviders: [provider] })).toThrow(/not both/);
    expect(() => createSendFn({ emailProviders: [] })).toThrow(/at least one/);
  });

  it('is not affected by later changes to the list', async () => {
    const list = [fakeProvider('first')];
    const sendfn = client(list);
    list.length = 0;
    await expect(sendfn.email(message)).resolves.toMatchObject({ provider: 'first' });
  });
});

describe('ordered email provider list sending', () => {
  it('sends through the first provider and leaves the others untouched', async () => {
    const [first, second] = [fakeProvider('first'), fakeProvider('second')];
    const result = await client([first, second]).email(message);
    expect(result).toMatchObject({
      provider: 'first', providerMessageId: 'first-message', status: 'sent',
      attempts: [{ provider: 'first', outcome: 'sent' }],
    });
    expect(second.initialize).not.toHaveBeenCalled();
    expect(second.sendEmail).not.toHaveBeenCalled();
  });

  it('fails over with the same message and records the attempts', async () => {
    const [first, second] = [fakeProvider('first', () => failed('failover')), fakeProvider('second')];
    const result = await client([first, second]).email(message);
    expect(result).toMatchObject({ provider: 'second', providerMessageId: 'second-message' });
    expect(result.attempts).toEqual([
      { provider: 'first', outcome: 'failover', errorCode: 'TEST_FAILURE' },
      { provider: 'second', outcome: 'sent' },
    ]);
    expect(second.sendEmail.mock.calls).toEqual(first.sendEmail.mock.calls);
    expect(second.sendEmail.mock.calls[0]![0]).not.toBe(first.sendEmail.mock.calls[0]![0]);
    expect(second.sendEmail.mock.calls[0]![0]).toMatchObject({ to: ['ada@example.com'] });
  });

  it('gives the next provider the original message when a provider or the caller changes it', async () => {
    const bytes = Buffer.from('original bytes');
    const original = {
      ...message, to: ['ada@example.com', 'bob@example.com'], cc: ['cy@example.com'], bcc: ['di@example.com'],
      headers: { 'X-Test': 'original' }, tags: ['original'], metadata: { id: 'original' },
      attachments: [{ filename: 'original.txt', content: 'original' }, { filename: 'original.bin', content: bytes }],
    };
    const seen: unknown[] = [];
    const [first, second] = [fakeProvider('first'), fakeProvider('second')];
    first.sendEmail.mockImplementation(async (received: any) => {
      seen.push(structuredClone(received));
      original.to.pop();
      original.metadata.id = 'changed';
      bytes.fill(0);
      received.attachments[1].content.fill(1);
      received.subject = 'changed';
      for (const list of [received.to, received.cc, received.bcc]) list.pop();
      for (const record of [received.headers, received.tags, received.metadata]) record.changed = 'changed';
      received.attachments[0].filename = 'changed.txt';
      received.attachments.push({ filename: 'extra.txt', content: 'extra' });
      return failed('failover');
    });
    second.sendEmail.mockImplementation(async (received) => {
      seen.push(structuredClone(received));
      return sent('second');
    });
    const result = await client([first, second]).email(original);
    const delivered = {
      subject: 'Your code', to: ['ada@example.com', 'bob@example.com'], metadata: { id: 'original' },
    };
    expect(seen[0]).toMatchObject({
      ...delivered, attachments: [{ content: 'original' }, { content: new TextEncoder().encode('original bytes') }],
    });
    expect(seen[1]).toEqual(seen[0]);
    expect(result).toMatchObject(delivered);
  });

  it('describes the send in the result as it was when it began', async () => {
    const params: Record<string, any> = { ...message };
    const sending = client([fakeProvider('first')]).email(params as typeof message);
    Object.assign(params, { userId: 'other-user', templateId: 'other-template', templateData: { other: true } });
    await expect(sending).resolves.toMatchObject({ userId: 'test-user', templateId: null, templateData: null });
  });

  it('copies the attachment fields a class instance reads through accessors', async () => {
    class File {
      get filename() { return 'original.txt'; }
      get content() { return 'b3JpZ2luYWw='; }
      get contentType() { return 'text/plain'; }
      get encoding() { return 'base64'; }
    }
    const fields = { filename: 'original.txt', content: 'b3JpZ2luYWw=', contentType: 'text/plain', encoding: 'base64' };
    const [first, second] = [fakeProvider('first', () => failed('failover')), fakeProvider('second')];
    await client([first, second]).email({ ...message, attachments: [new File()] });
    for (const { sendEmail } of [first, second]) {
      expect(sendEmail.mock.calls[0]![0]).toMatchObject({ attachments: [fields] });
    }
  });

  it('gives every provider and the result the nested metadata present when the send began', async () => {
    const nested = () => ({
      order: { lines: [{ sku: 'original' }] }, at: new Date(0), bytes: Buffer.from('original'), raw: new Uint8Array([1]),
    });
    const metadata = nested();
    const change = (target: any) => {
      target.order.lines[0].sku = 'changed';
      target.order.lines.push({ sku: 'extra' });
      target.at.setTime?.(1);
      target.bytes.fill?.(0);
      target.raw[0] = 2;
    };
    const text = JSON.stringify(nested());
    const [first, second] = [fakeProvider('first'), fakeProvider('second')];
    first.sendEmail.mockImplementation(async (received: any) => {
      expect(JSON.stringify(received.metadata)).toBe(text);
      change(metadata);
      change(received.metadata);
      return failed('failover');
    });
    const result = await client([first, second]).email({ ...message, metadata });
    expect(JSON.stringify((second.sendEmail.mock.calls[0]![0] as any).metadata)).toBe(text);
    expect(JSON.stringify(result.metadata)).toBe(text);
    expect(result.metadata).toMatchObject({ at: '1970-01-01T00:00:00.000Z' });
  });

  it.each<[string, () => unknown, string, unknown]>([
    ['never', () => failed('never'), 'never', 'message for TEST_FAILURE'],
    ['no class', () => failed(), 'never', 'message for TEST_FAILURE'],
    ['an unknown class', () => failed('retry-please'), 'never', 'message for TEST_FAILURE'],
    ['no error details', () => ({ success: false, timestamp: new Date() }), 'never', 'SendFn email delivery failed'],
    ['a success flag that is not a boolean', () => ({ ...failed('failover'), success: 'false' }), 'never', 'message for TEST_FAILURE'],
    ['a missing success flag', () => ({ ...failed('failover'), success: undefined }), 'never', 'message for TEST_FAILURE'],
    ['no response', () => undefined, 'never', expect.any(String)],
    ['a thrown value', () => { throw new Error('provider threw'); }, 'never', 'provider threw'],
    ['uncertain', () => failed('uncertain'), 'uncertain', 'message for TEST_FAILURE'],
  ])('does not fail over on %s', async (_label, send, outcome, expectedMessage) => {
    const second = fakeProvider('second');
    const error = await rejection(client([fakeProvider('first', send), second]).email(message));
    expect(error.message).toEqual(expectedMessage);
    expect(error.attempts).toEqual([expect.objectContaining({ provider: 'first', outcome })]);
    expect(second.sendEmail).not.toHaveBeenCalled();
  });

  it('reads the success flag once, so a changing one cannot cause a second send', async () => {
    const readSuccess = vi.fn<() => unknown>(() => false).mockReturnValueOnce('false');
    const changing = { ...failed('failover'), get success() { return readSuccess(); } };
    const second = fakeProvider('second');
    const error = await rejection(client([fakeProvider('first', () => changing), second]).email(message));
    expect(error.attempts).toEqual([{ provider: 'first', outcome: 'never', errorCode: 'TEST_FAILURE' }]);
    expect(readSuccess).toHaveBeenCalledTimes(1);
    expect(second.sendEmail).not.toHaveBeenCalled();
  });

  it('fails over on uncertain only when opted in, and still not on never', async () => {
    const uncertain = fakeProvider('uncertain', () => failed('uncertain'));
    const never = fakeProvider('never', () => failed('never'));
    const last = fakeProvider('last');
    await expect(client([uncertain, last], { failoverOnUncertain: true }).email(message)).resolves.toMatchObject({
      provider: 'last', attempts: [{ provider: 'uncertain', outcome: 'uncertain' }, { provider: 'last', outcome: 'sent' }],
    });
    last.sendEmail.mockClear();
    const error = await rejection(client([uncertain, never, last], { failoverOnUncertain: true }).email(message));
    expect(error.attempts?.map(({ outcome }) => outcome)).toEqual(['uncertain', 'never']);
    expect(last.sendEmail).not.toHaveBeenCalled();
  });

  it('keeps the opt-in the client was made with', async () => {
    const config: SendFnEdgeConfig = { failoverOnUncertain: false, email: { from: 'hello@example.com' } };
    const first = fakeProvider('first', () => {
      config.failoverOnUncertain = true;
      return failed('uncertain');
    });
    const second = fakeProvider('second');
    config.emailProviders = [first, second];
    const sendfn = createSendFn(config);
    for (let send = 0; send < 2; send += 1) {
      expect((await rejection(sendfn.email(message))).attempts).toHaveLength(1);
    }
    expect(second.sendEmail).not.toHaveBeenCalled();
  });

  it('is not retryable when any attempt was uncertain', async () => {
    const error = await rejection(client([
      fakeProvider('first', () => failed('uncertain', 'FIRST_LOST', true)),
      fakeProvider('second', () => failed('failover', 'SECOND_DOWN', true)),
    ], { failoverOnUncertain: true }).email(message));
    expect(error).toMatchObject({ code: 'SECOND_DOWN', retryable: false });
    expect(error.attempts?.map(({ outcome }) => outcome)).toEqual(['uncertain', 'failover']);
  });

  it('throws the last provider error with the ordered attempts when every provider failed over', async () => {
    const error = await rejection(client([
      fakeProvider('first', () => failed('failover', 'FIRST_DOWN')),
      fakeProvider('second', () => failed('failover', 'SECOND_DOWN', true)),
    ]).email(message));
    expect(error).toMatchObject({ code: 'SECOND_DOWN', message: 'message for SECOND_DOWN', retryable: true });
    expect(error.attempts).toEqual([
      { provider: 'first', outcome: 'failover', errorCode: 'FIRST_DOWN' },
      { provider: 'second', outcome: 'failover', errorCode: 'SECOND_DOWN' },
    ]);
  });

  it('tries the next provider when initialize fails, and initializes again on the next send', async () => {
    const [first, second] = [fakeProvider('first'), fakeProvider('second')];
    first.initialize.mockRejectedValueOnce(new Error('not connected'));
    const sendfn = client([first, second]);
    await expect(sendfn.email(message)).resolves.toMatchObject({
      provider: 'second',
      attempts: [
        { provider: 'first', outcome: 'failover', errorCode: 'SENDFN_EMAIL_PROVIDER_INITIALIZE_FAILED' },
        { provider: 'second', outcome: 'sent' },
      ],
    });
    expect(first.sendEmail).not.toHaveBeenCalled();
    await expect(sendfn.email(message)).resolves.toMatchObject({ provider: 'first' });
    await sendfn.email(message);
    expect(first.initialize).toHaveBeenCalledTimes(2);
  });

  it('tries the next provider when the initialize error cannot be read', async () => {
    const first = fakeProvider('first');
    first.initialize.mockRejectedValueOnce({ get message() { return unreadable(); }, get code() { return unreadable(); } });
    await expect(client([first, fakeProvider('second')]).email(message)).resolves.toMatchObject({
      provider: 'second',
      attempts: [
        { provider: 'first', outcome: 'failover', errorCode: 'SENDFN_EMAIL_PROVIDER_INITIALIZE_FAILED' },
        { provider: 'second', outcome: 'sent' },
      ],
    });
  });

  it('checks the message once, against the first provider, before any send', async () => {
    const [first, second] = [fakeProvider('first', () => failed('failover')), fakeProvider('second')];
    const sendfn = client([first, second]);
    await sendfn.email(message);
    expect(first.validateEmail).toHaveBeenCalledTimes(1);
    expect(second.validateEmail).not.toHaveBeenCalled();

    first.sendEmail.mockClear();
    await expect(sendfn.email({ ...message, to: 'not-an-address' })).rejects.toThrow('Invalid to recipient');
    await expect(sendfn.email({ ...message, headers: { Bcc: 'eve@example.com' } })).rejects.toThrow('not allowed');
    expect(first.sendEmail).not.toHaveBeenCalled();
  });

  it('refuses an idempotency key with more than one provider, even when all support keys', async () => {
    const [first, second] = [fakeProvider('first'), fakeProvider('second')];
    await expect(client([first, second]).email({ ...message, idempotencyKey: 'test-key' }))
      .rejects.toThrow(/more than one provider: each keeps its own keys/);
    expect(first.sendEmail).not.toHaveBeenCalled();
    expect(second.sendEmail).not.toHaveBeenCalled();
  });

  it('accepts an idempotency key with one listed provider that supports keys', async () => {
    const keyed = { ...message, idempotencyKey: 'test-key' };
    const provider = fakeProvider('only');
    await client([provider]).email(keyed);
    expect(provider.sendEmail.mock.calls[0]![0]).toMatchObject({ idempotencyKey: 'test-key' });
    await expect(client([fakeProvider('only', undefined, false)]).email(keyed)).rejects.toThrow(/does not support idempotency/);
  });

  it('keeps the idempotency key for every provider in the shared list check and runner', async () => {
    const [first, second] = [fakeProvider('first', () => failed('failover')), fakeProvider('second')];
    const runner = createEmailFailoverRunner(resolveEmailProviderList({ emailProviders: [first, second] })!);
    await expect(runner.send({ ...request, idempotencyKey: 'test-key' })).resolves.toMatchObject({ provider: second });
    for (const { sendEmail } of [first, second]) {
      expect(sendEmail.mock.calls[0]![0]).toMatchObject({ idempotencyKey: 'test-key' });
    }
  });

  it('closes every provider even when one fails to close', async () => {
    const [first, second] = [fakeProvider('first'), fakeProvider('second')];
    first.close.mockImplementation(() => { throw new Error('close failed'); });
    await expect(client([first, second]).close()).rejects.toThrow('close failed');
    expect(second.close).toHaveBeenCalledTimes(1);
  });

  it('finishes a running send, including its failover, before closing the providers', async () => {
    let failFirst = () => {};
    const [first, second] = [fakeProvider('first'), fakeProvider('second')];
    first.sendEmail.mockImplementation(() => new Promise((resolve) => { failFirst = () => resolve(failed('failover')); }));
    const sendfn = client([first, second]);
    const sending = sendfn.email(message);
    await vi.waitFor(() => expect(first.sendEmail).toHaveBeenCalled());
    const closing = sendfn.close();
    failFirst();
    await expect(sending).resolves.toMatchObject({ provider: 'second' });
    await closing;
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(second.close.mock.invocationCallOrder[0]).toBeGreaterThan(second.sendEmail.mock.invocationCallOrder[0]!);
  });

  it('closes the providers when a running send fails', async () => {
    const first = fakeProvider('first', () => failed('never'));
    const sendfn = client([first]);
    const sending = rejection(sendfn.email(message));
    await sendfn.close();
    await sending;
    expect(first.close).toHaveBeenCalledTimes(1);
  });

  it('reports the sending provider through the delivery provider', async () => {
    const delivery = createSendFnDeliveryProvider(client([
      fakeProvider('first', () => failed('failover')), fakeProvider('second'),
    ]));
    await expect(delivery.send({ channel: 'email', to: 'ada@example.com', subject: 'Hi', text: 'Hi' }))
      .resolves.toMatchObject({ sent: true, metadata: { provider: 'second', providerMessageId: 'second-message' } });
  });
});

describe('a single emailProvider', () => {
  const single = (emailProvider: EmailProvider) => createSendFn({ emailProvider, email: { from: 'hello@example.com' } });

  it('is read when a message is sent, not when the client is made', async () => {
    let provider: EmailProvider | undefined;
    const sendfn = createSendFn({
      email: { from: 'hello@example.com' },
      get emailProvider() { return provider ?? unreadable(); },
    });
    await expect(sendfn.email(message)).rejects.toThrow('unreadable');
    provider = fakeProvider('later');
    await expect(sendfn.email(message)).resolves.toMatchObject({ provider: 'later' });
  });

  it('reads the message after initialize', async () => {
    const params = { ...message };
    const provider = fakeProvider('only');
    provider.initialize.mockImplementation(async () => { params.subject = 'Edited'; });
    await expect(single(provider).email(params)).resolves.toMatchObject({ subject: 'Edited' });
    expect(provider.sendEmail.mock.calls[0]![0]).toMatchObject({ subject: 'Edited' });
  });

  it('describes the caller\'s message, not the request a provider edited', async () => {
    const provider = fakeProvider('only');
    provider.sendEmail.mockImplementation(async (received: any) => {
      Object.assign(received, { to: ['eve@example.com'], subject: 'Edited', metadata: { edited: true } });
      return sent('only');
    });
    const params = { ...message, metadata: { id: 'original' } };
    const result = await single(provider).email(params);
    expect(result).toMatchObject({ to: 'ada@example.com', subject: 'Your code' });
    expect(result.metadata).toBe(params.metadata);
    expect(result).not.toHaveProperty('attempts');
  });

  it('passes the caller\'s own lists and attachments to the provider', async () => {
    const params = {
      ...message, to: ['ada@example.com'], cc: ['cy@example.com'], bcc: ['di@example.com'], headers: { 'X-Test': 'a' },
      attachments: [{ filename: 'a.txt', content: 'a' }],
    };
    const provider = fakeProvider('only');
    await single(provider).email(params);
    const received = provider.sendEmail.mock.calls[0]![0] as Record<string, unknown>;
    for (const field of ['to', 'cc', 'bcc', 'headers', 'attachments'] as const) expect(received[field]).toBe(params[field]);
  });

  it('reports why a Cloudflare message id could not be read', async () => {
    const send = async () => Object.defineProperty({}, 'messageId', { get: unreadable });
    await expect(single(cloudflareEmailAdapter({ binding: { send } })).email(message)).rejects.toThrow('unreadable');
  });

  it('reports a Resend error answer with a null body', async () => {
    vi.stubGlobal('fetch', async () => new Response('null', { status: 502 }));
    await expect(single(resendAdapter({ apiKey: 'test-api-key' })).email(message)).rejects.toThrow(/reading 'name'/);
  });
});

describe('Cloudflare failure classes', () => {
  const failover = [
    'E_RATE_LIMIT_EXCEEDED', 'E_DAILY_LIMIT_EXCEEDED', 'E_INTERNAL_SERVER_ERROR',
    'E_EMAIL_SENDING_NOT_READY', 'E_ACCOUNT_SUSPENDED',
  ];

  it.each(Object.keys(CLOUDFLARE_EMAIL_ERROR_CODES))('classes %s', async (code) => {
    const binding = { send: async () => { throw Object.assign(new Error('refused'), { code }); } };
    const { error } = await cloudflareEmailAdapter({ binding }).sendEmail(request);
    expect(error).toMatchObject({
      code, retryable: CLOUDFLARE_EMAIL_ERROR_CODES[code], failureClass: failover.includes(code) ? 'failover' : 'never',
    });
  });

  it.each([
    ['a missing binding', undefined, {}, 'failover'],
    ['a missing message id', { send: async () => ({}) }, {}, 'uncertain'],
    ['an undocumented code', { send: async () => { throw Object.assign(new Error('new'), { code: 'E_NEW' }); } }, {}, 'uncertain'],
    ['an error without a code', { send: async () => { throw new Error('lost'); } }, {}, 'uncertain'],
    ['attachments', { send: async () => ({}) }, { attachments: [{ filename: 'a.txt', content: 'a' }] }, 'never'],
    ['a refused header', { send: async () => ({}) }, { headers: { Bcc: 'eve@example.com' } }, 'never'],
  ])('classes %s', async (_label, binding, extra, failureClass) => {
    const { error } = await cloudflareEmailAdapter({ binding: binding as never }).sendEmail({ ...request, ...extra });
    expect(error?.failureClass).toBe(failureClass);
  });
});

describe('Cloudflare acknowledgment', () => {
  it('does not send again when the message id cannot be read after the send went through', async () => {
    const readMessageId = vi.fn(() => { throw Object.assign(new Error('late'), { code: 'E_RATE_LIMIT_EXCEEDED' }); });
    const send = vi.fn(async () => Object.defineProperty({}, 'messageId', { get: readMessageId }));
    const second = fakeProvider('second');
    const error = await rejection(client([cloudflareEmailAdapter({ binding: { send } }), second]).email(message));
    expect(error.attempts).toEqual([
      { provider: 'cloudflare-email', outcome: 'uncertain', errorCode: 'E_RATE_LIMIT_EXCEEDED' },
    ]);
    expect(error).toMatchObject({ message: 'late', retryable: false });
    expect(send).toHaveBeenCalledOnce();
    expect(readMessageId).toHaveBeenCalledOnce();
    expect(second.sendEmail).not.toHaveBeenCalled();
  });

  it('reads the message id once', async () => {
    const readMessageId = vi.fn<() => unknown>(() => undefined).mockReturnValueOnce('test-message');
    const send = async () => Object.defineProperty({}, 'messageId', { get: readMessageId });
    await expect(cloudflareEmailAdapter({ binding: { send } }).sendEmail(request))
      .resolves.toMatchObject({ success: true, messageId: 'test-message', providerMessageId: 'test-message' });
  });
});

describe('Resend failure classes', () => {
  const adapter = resendAdapter({ apiKey: 'test-api-key', endpoint: 'https://resend.test/emails' });

  it.each([
    [401, 'missing_api_key', 'failover'],
    [403, 'restricted_api_key', 'failover'],
    [403, 'suspended_api_key', 'failover'],
    [403, 'invalid_permission', 'failover'],
    [401, 'validation_error', 'failover'],
    [429, 'daily_quota_exceeded', 'failover'],
    [503, 'service_unavailable', 'failover'],
    [500, 'dns_lookup_failed', 'failover'],
    [500, 'application_error', 'uncertain'],
    [500, 'missing_api_key', 'uncertain'],
    [500, undefined, 'uncertain'],
    [502, undefined, 'uncertain'],
    [503, undefined, 'uncertain'],
    [504, undefined, 'uncertain'],
    [520, undefined, 'uncertain'],
    [524, undefined, 'uncertain'],
    [409, 'concurrent_idempotent_requests', 'uncertain'],
    [409, 'invalid_idempotent_request', 'never'],
    [400, 'validation_error', 'never'],
    [403, 'validation_error', 'never'],
    [403, undefined, 'never'],
    [422, 'invalid_attachment', 'never'],
  ])('classes HTTP %s %s as %s', async (status, name, failureClass) => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ name, message: 'refused' }), { status }));
    const { error } = await adapter.sendEmail(request);
    expect(error).toMatchObject({ failureClass, retryable: status === 429 || status >= 500 });
  });

  it.each([[502, 'uncertain'], [400, 'never']])('classes HTTP %s with a null body', async (status, failureClass) => {
    vi.stubGlobal('fetch', async () => new Response('null', { status }));
    expect((await adapter.sendEmail(request)).error).toMatchObject({ code: 'RESEND_REQUEST_FAILED', failureClass });
  });

  it.each([
    [502, '<html>', false, 'uncertain'],
    [500, '{"name":"application_error"}', false, 'uncertain'],
    [502, '<html>', true, 'sent'],
    [503, '{"name":"service_unavailable"}', false, 'sent'],
  ])('HTTP %s %s with failoverOnUncertain %s', async (status, body, failoverOnUncertain, outcome) => {
    vi.stubGlobal('fetch', async () => new Response(body, { status }));
    const second = fakeProvider('second');
    const sending = client([adapter, second], { failoverOnUncertain }).email(message);
    if (outcome === 'sent') {
      await expect(sending).resolves.toMatchObject({ provider: 'second' });
    } else {
      // The adapter calls a 5xx retryable, but a repeat of an uncertain send could deliver it twice.
      const error = await rejection(sending);
      expect(error.attempts).toEqual([expect.objectContaining({ provider: 'resend', outcome })]);
      expect(error.retryable).toBe(false);
      expect(second.sendEmail).not.toHaveBeenCalled();
    }
  });

  const refused = { code: 'ECONNREFUSED', syscall: 'connect' };
  it.each([
    ['connection refused', refused, 'failover'],
    ['DNS not found', { code: 'ENOTFOUND' }, 'failover'],
    ['DNS lookup failure', { code: 'EAI_AGAIN' }, 'failover'],
    ['connect timeout', { code: 'UND_ERR_CONNECT_TIMEOUT' }, 'failover'],
    ['system connect timeout', { code: 'ETIMEDOUT', syscall: 'connect' }, 'failover'],
    ['every address refused', { code: 'ECONNREFUSED', errors: [refused, refused] }, 'failover'],
    ['one address unreachable, one refused', { code: 'ENETUNREACH', errors: [{ code: 'ENETUNREACH', syscall: 'connect' }, refused] }, 'failover'],
    ['a reset address among refused ones', { code: 'ECONNREFUSED', errors: [refused, { code: 'ECONNRESET', syscall: 'read' }] }, 'uncertain'],
    ['read timeout', { code: 'ETIMEDOUT', syscall: 'read' }, 'uncertain'],
    ['response timeout', { code: 'UND_ERR_HEADERS_TIMEOUT' }, 'uncertain'],
    ['connection reset', { code: 'ECONNRESET' }, 'uncertain'],
    ['no cause', undefined, 'uncertain'],
  ])('classes %s', async (_label, cause, failureClass) => {
    vi.stubGlobal('fetch', async () => { throw Object.assign(new TypeError('fetch failed'), { cause }); });
    expect((await adapter.sendEmail(request)).error).toMatchObject({
      code: 'RESEND_REQUEST_FAILED', retryable: true, failureClass,
    });
  });
});

describe('a Resend endpoint that redirects after taking the message', () => {
  async function redirecting(status: number, run: (endpoint: string, followed: () => number) => Promise<void>) {
    let followed = 0;
    const server = createServer((incoming, answer) => {
      if (incoming.url === '/emails') {
        answer.writeHead(303, { location: '/status' }).end();
      } else {
        followed += 1;
        answer.writeHead(status, { 'content-type': 'application/json' }).end('{"id":"resend-message"}');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      await run(`http://127.0.0.1:${(server.address() as { port: number }).port}/emails`, () => followed);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  it.each([200, 429])('is uncertain with a list, and the redirect to HTTP %s is not followed', async (status) => {
    await redirecting(status, async (endpoint, followed) => {
      const second = fakeProvider('second');
      const adapter = resendAdapter({ apiKey: 'test-api-key', endpoint });
      const error = await rejection(client([adapter, second]).email(message));
      expect(error.attempts).toEqual([{ provider: 'resend', outcome: 'uncertain', errorCode: 'RESEND_303' }]);
      expect(error.retryable).toBe(false);
      expect(second.sendEmail).not.toHaveBeenCalled();
      expect(followed()).toBe(0);
    });
  });

  it('is uncertain at once with a list when its body stays open, and the connection is closed', async () => {
    let closed: Promise<unknown> | undefined;
    const server = createServer((_incoming, answer) => {
      closed = new Promise((resolve) => answer.once('close', resolve));
      answer.writeHead(303, { location: '/status' }).write('{');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/emails`;
      const adapter = resendAdapter({ apiKey: 'test-api-key', endpoint });
      const second = fakeProvider('second');
      const pending = new Promise((resolve) => setTimeout(resolve, 1000, 'still pending'));
      const attempt = { provider: 'resend', outcome: 'uncertain', errorCode: 'RESEND_303' };
      const stopped = client([adapter, second]).email(message).catch(({ attempts, retryable }) => ({ attempts, retryable }));
      expect(await Promise.race([stopped, pending])).toEqual({ attempts: [attempt], retryable: false });
      expect(second.sendEmail).not.toHaveBeenCalled();
      expect(await Promise.race([closed!.then(() => 'closed'), pending])).toBe('closed');
      const optedIn = client([adapter, second], { failoverOnUncertain: true }).email(message);
      expect(await Promise.race([optedIn, pending])).toMatchObject({
        provider: 'second', attempts: [attempt, { provider: 'second', outcome: 'sent' }],
      });
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it.each([
    ['never settles', () => new Promise(() => {})],
    ['rejects', () => Promise.reject(new Error('cancel failed'))],
  ])('is uncertain with a list when giving up its body %s', async (_label, cancel) => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const body = { cancel: vi.fn(cancel) };
      const json = vi.fn(async () => ({}));
      vi.stubGlobal('fetch', async () => ({ ok: false, status: 303, body, json }));
      const error = await rejection(client([resendAdapter({ apiKey: 'test-api-key' })]).email(message));
      expect(error.attempts).toEqual([{ provider: 'resend', outcome: 'uncertain', errorCode: 'RESEND_303' }]);
      expect(body.cancel).toHaveBeenCalledOnce();
      expect(json).not.toHaveBeenCalled();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('is followed with a single emailProvider', async () => {
    await redirecting(200, async (endpoint, followed) => {
      const emailProvider = resendAdapter({ apiKey: 'test-api-key', endpoint });
      await expect(createSendFn({ emailProvider, email: { from: 'hello@example.com' } }).email(message))
        .resolves.toMatchObject({ provider: 'resend', providerMessageId: 'resend-message' });
      expect(followed()).toBe(1);
    });
  });
});

describe.each([
  ['resend', 'RESEND_REQUEST_FAILED', ['cause', 'code', 'syscall', 'errors', 'message']],
  ['cloudflare-email', 'CLOUDFLARE_EMAIL_ERROR', ['code', 'message']],
])('a thrown error %s cannot read', (provider, errorCode, fields) => {
  it.each(fields)('is uncertain when %s throws, so the opt-in decides', async (field) => {
    const read = vi.fn(unreadable);
    const error = Object.defineProperty(new TypeError('fetch failed'), field, { get: read });
    const send = async () => { throw error; };
    vi.stubGlobal('fetch', send);
    const adapter = provider === 'resend'
      ? resendAdapter({ apiKey: 'test-api-key' })
      : cloudflareEmailAdapter({ binding: { send } });
    const attempt = { provider, outcome: 'uncertain', errorCode };
    const last = fakeProvider('last');
    expect((await rejection(client([adapter, last]).email(message))).attempts).toEqual([attempt]);
    expect(read).toHaveBeenCalled();
    expect(last.sendEmail).not.toHaveBeenCalled();
    await expect(client([adapter, last], { failoverOnUncertain: true }).email(message))
      .resolves.toMatchObject({ attempts: [attempt, { provider: 'last', outcome: 'sent' }] });
  });
});

describe.each(['emailProvider', 'emailProviders'])('metadata sent through %s', (setting) => {
  class Account {
    #id = 'test-account';
    internalNote = 'left out';
    toJSON() { return { id: this.#id }; }
  }
  const withToJSON = <T extends object>(value: T, json: unknown) => Object.assign(value, { toJSON: () => json });
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;

  async function send(provider: EmailProvider, metadata: Record<string, any>) {
    const config = setting === 'emailProvider' ? { emailProvider: provider } : { emailProviders: [provider] };
    return createSendFn({ ...config, email: { from: 'hello@example.com' } }).email({ ...message, metadata });
  }

  function stubResend() {
    const fetchMock = vi.fn(async (_url: string, _init: { body: string }) => Response.json({ id: 'resend-message' }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it.each<[string, () => Record<string, any>]>([
    ['a class instance whose toJSON leaves a field out', () => new Account()],
    ['a nested class instance', () => ({ account: new Account() })],
    ['a nested Map, Set and Date with their own toJSON', () => ({
      map: withToJSON(new Map([['a', 1]]), { a: 1 }), set: withToJSON(new Set(['a']), ['a']),
      date: withToJSON(new Date(0), 'epoch'),
    })],
    ['nested bytes, a date and a Map', () => ({ bytes: Buffer.from('a'), raw: new Uint8Array([1]), at: new Date(0), map: new Map([['a', 1]]) })],
    ['a function, undefined and a sparse array', () => ({ run: () => 'result', none: undefined, list: [1, , 3] })],
    ['a __proto__ key', () => ({ own: JSON.parse('{"__proto__":{"admin":true}}') })],
  ])('reaches Resend as its JSON text: %s', async (_label, create) => {
    const fetchMock = stubResend();
    await send(resendAdapter({ apiKey: 'test-api-key' }), create());
    const { headers } = JSON.parse(fetchMock.mock.calls[0]![1].body);
    expect(Buffer.from(headers['X-Sendfn-Metadata'], 'base64url').toString()).toBe(JSON.stringify(create()));
  });

  describe.each<[string, Record<string, any>, boolean]>([
    ['a cycle', cycle, false],
    ['a BigInt', { id: 1n }, false],
    ['a toJSON that throws', { toJSON: unreadable }, false],
    ['a toJSON that returns nothing', { toJSON: () => undefined }, true],
  ])('without JSON text: %s', (_label, metadata, resendSends) => {
    it('is passed on as it is to a custom provider and the result', async () => {
      const provider = fakeProvider('custom');
      const result = await send(provider, metadata);
      expect((provider.sendEmail.mock.calls[0]![0] as any).metadata).toBe(metadata);
      expect(result.metadata).toBe(metadata);
    });

    it('sends through Cloudflare', async () => {
      const binding = { send: vi.fn(async () => ({ messageId: 'cloudflare-message' })) };
      await expect(send(cloudflareEmailAdapter({ binding }), metadata))
        .resolves.toMatchObject({ providerMessageId: 'cloudflare-message' });
      expect(binding.send).toHaveBeenCalledOnce();
    });

    it(resendSends ? 'sends through Resend with an empty header' : 'is refused by Resend before any request', async () => {
      const fetchMock = stubResend();
      const sending = send(resendAdapter({ apiKey: 'test-api-key' }), metadata);
      if (resendSends) {
        await expect(sending).resolves.toMatchObject({ providerMessageId: 'resend-message' });
        expect(JSON.parse(fetchMock.mock.calls[0]![1].body).headers).toEqual({ 'X-Sendfn-Metadata': '' });
      } else {
        await expect(sending).rejects.toThrow();
        expect(fetchMock).not.toHaveBeenCalled();
      }
    });
  });
});

describe('Resend acknowledgment', () => {
  const refuse = () => { throw Object.assign(new Error('late'), { code: 'ECONNREFUSED', syscall: 'connect' }); };

  it.each<[string, () => object]>([
    ['status flag', () => Object.defineProperty({ json: async () => ({}) }, 'ok', { get: refuse })],
    ['body', () => ({ ok: true, json: refuse })],
    ['message id', () => ({ ok: true, json: async () => Object.defineProperty({}, 'id', { get: refuse }) })],
    ['error name', () => ({ ok: false, status: 503, json: async () => Object.defineProperty({}, 'name', { get: refuse }) })],
  ])('is uncertain when the %s cannot be read, so the opt-in decides', async (_label, answer) => {
    const fetchMock = vi.fn(async () => answer());
    vi.stubGlobal('fetch', fetchMock);
    const adapter = resendAdapter({ apiKey: 'test-api-key' });
    const second = fakeProvider('second');
    const attempt = { provider: 'resend', outcome: 'uncertain', errorCode: 'RESEND_REQUEST_FAILED' };
    expect((await rejection(client([adapter, second]).email(message))).attempts).toEqual([attempt]);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(second.sendEmail).not.toHaveBeenCalled();
    await expect(client([adapter, second], { failoverOnUncertain: true }).email(message))
      .resolves.toMatchObject({ attempts: [attempt, { provider: 'second', outcome: 'sent' }] });
  });
});

it('classes a Resend message that cannot be serialized as never', async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  const { error } = await resendAdapter({ apiKey: 'test-api-key' }).sendEmail({ ...request, metadata: { id: 1n } });
  expect(error).toMatchObject({ code: 'RESEND_REQUEST_FAILED', retryable: true, failureClass: 'never' });
  expect(fetchMock).not.toHaveBeenCalled();
});

it('classes connected-mailbox failures as uncertain', async () => {
  const mailbox = connectedMailboxAdapter({
    provider: 'gmail', address: 'hello@example.com',
    dispatch: async () => { throw new Error('lost'); }, isConnected: async () => true,
  });
  expect((await mailbox.sendEmail(request)).error).toMatchObject({ retryable: false, failureClass: 'uncertain' });
});

it('sends through Cloudflare first and falls back to Resend', async () => {
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ id: 'resend-message' }), { status: 200 }));
  const binding = { send: async () => { throw Object.assign(new Error('limit'), { code: 'E_DAILY_LIMIT_EXCEEDED' }); } };
  await expect(client([cloudflareEmailAdapter({ binding }), resendAdapter({ apiKey: 'test-api-key' })]).email(message))
    .resolves.toMatchObject({
      provider: 'resend', providerMessageId: 'resend-message',
      attempts: [
        { provider: 'cloudflare-email', outcome: 'failover', errorCode: 'E_DAILY_LIMIT_EXCEEDED' },
        { provider: 'resend', outcome: 'sent' },
      ],
    });
});
