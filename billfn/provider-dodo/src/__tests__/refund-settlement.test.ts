import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { memoryAdapter } from '@superfunctions/db/testing';
import { createBillFn, type BillFnRefund } from '@billfn/core';
import { createDodoProvider } from '../index.js';

// BF-06: a Dodo refund webhook settles the refund BillFn recorded, whatever the first answer to the refund said.

const webhookSecretBytes = Buffer.from('dodo-refund-settlement-webhook-secret');
const webhookSecret = `whsec_${webhookSecretBytes.toString('base64')}`;

const lifetimePrice = {
  priceId: 'price_nucleus_lifetime',
  provider: 'dodo' as const,
  providerProductId: 'pdt_nucleus_lifetime',
  currency: 'USD',
  amount: 9900,
  kind: 'one_time' as const
};

type RefundAnswer = () => Promise<Response>;

/** A Dodo API double holding one one-time payment; `answerRefund` decides how `POST /refunds` answers. */
function createDodoApi(answerRefund: RefundAnswer) {
  let payment: Record<string, unknown> | null = null;
  const refundPosts: unknown[] = [];
  const reads = { fail: false };
  /** Refunds `GET /refunds/{id}` reads, by id. */
  const storedRefunds: Record<string, Record<string, unknown>> = {};
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (init?.method === 'POST' && path === '/checkouts') {
      const [item] = body.product_cart as Array<{ product_id: string }>;
      payment = {
        payment_id: 'pay_dodo_lifetime',
        status: 'succeeded',
        checkout_session_id: 'cks_dodo_lifetime',
        subscription_id: null,
        subscription_ids: [],
        product_cart: [{ product_id: item!.product_id, quantity: 1 }],
        currency: 'USD',
        total_amount: lifetimePrice.amount,
        refunds: [],
        disputes: [],
        metadata: body.metadata
      };
      return Response.json({ session_id: 'cks_dodo_lifetime', checkout_url: 'https://test.checkout.dodopayments.com/cks_dodo_lifetime' });
    }
    if (path === '/checkouts/cks_dodo_lifetime' && payment) {
      return Response.json({ id: 'cks_dodo_lifetime', created_at: '2026-11-10T00:00:00Z', payment_id: 'pay_dodo_lifetime', payment_status: 'succeeded' });
    }
    if (path === '/payments/pay_dodo_lifetime/line-items' && payment) {
      return Response.json({
        currency: 'USD',
        partial_refund_allowed: true,
        items: [{ items_id: lifetimePrice.providerProductId, amount: lifetimePrice.amount, refundable_amount: lifetimePrice.amount }]
      });
    }
    if (path === '/payments/pay_dodo_lifetime' && payment) {
      if (reads.fail) {
        throw new TypeError('fetch failed: connection refused');
      }
      return Response.json(payment);
    }
    if (init?.method === 'GET' && path.startsWith('/refunds/') && storedRefunds[path.slice('/refunds/'.length)]) {
      return Response.json(storedRefunds[path.slice('/refunds/'.length)]);
    }
    if (init?.method === 'POST' && path === '/refunds' && payment) {
      refundPosts.push(body);
      return answerRefund();
    }
    return Response.json({ message: 'not found' }, { status: 404 });
  }) as typeof fetch;
  /** Lists a refund on the payment, as Dodo does once it created the refund. */
  const listRefund = (refund: Record<string, unknown>) => {
    (payment!.refunds as unknown[]).push(refund);
  };
  return { fetchMock, refundPosts, reads, listRefund, storedRefunds };
}

/** The metadata the adapter sent with the first refund request, which Dodo returns in that refund's webhooks. */
function sentMetadata(env: { api: { refundPosts: unknown[] } }) {
  return (env.api.refundPosts[0] as { metadata?: Record<string, unknown> }).metadata;
}

/** A Dodo webhook delivery signed as Standard Webhooks specifies. */
function dodoWebhook(id: string, payload: unknown) {
  const rawBody = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', webhookSecretBytes).update(`${id}.${timestamp}.${rawBody}`).digest('base64');
  return {
    provider: 'dodo' as const,
    rawBody,
    headers: new Headers({ 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': `v1,${signature}` })
  };
}

/** A refund webhook Dodo signed at `timestamp`: by default now, after the refund it reports was sent. */
const refundWebhook = (
  type: 'refund.succeeded' | 'refund.failed',
  data: Record<string, unknown>,
  timestamp: string | null = new Date().toISOString()
) => ({
  business_id: 'bus_test',
  type,
  ...(timestamp ? { timestamp } : {}),
  data: { payload_type: 'Refund', payment_id: 'pay_dodo_lifetime', is_partial: false, ...data }
});

async function purchased(answerRefund: RefundAnswer) {
  const db = memoryAdapter({ debug: false });
  const api = createDodoApi(answerRefund);
  const provider = createDodoProvider({ apiKey: 'test-key', fetch: api.fetchMock, webhookSecret });
  const refundCharge = vi.spyOn(provider, 'refundCharge');
  const billfn = createBillFn({
    db,
    catalog: {
      plans: [{ productKey: 'nucleus', planKey: 'nucleus', displayName: 'Nucleus', features: {}, limits: {}, prices: [lifetimePrice] }]
    },
    providers: { dodo: provider }
  });
  const subject = { principalId: 'user_1' };
  const created = await billfn.createCheckout({ subject, planKey: 'nucleus', provider: 'dodo', priceId: lifetimePrice.priceId });
  if (!created.ok) {
    throw new Error('expected a checkout');
  }
  const verified = await billfn.verifyCheckout({ subject, checkoutSessionId: created.data.checkoutSession.checkoutSessionId });
  if (!verified.ok) {
    throw new Error('expected a verified checkout');
  }
  const refunds = () => db.findMany<BillFnRefund>({ model: 'refunds', where: [], namespace: 'billfn' });
  return { billfn, subject, api, refunds, db, refundCharge };
}

// The standalone adapter check may use a published core that still expects the legacy result.
function acceptedRefundState(env: Awaited<ReturnType<typeof purchased>>) {
  return env.refundCharge.mock.calls.at(-1)?.[0].acceptsPendingResult
    ? { status: 'pending', operationStatus: 'unknown' }
    : { status: 'succeeded', operationStatus: 'applied' };
}

describe('Dodo refund settlement', () => {
  it('keeps a refund whose request failed in transit pending, answers its retry without a second refund, and settles it from refund.succeeded', async () => {
    const env = await purchased(async () => {
      throw new TypeError('fetch failed: connection reset');
    });

    await expect(env.billfn.refundCharge({ subject: env.subject, idempotencyKey: 'support-ticket-7' })).rejects.toBeDefined();
    expect((await env.refunds())[0]).toMatchObject({ status: 'pending', operationStatus: 'unknown', providerChargeId: 'pay_dodo_lifetime' });

    const retried = await env.billfn.refundCharge({ subject: env.subject, idempotencyKey: 'support-ticket-7' });
    expect(retried.ok && retried.data.refund.status).toBe('pending');
    expect(env.api.refundPosts).toHaveLength(1);

    const handled = await env.billfn.handleWebhook(
      dodoWebhook('msg_refund_ok', refundWebhook('refund.succeeded', { refund_id: 'ref_dodo_1', status: 'succeeded', metadata: sentMetadata(env) }))
    );
    expect(handled.ok).toBe(true);

    const [settled] = await env.refunds();
    expect(settled).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_dodo_1' });
    // The webhook also revoked the purchase; naming it, a second full refund is refused before Dodo is asked.
    await expect(
      env.billfn.refundCharge({ subject: env.subject, subscriptionId: settled!.subscriptionId })
    ).rejects.toMatchObject({ code: 'BILLFN_CONFLICT' });
    expect(env.api.refundPosts).toHaveLength(1);
  });

  it('names the BillFn refund in the refund metadata it sends, and settles it by the refund.succeeded that carries it back', async () => {
    const env = await purchased(async () => {
      throw new TypeError('fetch failed: connection reset');
    });
    await expect(env.billfn.refundCharge({ subject: env.subject })).rejects.toBeDefined();
    const [pending] = await env.refunds();
    const [body] = env.api.refundPosts as Array<{ metadata?: Record<string, unknown> }>;
    expect(body?.metadata).toEqual({ billfn_refund_id: pending!.id, billfn_billing_account_id: pending!.billingAccountId });

    // An amount no remainder explains: only the metadata names the refund.
    const handled = await env.billfn.handleWebhook(
      dodoWebhook(
        'msg_refund_marked',
        refundWebhook('refund.succeeded', { refund_id: 'ref_dodo_marked', status: 'succeeded', amount: 1234, metadata: body!.metadata })
      )
    );
    expect(handled.ok).toBe(true);

    expect((await env.refunds())[0]).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_dodo_marked' });
    expect(env.api.refundPosts).toHaveLength(1);
  });

  it('keeps the payment total read before a partial refund whose answer was lost, refusing a full refund once partials cover it', async () => {
    const env = await purchased(async () => {
      throw new TypeError('fetch failed: connection reset');
    });

    await expect(
      env.billfn.refundCharge({ subject: env.subject, mode: 'custom', amount: lifetimePrice.amount, idempotencyKey: 'whole-amount' })
    ).rejects.toBeDefined();
    const [pending] = await env.refunds();
    expect(pending).toMatchObject({ status: 'pending', operationStatus: 'unknown', amount: lifetimePrice.amount });
    // Partial refunds that may cover the payment refuse a full refund already, before any settlement.
    await expect(env.billfn.refundCharge({ subject: env.subject })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'partial_refunds_cover_charge' }
    });

    env.api.listRefund({ refund_id: 'ref_dodo_whole', amount: lifetimePrice.amount, currency: 'USD', status: 'succeeded', is_partial: true });
    const handled = await env.billfn.handleWebhook(
      dodoWebhook(
        'msg_partial_ok',
        refundWebhook('refund.succeeded', {
          refund_id: 'ref_dodo_whole',
          status: 'succeeded',
          amount: lifetimePrice.amount,
          is_partial: true,
          metadata: sentMetadata(env)
        })
      )
    );
    expect(handled.ok).toBe(true);
    expect((await env.refunds())[0]).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_dodo_whole' });
    await expect(env.billfn.refundCharge({ subject: env.subject, subscriptionId: pending!.subscriptionId })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'partial_refunds_cover_charge' }
    });
    expect(env.api.refundPosts).toHaveLength(1);
  });

  it('moves a refund Dodo accepted as pending to failed on its refund.failed webhook', async () => {
    const env = await purchased(async () =>
      Response.json({ refund_id: 'ref_dodo_2', payment_id: 'pay_dodo_lifetime', status: 'pending', is_partial: false })
    );
    const refunded = await env.billfn.refundCharge({ subject: env.subject });
    expect(refunded.ok && refunded.data.refund.providerRefundId).toBe('ref_dodo_2');

    await env.billfn.handleWebhook(
      dodoWebhook('msg_refund_failed', refundWebhook('refund.failed', { refund_id: 'ref_dodo_2', status: 'failed', amount: lifetimePrice.amount }))
    );

    expect((await env.refunds())[0]).toMatchObject({ status: 'failed', providerRefundId: 'ref_dodo_2' });
    // The failed refund no longer holds the charge.
    const again = await env.billfn.refundCharge({ subject: env.subject });
    expect(again.ok).toBe(true);
    expect(env.api.refundPosts).toHaveLength(2);
  });

  it('reads the settlement from refund webhooks only, and none from a payload whose status contradicts its type', async () => {
    const provider = createDodoProvider({ apiKey: 'test-key', fetch: vi.fn() as unknown as typeof fetch, webhookSecret });
    const parse = async (id: string, payload: unknown) => (await provider.parseWebhook!(dodoWebhook(id, payload)))[0];

    expect(
      (await parse('msg_1', refundWebhook('refund.failed', { refund_id: 'ref_a', status: 'failed', amount: 9900 }, '2026-11-30T00:00:00Z')))
        ?.refund
    ).toEqual({
      providerRefundId: 'ref_a',
      outcome: 'failed',
      amount: 9900,
      partial: false,
      // The signed event time orders the refund's settlements.
      occurredAt: '2026-11-30T00:00:00Z'
    });
    // Without an event time the settlement is undated: neither the refund record's creation time nor the read time
    // dates it.
    const undated = (
      await parse(
        'msg_1b',
        refundWebhook('refund.failed', { refund_id: 'ref_c', status: 'failed', created_at: '2026-11-29T08:00:00Z' }, null)
      )
    )?.refund;
    expect(undated).toMatchObject({ providerRefundId: 'ref_c', outcome: 'failed' });
    expect(undated).not.toHaveProperty('occurredAt');
    const metadata = { billfn_refund_id: 'rfd_1', billfn_billing_account_id: 'acct_1' };
    expect((await parse('msg_1c', refundWebhook('refund.failed', { refund_id: 'ref_d', metadata })))?.refund).toMatchObject({
      billfnRefundId: 'rfd_1',
      billfnBillingAccountId: 'acct_1'
    });
    // Only a string names a BillFn refund.
    const unnamed = (
      await parse('msg_1d', refundWebhook('refund.failed', { refund_id: 'ref_e', metadata: { billfn_refund_id: 7 } }))
    )?.refund;
    expect(unnamed).toMatchObject({ providerRefundId: 'ref_e' });
    expect(unnamed).not.toHaveProperty('billfnRefundId');
    expect((await parse('msg_2', refundWebhook('refund.succeeded', { refund_id: 'ref_b', status: 'failed' })))?.refund).toBeUndefined();
    expect(
      (await parse('msg_3', {
        business_id: 'bus_test',
        type: 'dispute.opened',
        timestamp: '2026-11-30T00:00:00Z',
        data: { payload_type: 'Dispute', payment_id: 'pay_dodo_lifetime', dispute_id: 'dsp_1' }
      }))?.refund
    ).toBeUndefined();
  });

  it('keeps a refund pending when Dodo answers its request with a 5xx, answers its retry without a second refund, and settles it', async () => {
    const env = await purchased(async () => Response.json({ message: 'upstream timed out' }, { status: 504 }));

    await expect(env.billfn.refundCharge({ subject: env.subject, idempotencyKey: 'gateway-504' })).rejects.toMatchObject({
      code: 'BILLFN_PROVIDER_ERROR',
      details: { status: 504, refundDispatch: 'unknown' }
    });
    expect((await env.refunds())[0]).toMatchObject({ status: 'pending', operationStatus: 'unknown' });
    const retried = await env.billfn.refundCharge({ subject: env.subject, idempotencyKey: 'gateway-504' });
    expect(retried.ok && retried.data.refund.status).toBe('pending');
    // The pending refund still holds the charge.
    await expect(env.billfn.refundCharge({ subject: env.subject })).rejects.toMatchObject({ code: 'BILLFN_CONFLICT' });
    expect(env.api.refundPosts).toHaveLength(1);

    // A refund event without the metadata the request sent is another refund's, never this one's.
    await env.billfn.handleWebhook(
      dodoWebhook('msg_refund_504_other', refundWebhook('refund.succeeded', { refund_id: 'ref_dodo_other', status: 'succeeded', amount: 9900 }))
    );
    expect((await env.refunds())[0]).toMatchObject({ status: 'pending', operationStatus: 'unknown' });
    expect((await env.refunds())[0]!.providerRefundId).toBeUndefined();
    await env.billfn.handleWebhook(
      dodoWebhook(
        'msg_refund_504_ok',
        refundWebhook('refund.succeeded', { refund_id: 'ref_dodo_504', status: 'succeeded', amount: 9900, metadata: sentMetadata(env) })
      )
    );
    expect((await env.refunds())[0]).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_dodo_504' });
  });

  it('fails a refund Dodo refuses with a 4xx, and one whose payment read failed before anything was sent', async () => {
    const refused = await purchased(async () => Response.json({ message: 'payment not refundable' }, { status: 422 }));
    const rejection = await refused.billfn.refundCharge({ subject: refused.subject, idempotencyKey: 'refused' }).catch((error) => error);
    expect(rejection).toMatchObject({ details: { status: 422, refundDispatch: 'refused' } });
    // Dodo created no refund for a 4xx answer, so the refusal does not say it did.
    expect(rejection.details.providerRefundCreated).toBeUndefined();
    const [refusedRow] = await refused.refunds();
    expect(refusedRow).toMatchObject({ status: 'failed', metadata: { dispatchError: { refundDispatch: 'refused' } } });
    expect((refusedRow?.metadata as { dispatchError?: Record<string, unknown> }).dispatchError?.providerRefundCreated).toBeUndefined();

    const unread = await purchased(async () => Response.json({ refund_id: 'ref_never', status: 'succeeded' }));
    unread.api.reads.fail = true;
    await expect(
      unread.billfn.refundCharge({ subject: unread.subject, mode: 'custom', amount: 1000, idempotencyKey: 'read-failed' })
    ).rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR', details: { refundDispatch: 'not_sent' } });
    expect((await unread.refunds())[0]).toMatchObject({ status: 'failed', metadata: { dispatchError: { refundDispatch: 'not_sent' } } });
    const retried = await unread.billfn.refundCharge({ subject: unread.subject, mode: 'custom', amount: 1000, idempotencyKey: 'read-failed' });
    expect(retried.ok && retried.data.refund.status).toBe('failed');
    expect(unread.api.refundPosts).toHaveLength(0);
  });

  it('marks a refund Dodo answered as failed without an id as one Dodo created', async () => {
    const env = await purchased(async () => Response.json({ payment_id: 'pay_dodo_lifetime', status: 'failed' }));
    await expect(env.billfn.refundCharge({ subject: env.subject })).rejects.toMatchObject({
      code: 'BILLFN_PROVIDER_ERROR',
      details: { status: 'failed', refundDispatch: 'refused', providerRefundCreated: true }
    });
    expect((await env.refunds())[0]).toMatchObject({
      status: 'failed',
      metadata: { dispatchError: { refundDispatch: 'refused', providerRefundCreated: true } }
    });
    expect(env.api.refundPosts).toHaveLength(1);
  });

  it('settles a refund Dodo accepted with an unreadable answer from its refund.failed webhook, which frees the charge', async () => {
    const env = await purchased(async () => new Response('<html>accepted</html>', { status: 200 }));
    const refunded = await env.billfn.refundCharge({ subject: env.subject });
    expect(refunded.ok && refunded.data.refund).toMatchObject(acceptedRefundState(env));
    expect(refunded.ok && refunded.data.refund.providerRefundId).toBeUndefined();

    await env.billfn.handleWebhook(
      dodoWebhook('msg_refund_unread_failed', refundWebhook('refund.failed', {
        refund_id: 'ref_dodo_unread',
        status: 'failed',
        amount: lifetimePrice.amount,
        metadata: sentMetadata(env)
      }))
    );

    expect((await env.refunds())[0]).toMatchObject({ status: 'failed', providerRefundId: 'ref_dodo_unread' });
    const again = await env.billfn.refundCharge({ subject: env.subject });
    expect(again.ok).toBe(true);
    expect(env.api.refundPosts).toHaveLength(2);
  });

  // refund-settlement-unknown-failure-unreachable: the identity gate keeps an unmarked event off a marked refund, and the
  // refund's own refund.failed, which carries back the metadata its request sent, releases the charge.
  it('releases a full refund whose answer was lost by its own refund.failed, after an unmarked one left it held', async () => {
    let posts = 0;
    const env = await purchased(async () => {
      if ((posts += 1) === 1) {
        throw new TypeError('fetch failed: connection reset');
      }
      return Response.json({ refund_id: 'ref_dodo_second', payment_id: 'pay_dodo_lifetime', status: 'pending', is_partial: false });
    });
    await expect(env.billfn.refundCharge({ subject: env.subject })).rejects.toBeDefined();
    expect((await env.refunds())[0]).toMatchObject({ status: 'pending', operationStatus: 'unknown' });

    await env.billfn.handleWebhook(
      dodoWebhook('msg_lost_unmarked', refundWebhook('refund.failed', { refund_id: 'ref_dodo_unmarked', status: 'failed', amount: 9900 }))
    );
    // Fail-closed: nothing names this refund, so it stays pending and keeps the charge.
    expect((await env.refunds())[0]).toMatchObject({ status: 'pending', operationStatus: 'unknown' });
    await expect(env.billfn.refundCharge({ subject: env.subject })).rejects.toMatchObject({ code: 'BILLFN_CONFLICT' });

    await env.billfn.handleWebhook(
      dodoWebhook(
        'msg_lost_marked',
        refundWebhook('refund.failed', { refund_id: 'ref_dodo_lost', status: 'failed', amount: 9900, metadata: sentMetadata(env) })
      )
    );

    expect((await env.refunds())[0]).toMatchObject({ status: 'failed', providerRefundId: 'ref_dodo_lost' });
    const again = await env.billfn.refundCharge({ subject: env.subject });
    expect(again.ok).toBe(true);
    expect(env.api.refundPosts).toHaveLength(2);
  });

  it("keeps the id of a refund Dodo answered as failed, so its late refund.failed does not free a later full refund's charge", async () => {
    let posts = 0;
    const env = await purchased(async () => {
      posts += 1;
      if (posts === 1) {
        return Response.json({ refund_id: 'ref_dodo_refused', payment_id: 'pay_dodo_lifetime', status: 'failed' });
      }
      throw new TypeError('fetch failed: connection reset');
    });
    await expect(env.billfn.refundCharge({ subject: env.subject })).rejects.toMatchObject({ details: { refundDispatch: 'refused' } });
    await expect(env.billfn.refundCharge({ subject: env.subject })).rejects.toMatchObject({ details: { refundDispatch: 'unknown' } });

    const handled = await env.billfn.handleWebhook(
      dodoWebhook('msg_refused_late', refundWebhook('refund.failed', { refund_id: 'ref_dodo_refused', status: 'failed' }))
    );
    expect(handled.ok).toBe(true);

    const rows = await env.refunds();
    expect(rows.find((row) => row.providerRefundId === 'ref_dodo_refused')).toMatchObject({ status: 'failed' });
    expect(rows.find((row) => !row.providerRefundId)).toMatchObject({ status: 'pending', operationStatus: 'unknown' });
    await expect(env.billfn.refundCharge({ subject: env.subject })).rejects.toMatchObject({ code: 'BILLFN_CONFLICT' });
    expect(env.api.refundPosts).toHaveLength(2);
  });
});

describe('Dodo refund reads', () => {
  const readOne = async (refund: Record<string, unknown> | Response, input = { providerRefundId: 'ref_dodo_read', providerChargeId: 'pay_dodo_lifetime' }) => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(init?.method).toBe('GET');
      expect(new URL(String(url)).pathname).toBe('/refunds/ref_dodo_read');
      return refund instanceof Response ? refund : Response.json(refund);
    }) as typeof fetch;
    const provider = createDodoProvider({ apiKey: 'test-key', fetch: fetchMock, webhookSecret });
    return provider.getRefund!(input);
  };

  it.each([
    ['succeeded', 'succeeded'],
    ['failed', 'failed'],
    ['pending', 'pending'],
    ['review', 'pending'],
    [undefined, 'pending']
  ])('reads a refund Dodo reports as %s as %s', async (dodoStatus, status) => {
    await expect(
      readOne({ refund_id: 'ref_dodo_read', payment_id: 'pay_dodo_lifetime', ...(dodoStatus ? { status: dodoStatus } : {}) })
    ).resolves.toMatchObject({ providerRefundId: 'ref_dodo_read', status });
  });

  it('throws for a refund of another payment, another refund, or a failed read', async () => {
    await expect(readOne({ refund_id: 'ref_dodo_read', payment_id: 'pay_other', status: 'failed' })).rejects.toMatchObject({
      code: 'BILLFN_PROVIDER_ERROR'
    });
    await expect(readOne({ refund_id: 'ref_other', payment_id: 'pay_dodo_lifetime', status: 'failed' })).rejects.toMatchObject({
      code: 'BILLFN_PROVIDER_ERROR'
    });
    await expect(readOne(Response.json({ message: 'not found' }, { status: 404 }))).rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR' });
  });

  it('sends a full refund once Dodo reports the refund an earlier release stored as succeeded failed, and refuses while it reports succeeded', async () => {
    const env = await purchased(async () => Response.json({ refund_id: 'ref_dodo_new', payment_id: 'pay_dodo_lifetime', status: 'pending' }));
    const [subscription] = await env.db.findMany<{ id: string; billingAccountId: string }>({ model: 'subscriptions', where: [], namespace: 'billfn' });
    // A row 0.8.x wrote (no dispatchReference) after Dodo accepted the refund; it never followed the refund's settlement.
    await env.db.create({
      model: 'refunds',
      data: {
        id: 'rfd_legacy_full',
        billingAccountId: subscription!.billingAccountId,
        subscriptionId: subscription!.id,
        provider: 'dodo',
        providerChargeId: 'pay_dodo_lifetime',
        providerRefundId: 'ref_dodo_legacy',
        mode: 'full',
        currency: 'USD',
        status: 'succeeded',
        operationStatus: 'applied',
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z'
      },
      namespace: 'billfn'
    });
    env.api.storedRefunds.ref_dodo_legacy = { refund_id: 'ref_dodo_legacy', payment_id: 'pay_dodo_lifetime', status: 'succeeded' };

    await expect(env.billfn.refundCharge({ subject: env.subject })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'charge_fully_refunded' }
    });
    expect(env.api.refundPosts).toHaveLength(0);

    env.api.storedRefunds.ref_dodo_legacy.status = 'failed';
    const sent = await env.billfn.refundCharge({ subject: env.subject });
    expect(sent.ok && sent.data.refund).toMatchObject({
      ...acceptedRefundState(env),
      providerRefundId: 'ref_dodo_new'
    });
    expect(env.api.refundPosts).toHaveLength(1);
    expect((await env.refunds()).find((row) => row.id === 'rfd_legacy_full')).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: { outcome: 'failed', source: 'provider_read' } }
    });
  });
});
