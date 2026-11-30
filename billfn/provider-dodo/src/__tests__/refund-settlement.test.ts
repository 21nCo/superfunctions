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
        refunds: [],
        disputes: [],
        metadata: body.metadata
      };
      return Response.json({ session_id: 'cks_dodo_lifetime', checkout_url: 'https://test.checkout.dodopayments.com/cks_dodo_lifetime' });
    }
    if (path === '/checkouts/cks_dodo_lifetime' && payment) {
      return Response.json({ id: 'cks_dodo_lifetime', created_at: '2026-11-10T00:00:00Z', payment_id: 'pay_dodo_lifetime', payment_status: 'succeeded' });
    }
    if (path === '/payments/pay_dodo_lifetime' && payment) {
      return Response.json(payment);
    }
    if (init?.method === 'POST' && path === '/refunds' && payment) {
      refundPosts.push(body);
      return answerRefund();
    }
    return Response.json({ message: 'not found' }, { status: 404 });
  }) as typeof fetch;
  return { fetchMock, refundPosts };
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

const refundWebhook = (type: 'refund.succeeded' | 'refund.failed', data: Record<string, unknown>) => ({
  business_id: 'bus_test',
  type,
  timestamp: '2026-11-30T00:00:00Z',
  data: { payload_type: 'Refund', payment_id: 'pay_dodo_lifetime', is_partial: false, ...data }
});

async function purchased(answerRefund: RefundAnswer) {
  const db = memoryAdapter({ debug: false });
  const api = createDodoApi(answerRefund);
  const billfn = createBillFn({
    db,
    catalog: {
      plans: [{ productKey: 'nucleus', planKey: 'nucleus', displayName: 'Nucleus', features: {}, limits: {}, prices: [lifetimePrice] }]
    },
    providers: { dodo: createDodoProvider({ apiKey: 'test-key', fetch: api.fetchMock, webhookSecret }) }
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
  return { billfn, subject, api, refunds };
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
      dodoWebhook('msg_refund_ok', refundWebhook('refund.succeeded', { refund_id: 'ref_dodo_1', status: 'succeeded' }))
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

  it('moves a refund Dodo accepted as pending to failed on its refund.failed webhook', async () => {
    const env = await purchased(async () =>
      Response.json({ refund_id: 'ref_dodo_2', payment_id: 'pay_dodo_lifetime', status: 'pending', is_partial: false })
    );
    const refunded = await env.billfn.refundCharge({ subject: env.subject });
    expect(refunded.ok && refunded.data.refund.providerRefundId).toBe('ref_dodo_2');

    await env.billfn.handleWebhook(
      dodoWebhook('msg_refund_failed', refundWebhook('refund.failed', { refund_id: 'ref_dodo_2', status: 'failed' }))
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

    expect((await parse('msg_1', refundWebhook('refund.failed', { refund_id: 'ref_a', status: 'failed' })))?.refund).toEqual({
      providerRefundId: 'ref_a',
      outcome: 'failed'
    });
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
});
