import { LimitExceededException, MailFromDomainNotVerifiedException, MessageRejected } from '@aws-sdk/client-ses';
import { wrapWithSchema, type Adapter } from '@superfunctions/db';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AwsSesAdapter,
  AwsSesWebhookHandler,
  CommunicationEventSchema,
  createSendFn,
  createSendFnDeliveryProvider,
  EmailProviderError,
  EmailTransactionSchema,
  getSchema,
  SendfnDatabaseAdapter,
  type EmailProvider,
  type EmailTransaction,
  type SendfnConfig,
} from '../src';
import type { SendEmailRequest, SendEmailResponse } from '../src/email/provider';
import { SuppressionManager } from '../src/suppression/manager';

type Reply = SendEmailResponse | (() => unknown);

const message = { userId: 'test-user', to: 'ada@example.com', subject: 'Your code', text: '123456' };
const keyed = { ...message, idempotencyKey: 'test-key' };
const TEN_MINUTES = 10 * 60 * 1000;

const failed = (failureClass?: unknown, code = 'TEST_FAILURE', retryable = false) => ({
  success: false, timestamp: new Date(), error: { code, message: `message for ${code}`, retryable, failureClass },
}) as SendEmailResponse;
const hang = () => new Promise(() => {});

/** Answers with the given replies in order and repeats the last one; without any it sends. */
class FakeProvider implements EmailProvider {
  readonly capabilities;
  readonly requests: SendEmailRequest[] = [];
  readonly initialize = vi.fn(async () => {});
  readonly close = vi.fn(async () => {});
  readonly validateEmail = vi.fn(() => true);

  constructor(readonly name: string, private replies: Reply[] = [], supportsIdempotency = true) {
    this.capabilities = {
      supportsIdempotency, supportsTemplates: false, supportsAttachments: true, supportsBulkSend: false,
      supportsScheduling: false, maxRecipientsPerEmail: 2, maxAttachmentSize: 1024,
    };
  }

  async sendEmail(request: SendEmailRequest): Promise<SendEmailResponse> {
    this.requests.push(request);
    const reply = this.replies[Math.min(this.requests.length, this.replies.length) - 1];
    if (typeof reply === 'function') return await reply() as SendEmailResponse;
    return reply ?? { success: true, providerMessageId: `${this.name}-message`, timestamp: new Date() };
  }

  async sendBulkEmail(): Promise<SendEmailResponse[]> { return []; }
  async isHealthy(): Promise<boolean> { return true; }
}

let database: Adapter;
let stored: Adapter;

beforeEach(() => {
  database = memoryAdapter({ debug: false });
  stored = wrapWithSchema(database, getSchema());
});

afterEach(() => {
  vi.useRealTimers();
});

function client(emailProviders: EmailProvider[], config: Partial<SendfnConfig> = {}) {
  return createSendFn({
    database, emailProviders, email: { fromEmail: 'hello@example.com' }, ...config,
    options: { retryDelay: 0, ...config.options },
  });
}

async function onlyTransaction(): Promise<EmailTransaction> {
  const rows = await stored.findMany<EmailTransaction>({ model: 'email_transactions' });
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

async function events(sendfn: ReturnType<typeof client>) {
  const { id } = await onlyTransaction();
  return (await sendfn.getEmailEvents(id)).map(({ eventType, provider, metadata }) => ({ eventType, provider, metadata }));
}

async function rejection(sending: Promise<unknown>): Promise<EmailProviderError> {
  const error = await sending.then(() => undefined, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(EmailProviderError);
  return error as EmailProviderError;
}

describe('emailProviders configuration', () => {
  it('refuses both settings and an empty list', () => {
    const provider = new FakeProvider('first');
    expect(() => client([provider], { emailProvider: provider })).toThrow(/not both/);
    expect(() => client([])).toThrow(/at least one/);
  });

  it('takes precedence over the legacy awsSes setting', async () => {
    const awsSes = { accessKeyId: 'test', secretAccessKey: 'test', region: 'us-east-1' };
    const sendfn = client([new FakeProvider('first')], { email: { fromEmail: 'hello@example.com', awsSes } });
    await expect(sendfn.email(message)).resolves.toMatchObject({ provider: 'first' });
  });
});

describe('sending through emailProviders', () => {
  it('stores and returns the provider that sent, and records the failover', async () => {
    const [first, second] = [new FakeProvider('first', [failed('failover')]), new FakeProvider('second')];
    const sendfn = client([first, second]);
    const attempts = [
      { provider: 'first', outcome: 'failover', errorCode: 'TEST_FAILURE' }, { provider: 'second', outcome: 'sent' },
    ];
    const result = await sendfn.email({ ...message, metadata: { order: 1 } });
    expect(result).toMatchObject({ status: 'sent', provider: 'second', providerMessageId: 'second-message', attempts });
    expect(EmailTransactionSchema.parse(result).attempts).toEqual(attempts);
    expect(await onlyTransaction()).toMatchObject({
      status: 'sent', provider: 'second', metadata: { order: 1, emailAttempts: attempts },
    });
    expect(await events(sendfn)).toEqual(expect.arrayContaining([
      { eventType: 'failover', provider: 'first', metadata: { failureClass: 'failover', nextProvider: 'second', code: 'TEST_FAILURE' } },
      { eventType: 'sent', provider: 'second', metadata: {} },
    ]));
    const recorded = await sendfn.queryEvents({ eventType: 'failover' });
    expect(recorded).toHaveLength(1);
    expect(() => CommunicationEventSchema.parse(recorded[0])).not.toThrow();
  });

  it('records no event when event tracking is off', async () => {
    const sendfn = client([new FakeProvider('first', [failed('failover')]), new FakeProvider('second')], {
      options: { eventTracking: false },
    });
    await sendfn.email(message);
    expect(await events(sendfn)).toEqual([]);
  });

  it.each<[string, Reply, string]>([
    ['never', failed('never'), 'never'],
    ['no class', failed(), 'never'],
    ['an unknown class', failed('retry-please'), 'never'],
    ['a thrown value', () => { throw new Error('provider threw'); }, 'never'],
    ['uncertain', failed('uncertain'), 'uncertain'],
  ])('does not fail over on %s', async (_label, reply, outcome) => {
    const second = new FakeProvider('second');
    const sendfn = client([new FakeProvider('first', [reply]), second]);
    const error = await rejection(sendfn.email(message));
    expect(error.attempts).toEqual([expect.objectContaining({ provider: 'first', outcome })]);
    expect(second.requests).toHaveLength(0);
    expect(await onlyTransaction()).toMatchObject({
      status: 'failed', provider: 'first', metadata: { error: error.message, emailAttempts: error.attempts },
    });
    expect(await events(sendfn)).toEqual([expect.objectContaining({ eventType: 'failed', provider: 'first' })]);
  });

  it('fails over on uncertain when opted in', async () => {
    const sendfn = client([new FakeProvider('first', [failed('uncertain')]), new FakeProvider('second')], {
      failoverOnUncertain: true,
    });
    await expect(sendfn.email(message)).resolves.toMatchObject({ provider: 'second' });
    expect(await sendfn.queryEvents({ eventType: 'failover' })).toMatchObject([{ metadata: { failureClass: 'uncertain' } }]);
  });

  it('throws the last error and stores the last provider when every provider failed over', async () => {
    const sendfn = client([
      new FakeProvider('first', [failed('failover', 'FIRST_DOWN')]), new FakeProvider('second', [failed('failover', 'SECOND_DOWN')]),
    ]);
    const error = await rejection(sendfn.email(message));
    expect(error).toMatchObject({ code: 'SECOND_DOWN', attempts: [{ errorCode: 'FIRST_DOWN' }, { errorCode: 'SECOND_DOWN' }] });
    expect(await onlyTransaction()).toMatchObject({ status: 'failed', provider: 'second', metadata: { errorCode: 'SECOND_DOWN' } });
    expect((await events(sendfn)).map(({ eventType, provider }) => `${eventType} ${provider}`).sort())
      .toEqual(['failed second', 'failover first']);
  });

  it('treats a failed initialize as a failed attempt', async () => {
    const first = new FakeProvider('first');
    first.initialize.mockRejectedValue(new Error('not connected'));
    await expect(client([first, new FakeProvider('second')]).email(message)).resolves.toMatchObject({
      provider: 'second', attempts: [{ outcome: 'failover', errorCode: 'SENDFN_EMAIL_PROVIDER_INITIALIZE_FAILED' }, { outcome: 'sent' }],
    });
    expect(first.requests).toHaveLength(0);
  });

  it('ends the retries of a provider before trying the next one', async () => {
    const first = new FakeProvider('first', [failed('failover', 'BUSY', true)]);
    await expect(client([first, new FakeProvider('second')]).email(message)).resolves.toMatchObject({ provider: 'second' });
    expect(first.requests).toHaveLength(3);
    const recovering = new FakeProvider('first', [failed('failover', 'BUSY', true), () => new FakeProvider('first').sendEmail({} as never)]);
    await expect(client([recovering]).email(message)).resolves.toMatchObject({ attempts: [{ provider: 'first', outcome: 'sent' }] });
    expect(recovering.requests).toHaveLength(2);
  });

  it('keeps a provider uncertain when any of its tries was', async () => {
    const first = new FakeProvider('first', [failed('uncertain', 'LOST', true), failed('failover', 'BUSY', true)]);
    const second = new FakeProvider('second');
    const error = await rejection(client([first, second]).email(message));
    expect(error).toMatchObject({ retryable: false, attempts: [{ outcome: 'uncertain', errorCode: 'BUSY' }] });
    expect(first.requests).toHaveLength(3);
    expect(second.requests).toHaveLength(0);
  });

  it('does not retry an uncertain send on a provider without key support', async () => {
    const first = new FakeProvider('first', [failed('uncertain', 'LOST', true)], false);
    await rejection(client([first, new FakeProvider('second')]).email(message));
    expect(first.requests).toHaveLength(1);
  });

  it('ends the retries when retryAttempts is not a number', async () => {
    const first = new FakeProvider('first', [failed('failover', 'BUSY', true)]);
    const sendfn = client([first, new FakeProvider('second')], { options: { retryAttempts: Number.NaN } });
    await expect(sendfn.email(message)).resolves.toMatchObject({ provider: 'second' });
    expect(first.requests).toHaveLength(1);
  });

  it('gives the retries of a message without a key one key, where the provider supports keys', async () => {
    const keyless = new FakeProvider('keyless', [failed('failover', 'BUSY', true)], false);
    const second = new FakeProvider('second', [failed('uncertain', 'LOST', true)]);
    await rejection(client([keyless, second]).email(message));
    const { id } = await onlyTransaction();
    expect(keyless.requests.map(({ idempotencyKey }) => idempotencyKey)).toEqual([undefined, undefined, undefined]);
    expect(second.requests.map(({ idempotencyKey }) => idempotencyKey)).toEqual([id, id, id]);
  });

  it('checks addresses, size and suppression once, before the first provider', async () => {
    const [first, second] = [new FakeProvider('first', [failed('failover')]), new FakeProvider('second')];
    second.capabilities.maxRecipientsPerEmail = 1;
    const sendfn = client([first, second]);
    const isSuppressed = vi.spyOn(SendfnDatabaseAdapter.prototype, 'isEmailSuppressed');
    await sendfn.email({ ...message, to: ['ada@example.com', 'bob@example.com'] });
    expect(isSuppressed).toHaveBeenCalledTimes(2);
    isSuppressed.mockRestore();
    expect(first.validateEmail).toHaveBeenCalled();
    expect(second.validateEmail).not.toHaveBeenCalled();
    await expect(sendfn.email({ ...message, to: ['a@example.com', 'b@example.com', 'c@example.com'] }))
      .rejects.toMatchObject({ code: 'SENDFN_PROVIDER_LIMIT' });
    await sendfn.addToSuppressionList({
      email: 'eve@example.com', reason: 'manual', source: 'test', bounceType: null, metadata: {}, suppressedAt: new Date(),
    });
    await expect(sendfn.email({ ...message, to: 'eve@example.com' })).rejects.toMatchObject({ code: 'SENDFN_SUPPRESSED' });
    expect(first.requests).toHaveLength(1);
  });

  it('does not reach the next provider when the failover cannot be stored', async () => {
    const second = new FakeProvider('second');
    const sendfn = client([new FakeProvider('first', [() => {
      vi.spyOn(database, 'update').mockRejectedValueOnce(new Error('database down'));
      return failed('failover');
    }]), second]);
    const error = await rejection(sendfn.email(message));
    expect(error).toMatchObject({ message: 'database down', attempts: [{ provider: 'first', outcome: 'failover' }] });
    expect(second.requests).toHaveLength(0);
    expect(await onlyTransaction()).toMatchObject({ status: 'failed', provider: 'first' });
  });

  it.each<[string, (sendfn: ReturnType<typeof client>) => Promise<unknown>]>([
    ['send', (sendfn) => sendfn.email(message)],
    ['bulk send', (sendfn) => sendfn.bulkEmail([message, message])],
  ])('stores the result of a running %s before closing every provider and the database', async (_label, start) => {
    const [first, second] = [new FakeProvider('first', [failed('failover')]), new FakeProvider('second')];
    const sendfn = client([first, second], { options: { bulkConcurrency: 1 } });
    const update = vi.spyOn(database, 'update');
    const closeDatabase = vi.spyOn(database, 'close');
    const sending = start(sendfn);
    await sendfn.close();
    const sent = [await sending].flat();
    for (const transaction of sent) expect(transaction).toMatchObject({ status: 'sent', provider: 'second' });
    expect(second.requests).toHaveLength(sent.length);
    for (const { close } of [first, second]) {
      expect(close).toHaveBeenCalledOnce();
      expect(close.mock.invocationCallOrder[0]).toBeGreaterThan(update.mock.invocationCallOrder.at(-1)!);
    }
    expect(closeDatabase).toHaveBeenCalledOnce();
  });

  it('reports the sending provider through the delivery provider', async () => {
    const delivery = createSendFnDeliveryProvider(client([new FakeProvider('first', [failed('failover')]), new FakeProvider('second')]));
    await expect(delivery.send({ channel: 'email', to: 'ada@example.com', subject: 'Hi', text: 'Hi' }))
      .resolves.toMatchObject({ sent: true, metadata: { provider: 'second', providerMessageId: 'second-message' } });
  });
});

describe('idempotency keys with emailProviders', () => {
  /** Starts a send that never ends, as when its process stops, and makes it old enough to be taken up again. */
  async function interrupted(providers: EmailProvider[]) {
    const last = providers.at(-1) as FakeProvider;
    void client(providers).email(keyed);
    await vi.waitFor(() => expect(last.requests).toHaveLength(1));
    const { id } = await onlyTransaction();
    await stored.update({
      model: 'email_transactions', where: [{ field: 'id', operator: 'eq', value: id }],
      data: { updatedAt: new Date(Date.now() - TEN_MINUTES) },
    });
    return id;
  }

  const backupRunning = () => interrupted([new FakeProvider('first', [failed('failover')]), new FakeProvider('second', [hang])]);

  it('replays the stored provider and attempts', async () => {
    const [first, second] = [new FakeProvider('first', [failed('failover')]), new FakeProvider('second')];
    const sent = await client([first, second]).email(keyed);
    const replay = await client([first, second]).email(keyed);
    expect(replay).toMatchObject({ id: sent.id, provider: 'second', attempts: sent.attempts });
    expect(replay.attempts).toHaveLength(2);
    expect([first.requests.length, second.requests.length]).toEqual([1, 1]);
  });

  it('sends once for two calls at the same time', async () => {
    const provider = new FakeProvider('first');
    const sendfn = client([provider, new FakeProvider('second')]);
    await Promise.all([sendfn.email(keyed), sendfn.email(keyed)]);
    expect(provider.requests).toHaveLength(1);
  });

  it('takes up a send that only the first provider can have made, with the same key', async () => {
    const id = await interrupted([new FakeProvider('first', [hang])]);
    const first = new FakeProvider('first');
    await expect(client([first, new FakeProvider('second')]).email(keyed)).resolves.toMatchObject({ id, status: 'sent', provider: 'first' });
    expect(first.requests).toMatchObject([{ idempotencyKey: id }]);
  });

  it.each([
    [22, false, 1],
    [23, false, 0],
    [23, true, 1],
  ])('after %i hours, with failoverOnUncertain %s, asks the first provider again %i times', async (hours, failoverOnUncertain, requests) => {
    const id = await interrupted([new FakeProvider('first', [hang])]);
    await stored.update({
      model: 'email_transactions', where: [{ field: 'id', operator: 'eq', value: id }],
      data: { createdAt: new Date(Date.now() - hours * 60 * 60 * 1000) },
    });
    const first = new FakeProvider('first');
    const sending = client([first, new FakeProvider('second')], { failoverOnUncertain }).email(keyed);
    if (requests) await expect(sending).resolves.toMatchObject({ id, status: 'sent' });
    else expect(await rejection(sending)).toMatchObject({ code: 'SENDFN_AMBIGUOUS_PENDING' });
    expect(first.requests).toHaveLength(requests);
  });

  it.each<[string, (provider: FakeProvider) => void]>([
    ['refuses the repeat', () => {}],
    ['cannot be initialized', (provider) => provider.initialize.mockRejectedValue(new Error('not connected'))],
  ])('does not fail over when the first provider may have sent before and now %s', async (_label, prepare) => {
    await interrupted([new FakeProvider('first', [hang])]);
    const [first, second] = [new FakeProvider('first', [failed('failover')]), new FakeProvider('second')];
    prepare(first);
    const error = await rejection(client([first, second]).email(keyed));
    expect(error).toMatchObject({ retryable: false, attempts: [{ provider: 'first', outcome: 'uncertain' }] });
    expect(second.requests).toHaveLength(0);
  });

  it('ends as unclear, with an error, when the backup may have sent', async () => {
    await backupRunning();
    const [first, second] = [new FakeProvider('first'), new FakeProvider('second')];
    const sendfn = client([first, second]);
    const error = await rejection(sendfn.email(keyed));
    expect(error).toMatchObject({
      code: 'SENDFN_AMBIGUOUS_PENDING', retryable: false,
      attempts: [{ provider: 'first', outcome: 'failover' }, { provider: 'second', outcome: 'uncertain' }],
    });
    const unclear = { status: 'failed', provider: 'second', metadata: { idempotencyState: 'ambiguous' } };
    expect(await onlyTransaction()).toMatchObject(unclear);
    await expect(sendfn.email(keyed)).resolves.toMatchObject(unclear);
    expect([first.requests.length, second.requests.length]).toEqual([0, 0]);
  });

  it('takes that send up again when opted in, and keeps what was tried before', async () => {
    const id = await backupRunning();
    const first = new FakeProvider('first');
    const sendfn = client([first, new FakeProvider('second')], { failoverOnUncertain: true });
    await expect(sendfn.email(keyed)).resolves.toMatchObject({
      id, status: 'sent', provider: 'first',
      attempts: [{ provider: 'first', outcome: 'failover' }, { provider: 'second', outcome: 'uncertain' }, { provider: 'first', outcome: 'sent' }],
    });
    expect(first.requests).toHaveLength(1);
  });

  it('stays unclear without the opt-in after an opted-in repeat was interrupted too', async () => {
    const id = await backupRunning();
    const repeat = new FakeProvider('first', [hang]);
    void client([repeat, new FakeProvider('second')], { failoverOnUncertain: true }).email(keyed);
    await vi.waitFor(() => expect(repeat.requests).toHaveLength(1));
    await stored.update({
      model: 'email_transactions', where: [{ field: 'id', operator: 'eq', value: id }],
      data: { updatedAt: new Date(Date.now() - TEN_MINUTES) },
    });
    const first = new FakeProvider('first');
    expect(await rejection(client([first, new FakeProvider('second')]).email(keyed))).toMatchObject({ code: 'SENDFN_AMBIGUOUS_PENDING' });
    expect(first.requests).toHaveLength(0);
  });

  it('marks a stale send ambiguous, as with one provider, when a listed provider has no key support', async () => {
    await interrupted([new FakeProvider('first', [hang])]);
    const [first, second] = [new FakeProvider('first'), new FakeProvider('second', [], false)];
    await expect(client([first, second]).email(keyed)).resolves.toMatchObject({
      status: 'failed', metadata: { failureCode: 'SENDFN_AMBIGUOUS_PENDING' },
    });
    expect([first.requests.length, second.requests.length]).toEqual([0, 0]);
  });

  it('is unclear when the providers were changed since the send began', async () => {
    await interrupted([new FakeProvider('old', [hang])]);
    const first = new FakeProvider('first');
    await rejection(client([first, new FakeProvider('old')]).email(keyed));
    expect(first.requests).toHaveLength(0);
  });

  it('is unclear for a single emailProvider too when the backup of an earlier list may have sent', async () => {
    await backupRunning();
    const only = new FakeProvider('first');
    const sendfn = createSendFn({ database, emailProvider: only, email: { fromEmail: 'hello@example.com' } });
    expect(await rejection(sendfn.email(keyed))).toMatchObject({ code: 'SENDFN_AMBIGUOUS_PENDING' });
    expect(only.requests).toHaveLength(0);
  });

  it('is unclear when a stored attempt does not match the provider of the send', async () => {
    const id = await interrupted([new FakeProvider('first', [hang])]);
    await stored.update({ model: 'email_transactions', where: [{ field: 'id', operator: 'eq', value: id }], data: { provider: 'old' } });
    const first = new FakeProvider('first');
    expect(await rejection(client([first, new FakeProvider('second')]).email(keyed))).toMatchObject({ code: 'SENDFN_AMBIGUOUS_PENDING' });
    expect(first.requests).toHaveLength(0);
  });

  it('does not fail over when storing the failover ended after another call may have taken the send up', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const second = new FakeProvider('second');
    const first = new FakeProvider('first', [() => {
      const update = database.update.bind(database);
      vi.spyOn(database, 'update').mockImplementationOnce(async (params) => {
        vi.setSystemTime(Date.now() + TEN_MINUTES);
        return update(params);
      });
      return failed('failover');
    }]);
    const error = await rejection(client([first, second]).email(keyed));
    expect(error).toMatchObject({
      code: 'SENDFN_AMBIGUOUS_PENDING', attempts: [{ provider: 'first', outcome: 'uncertain', errorCode: 'TEST_FAILURE' }],
    });
    expect(second.requests).toHaveLength(0);
  });

  it('does not fail over once another call may have taken the send up', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const second = new FakeProvider('second');
    const first = new FakeProvider('first', [() => {
      vi.setSystemTime(Date.now() + TEN_MINUTES);
      return failed('failover');
    }]);
    const error = await rejection(client([first, second]).email(keyed));
    expect(error.attempts).toEqual([{ provider: 'first', outcome: 'uncertain', errorCode: 'TEST_FAILURE' }]);
    expect(second.requests).toHaveLength(0);
  });
});

describe('AWS SES failure classes', () => {
  const config = { accessKeyId: 'test', secretAccessKey: 'test', region: 'us-east-1' };
  const answer = (name: string, httpStatusCode: number) =>
    Object.assign(new Error('refused'), { name, $metadata: { httpStatusCode } });
  const modelled = { message: 'refused', $metadata: { httpStatusCode: 400 } };
  const connection = (fields: object) => Object.assign(new Error('connection failed'), fields);

  function adapter(send: () => unknown) {
    const ses = new AwsSesAdapter(config);
    Object.assign(ses, { sesClient: { send: async () => send(), destroy() {} } });
    return ses;
  }

  it.each<[string, unknown, string]>([
    ['rejected credentials', answer('InvalidClientTokenId', 403), 'failover'],
    ['a rejected signature', answer('SignatureDoesNotMatch', 403), 'failover'],
    ['missing permission', answer('AccessDenied', 403), 'failover'],
    ['credentials that cannot be loaded', connection({ name: 'CredentialsProviderError' }), 'failover'],
    ['throttling', answer('Throttling', 400), 'failover'],
    ['a throttling exception', answer('ThrottlingException', 400), 'failover'],
    ['too many requests', answer('TooManyRequestsException', 429), 'failover'],
    ['HTTP 429', answer('SlowDown', 429), 'failover'],
    ['a quota', new LimitExceededException(modelled), 'failover'],
    ['an unavailable service', answer('ServiceUnavailable', 503), 'uncertain'],
    ['a server error named as throttling', answer('ThrottlingException', 503), 'uncertain'],
    ['an internal failure', answer('InternalFailure', 500), 'uncertain'],
    ['a gateway error', answer('Unknown', 502), 'uncertain'],
    ['a refused connection', connection({ code: 'ECONNREFUSED', syscall: 'connect' }), 'failover'],
    ['failed DNS', connection({ code: 'ENOTFOUND' }), 'failover'],
    ['a connect timeout', connection({ code: 'ETIMEDOUT', syscall: 'connect' }), 'failover'],
    ['a read timeout', connection({ code: 'ETIMEDOUT', syscall: 'read' }), 'uncertain'],
    ['a reset connection', connection({ code: 'ECONNRESET' }), 'uncertain'],
    ['an unrecognisable error', new Error('lost'), 'uncertain'],
    ['an unreadable error', Object.defineProperty(new Error('lost'), '$metadata', { get() { throw new Error('unreadable'); } }), 'uncertain'],
    ['a rejected message', new MessageRejected(modelled), 'never'],
    ['an unverified domain', new MailFromDomainNotVerifiedException(modelled), 'never'],
    ['any other 4xx', answer('InvalidParameterValue', 400), 'never'],
  ])('classes %s', async (_label, thrown, failureClass) => {
    const { error } = await adapter(() => { throw thrown; }).sendEmail({ from: 'a@example.com', ...message, to: ['b@example.com'] });
    expect(error?.failureClass).toBe(failureClass);
  });

  it('classes an aborted send and a missing receipt as uncertain, and an unwritable message as never', async () => {
    const request = { from: 'a@example.com', to: ['b@example.com'], subject: 'Hi', text: 'Hi' };
    const controller = new AbortController();
    const aborted = adapter(() => { controller.abort(); throw new Error('aborted'); });
    expect((await aborted.sendEmail(request, { signal: controller.signal })).error?.failureClass).toBe('uncertain');
    expect((await adapter(() => ({})).sendEmail(request)).error?.failureClass).toBe('uncertain');
    const refused = await adapter(() => ({ MessageId: 'sent' })).sendEmail({ ...request, headers: { 'Bad Name': 'x' } });
    expect(refused.error?.failureClass).toBe('never');
  });

  it('sends no second mail after an SES server error, unless the app opted in', async () => {
    const ses = () => adapter(() => { throw answer('ServiceUnavailable', 503); });
    const second = new FakeProvider('second');
    const error = await rejection(client([ses(), second]).email(message));
    expect(error.attempts).toMatchObject([{ provider: 'aws-ses', outcome: 'uncertain' }]);
    expect(second.requests).toHaveLength(0);
    await expect(client([ses(), second], { failoverOnUncertain: true }).email(message)).resolves.toMatchObject({
      provider: 'second', attempts: [{ provider: 'aws-ses', outcome: 'uncertain' }, { provider: 'second', outcome: 'sent' }],
    });
  });

  it('matches an SES bounce to a message SES sent as the fallback', async () => {
    const ses = adapter(() => ({ MessageId: 'ses-message' }));
    const sendfn = client([new FakeProvider('first', [failed('failover')]), ses]);
    const sent = await sendfn.email(message);
    expect(sent).toMatchObject({ provider: 'aws-ses', providerMessageId: 'ses-message' });
    const db = new SendfnDatabaseAdapter(stored);
    const webhook = new AwsSesWebhookHandler(db, new SuppressionManager(db, { enabled: true }), {
      verifier: { verify: async () => true } as never,
    });
    const bounce = { bounceType: 'Permanent', bouncedRecipients: [{ emailAddress: message.to }] };
    await expect(webhook.handleSnsNotification({
      Type: 'Notification', Message: JSON.stringify({ notificationType: 'Bounce', mail: { messageId: 'ses-message', timestamp: new Date().toISOString() }, bounce }),
    })).resolves.toMatchObject({ matchedTransactions: 1, orphanEvents: 0 });
    expect(await onlyTransaction()).toMatchObject({ id: sent.id, status: 'bounced', provider: 'aws-ses' });
  });
});
