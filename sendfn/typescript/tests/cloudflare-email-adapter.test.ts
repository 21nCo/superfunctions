import { describe, expect, it, vi } from 'vitest';
import { cloudflareEmailAdapter, createSendFn } from '../src/edge';
import { CLOUDFLARE_EMAIL_ERROR_CODES } from '../src/email/cloudflare-email-adapter';

function fakeBinding(result: unknown = { messageId: 'cf_message_1' }) {
  return { send: vi.fn(async (_message: unknown) => result as { messageId?: string }) };
}

function thrown(code: string | undefined, message = 'binding failed') {
  const error = new Error(message) as Error & { code?: string };
  if (code) error.code = code;
  return error;
}

const request = {
  from: 'Acme <hello@example.com>',
  to: ['ada@example.com'],
  subject: 'Your code',
  html: '<p>123456</p>',
  text: '123456',
};

describe('CloudflareEmailAdapter', () => {
  it('declares its capabilities', () => {
    const adapter = cloudflareEmailAdapter({ binding: fakeBinding() });
    expect(adapter.name).toBe('cloudflare-email');
    expect(adapter.capabilities).toMatchObject({
      supportsAttachments: false,
      supportsTemplates: false,
      supportsScheduling: false,
      supportsIdempotency: false,
      supportsBulkSend: true,
      maxRecipientsPerEmail: 50,
    });
  });

  it('passes each supported field to the binding', async () => {
    const binding = fakeBinding();
    const result = await cloudflareEmailAdapter({ binding }).sendEmail({
      ...request,
      to: ['ada@example.com', 'bob@example.com'],
      cc: ['cc@example.com'],
      bcc: ['bcc@example.com'],
      replyTo: 'Support <support@example.com>',
      headers: { 'X-Campaign': 'welcome' },
      tags: { source: 'authfn' },
      metadata: { challengeId: 'challenge-1' },
    });

    expect(result).toMatchObject({ success: true, messageId: 'cf_message_1', providerMessageId: 'cf_message_1' });
    expect(binding.send).toHaveBeenCalledTimes(1);
    expect(binding.send).toHaveBeenCalledWith({
      from: { email: 'hello@example.com', name: 'Acme' },
      to: ['ada@example.com', 'bob@example.com'],
      cc: ['cc@example.com'],
      bcc: ['bcc@example.com'],
      subject: 'Your code',
      html: '<p>123456</p>',
      text: '123456',
      replyTo: { email: 'support@example.com', name: 'Support' },
      headers: { 'X-Campaign': 'welcome' },
    });
  });

  it('passes bare senders through as strings and omits unset fields', async () => {
    const binding = fakeBinding();
    await cloudflareEmailAdapter({ binding }).sendEmail({ from: 'hello@example.com', to: ['ada@example.com'], subject: 'Hi', text: 'Hi' });
    expect(binding.send.mock.calls[0]![0]).toEqual({
      from: 'hello@example.com',
      to: ['ada@example.com'],
      subject: 'Hi',
      text: 'Hi',
    });
  });

  it('decodes quoted pairs in display names and drops empty bodies', async () => {
    const binding = fakeBinding();
    await cloudflareEmailAdapter({ binding }).sendEmail({
      from: '"Acme \\"Support\\"" <no-reply@example.com>',
      to: ['ada@example.com'],
      subject: 'Hi',
      html: '',
      text: 'Hi',
    });
    expect(binding.send.mock.calls[0]![0]).toEqual({
      from: { email: 'no-reply@example.com', name: 'Acme "Support"' },
      to: ['ada@example.com'],
      subject: 'Hi',
      text: 'Hi',
    });
  });

  it('sends an empty display name as the bare address', async () => {
    const binding = fakeBinding();
    for (const from of ['"" <no-reply@example.com>', '<no-reply@example.com>', '"  " <no-reply@example.com>']) {
      await cloudflareEmailAdapter({ binding }).sendEmail({ from, to: ['ada@example.com'], subject: 'Hi', text: 'Hi' });
    }
    expect(binding.send.mock.calls.map(([message]) => message.from)).toEqual(Array(3).fill('no-reply@example.com'));
  });

  it('rejects invalid custom headers before calling the binding', async () => {
    const binding = fakeBinding();
    const result = await cloudflareEmailAdapter({ binding }).sendEmail({ ...request, headers: { 'Reply-To': 'evil@example.com' } });
    expect(result).toMatchObject({ success: false, error: { code: 'SENDFN_VALIDATION_ERROR', retryable: false } });
    expect(binding.send).not.toHaveBeenCalled();
  });

  it('rejects attachments before calling the binding', async () => {
    const binding = fakeBinding();
    const result = await cloudflareEmailAdapter({ binding }).sendEmail({
      ...request,
      attachments: [{ filename: 'a.txt', content: 'a' }],
    });
    expect(result).toMatchObject({ success: false, error: { code: 'ATTACHMENTS_UNSUPPORTED', retryable: false } });
    expect(binding.send).not.toHaveBeenCalled();
  });

  it.each(Object.entries(CLOUDFLARE_EMAIL_ERROR_CODES))('maps %s (retryable: %s)', async (code, retryable) => {
    const binding = { send: vi.fn(async () => { throw thrown(code, `message for ${code}`); }) };
    const result = await cloudflareEmailAdapter({ binding }).sendEmail(request);
    expect(result).toMatchObject({ success: false, error: { code, message: `message for ${code}`, retryable } });
  });

  it('covers exactly the error codes in the Cloudflare Workers API error table', () => {
    // https://developers.cloudflare.com/email-service/api/send-emails/workers-api/
    expect(Object.keys(CLOUDFLARE_EMAIL_ERROR_CODES).sort()).toEqual([
      'E_ACCOUNT_SUSPENDED', 'E_CONTENT_TOO_LARGE', 'E_DAILY_LIMIT_EXCEEDED', 'E_DELIVERY_FAILED',
      'E_EMAIL_SENDING_NOT_READY', 'E_FIELD_MISSING', 'E_HEADERS_TOO_LARGE', 'E_HEADERS_TOO_MANY',
      'E_HEADER_NAME_INVALID', 'E_HEADER_NOT_ALLOWED', 'E_HEADER_USE_API_FIELD', 'E_HEADER_VALUE_INVALID',
      'E_HEADER_VALUE_TOO_LONG', 'E_INTERNAL_SERVER_ERROR', 'E_RATE_LIMIT_EXCEEDED', 'E_RECIPIENT_NOT_ALLOWED',
      'E_RECIPIENT_PLAN_RESTRICTED', 'E_RECIPIENT_SUPPRESSED', 'E_SENDER_DOMAIN_NOT_AVAILABLE',
      'E_SENDER_DOMAIN_NOT_CONFIGURED', 'E_SENDER_NOT_VERIFIED', 'E_TOO_MANY_ATTACHMENTS',
      'E_TOO_MANY_RECIPIENTS', 'E_VALIDATION_ERROR',
    ]);
  });

  it('keeps the message of non-Error rejections', async () => {
    const binding = { send: vi.fn(async () => { throw { code: 'E_RATE_LIMIT_EXCEEDED', message: 'slow down' }; }) };
    const result = await cloudflareEmailAdapter({ binding }).sendEmail(request);
    expect(result).toMatchObject({ success: false, error: { code: 'E_RATE_LIMIT_EXCEEDED', message: 'slow down', retryable: true } });
  });

  it('keeps string rejection reasons as the message', async () => {
    const binding = { send: vi.fn(async () => { throw 'binding is unavailable'; }) };
    const result = await cloudflareEmailAdapter({ binding }).sendEmail(request);
    expect(result).toMatchObject({ success: false, error: { code: 'CLOUDFLARE_EMAIL_ERROR', message: 'binding is unavailable', retryable: false } });
  });

  it('marks only the documented transient and rate-limit codes retryable', () => {
    const retryable = Object.entries(CLOUDFLARE_EMAIL_ERROR_CODES).filter(([, value]) => value).map(([code]) => code);
    expect(retryable.sort()).toEqual(['E_EMAIL_SENDING_NOT_READY', 'E_INTERNAL_SERVER_ERROR', 'E_RATE_LIMIT_EXCEEDED']);
  });

  it('treats unknown, code-less and TypeError failures as non-retryable', async () => {
    for (const error of [thrown('E_SOMETHING_NEW'), thrown(undefined), new TypeError('bad address')]) {
      const binding = { send: vi.fn(async () => { throw error; }) };
      const result = await cloudflareEmailAdapter({ binding }).sendEmail(request);
      expect(result).toMatchObject({ success: false, error: { code: 'CLOUDFLARE_EMAIL_ERROR', retryable: false } });
    }
  });

  it('does not treat a missing message id as acceptance', async () => {
    const result = await cloudflareEmailAdapter({ binding: fakeBinding({}) }).sendEmail(request);
    expect(result).toMatchObject({ success: false, error: { code: 'CLOUDFLARE_EMAIL_NO_MESSAGE_ID', retryable: false } });
  });

  it('sends bulk messages in order and isolates failures', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({ messageId: 'one' })
      .mockRejectedValueOnce(thrown('E_RATE_LIMIT_EXCEEDED'))
      .mockResolvedValueOnce({ messageId: 'three' });
    const results = await cloudflareEmailAdapter({ binding: { send } }).sendBulkEmail([
      { ...request, subject: 'one' },
      { ...request, subject: 'two' },
      { ...request, subject: 'three' },
    ]);

    expect(send.mock.calls.map(([message]) => message.subject)).toEqual(['one', 'two', 'three']);
    expect(results.map((result) => result.success)).toEqual([true, false, true]);
    expect(results[0]!.providerMessageId).toBe('one');
    expect(results[1]!.error).toMatchObject({ code: 'E_RATE_LIMIT_EXCEEDED', retryable: true });
    expect(results[2]!.providerMessageId).toBe('three');
  });

  it('is healthy when a binding is configured and never sends', async () => {
    const binding = fakeBinding();
    expect(await cloudflareEmailAdapter({ binding }).isHealthy()).toBe(true);
    expect(await cloudflareEmailAdapter({ binding: undefined as never }).isHealthy()).toBe(false);
    expect(binding.send).not.toHaveBeenCalled();
  });

  it('validates bare mailboxes', () => {
    const adapter = cloudflareEmailAdapter({ binding: fakeBinding() });
    expect(adapter.validateEmail('ada@example.com')).toBe(true);
    expect(adapter.validateEmail('Ada <ada@example.com>')).toBe(false);
  });

  it('works through the sendfn/edge client', async () => {
    const binding = fakeBinding();
    const client = createSendFn({
      emailProvider: cloudflareEmailAdapter({ binding }),
      email: { from: 'Acme <hello@example.com>' },
    });
    const transaction = await client.email({ userId: 'test-user', to: 'ada@example.com', subject: 'Hi', text: 'Hi' });
    expect(transaction).toMatchObject({ provider: 'cloudflare-email', providerMessageId: 'cf_message_1' });
    expect(binding.send.mock.calls[0]![0]).not.toHaveProperty('html');
    await expect(client.email({ userId: 'test-user', to: 'ada@example.com', subject: 'Hi', text: 'Hi', attachments: [{ filename: 'a', content: 'a' }] })).rejects.toThrow(/attachments/i);
  });
});
