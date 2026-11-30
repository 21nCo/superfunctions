import { describe, expect, it, vi } from 'vitest';
import { memoryAdapter } from '@superfunctions/db/testing';
import { createBillFn, type BillFnRefund } from '@billfn/core';
import { createAppleProvider } from '../index.js';

// BF-06: an Apple REFUND notification settles the refund BillFn recorded when Apple left it to the customer.

function encodePayload(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.signature`;
}

const DAY_MS = 24 * 60 * 60 * 1000;

async function subscribed() {
  let appAccountToken = '';
  const transaction = () => ({
    originalTransactionId: 'orig_refund',
    transactionId: 'txn_refund',
    productId: 'apple.pro.month',
    appAccountToken,
    purchaseDate: Date.now() - DAY_MS,
    expiresDate: Date.now() + 29 * DAY_MS
  });
  const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
    if (new URL(String(url)).pathname === '/inApps/v1/subscriptions/orig_refund') {
      return Response.json({
        data: [
          {
            lastTransactions: [
              {
                status: 1,
                signedTransactionInfo: encodePayload(transaction()),
                signedRenewalInfo: encodePayload({ autoRenewStatus: 1 })
              }
            ]
          }
        ]
      });
    }
    return Response.json({ errorCode: 4040010, errorMessage: 'Transaction id not found.' }, { status: 404 });
  }) as unknown as typeof fetch;
  let notification: Record<string, unknown> = {};
  const db = memoryAdapter({ debug: false });
  const billfn = createBillFn({
    db,
    catalog: {
      plans: [
        {
          productKey: 'nucleus',
          planKey: 'pro',
          displayName: 'Pro',
          features: {},
          limits: {},
          prices: [
            {
              priceId: 'price_apple_pro_month',
              provider: 'apple',
              providerProductId: 'apple.pro.month',
              currency: 'USD',
              amount: 1200,
              kind: 'subscription',
              interval: 'month'
            }
          ]
        }
      ]
    },
    // No Advanced Commerce: Apple refunds through its own support flow.
    providers: {
      apple: createAppleProvider({
        fetch: fetchMock,
        tokenProvider: async () => 'test-storekit-token',
        notificationVerifier: async () => notification
      })
    }
  });
  const subject = { principalId: 'apple_user' };
  const created = await billfn.createCheckout({ subject, planKey: 'pro', provider: 'apple', interval: 'month' });
  if (!created.ok) {
    throw new Error('expected a checkout');
  }
  appAccountToken = String(created.data.checkoutSession.clientAction?.metadata?.appAccountToken);
  const verified = await billfn.verifyCheckout({
    subject,
    checkoutSessionId: created.data.checkoutSession.checkoutSessionId,
    payload: { originalTransactionId: 'orig_refund' }
  });
  if (!verified.ok) {
    throw new Error('expected a verified subscription');
  }
  const deliver = async (notificationUUID: string, notificationType: string) => {
    notification = {
      notificationUUID,
      notificationType,
      signedDate: Date.now(),
      data: {
        environment: 'Production',
        signedTransactionInfo: encodePayload({ ...transaction(), revocationDate: Date.now(), revocationReason: 0 }),
        signedRenewalInfo: encodePayload({ autoRenewStatus: 0 })
      }
    };
    return billfn.handleWebhook({ provider: 'apple', headers: new Headers(), rawBody: JSON.stringify({ signedPayload: 'signed' }) });
  };
  const refunds = () => db.findMany<BillFnRefund>({ model: 'refunds', where: [], namespace: 'billfn' });
  return { billfn, subject, deliver, refunds, verified: verified.data };
}

describe('Apple refund settlement', () => {
  it('settles the refund Apple left to the customer when its REFUND notification arrives', async () => {
    const env = await subscribed();

    const refunded = await env.billfn.refundCharge({ subject: env.subject, idempotencyKey: 'apple-support-1' });
    expect(refunded.ok && refunded.data.refund).toMatchObject({
      status: 'requires_action',
      operationStatus: 'requires_action',
      providerChargeId: 'txn_refund'
    });

    const handled = await env.deliver('notif_refund_1', 'REFUND');
    expect(handled.ok).toBe(true);

    expect(await env.refunds()).toEqual([
      expect.objectContaining({
        status: 'succeeded',
        operationStatus: 'applied',
        metadata: expect.objectContaining({ billfnSettlement: expect.objectContaining({ providerEventId: 'notif_refund_1' }) })
      })
    ]);
    const retried = await env.billfn.refundCharge({ subject: env.subject, idempotencyKey: 'apple-support-1' });
    expect(retried.ok && retried.data.refund.status).toBe('succeeded');
  });
});
