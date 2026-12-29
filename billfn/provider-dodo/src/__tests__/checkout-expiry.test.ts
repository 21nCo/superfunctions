import type { BillFnCreateCheckoutInput } from '@billfn/core';
import { expect, it, vi } from 'vitest';
import { createDodoProvider } from '../index.js';

const minute = 60_000;
const now = '2026-12-24T09:00:00.000Z';
const checkout = {
  checkoutSessionId: 'test-checkout',
  billingAccount: { id: 'test-account', ownerType: 'user', ownerId: 'test-buyer', createdAt: now, updatedAt: now },
  plan: { planKey: 'test-plan', productKey: 'test-product', displayName: 'Test plan', prices: [], features: {}, limits: {} },
  price: {
    priceId: 'test-price', providerProductId: 'test-product', provider: 'dodo', currency: 'USD',
    kind: 'one_time', interval: 'lifetime', amount: 2000
  }
} satisfies BillFnCreateCheckoutInput;

it.each([undefined, 15, 1440])('sets Dodo session expiry only when requested (%s minutes)', async (minutes) => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ session_id: 'test-dodo-session' }));
  const provider = createDodoProvider({ apiKey: 'test-dodo-api-key', fetch });
  const expiry = minutes === undefined ? undefined : {
    ttlMs: minutes * minute,
    expiresAt: new Date(Date.parse(now) + minutes * minute).toISOString()
  };
  await provider.createCheckout!({ ...checkout, expiry });
  const request = fetch.mock.calls[0]?.[1];
  expect(request?.method).toBe('POST');
  const body = JSON.parse(String(request?.body));
  expect(body.session_expires_in_minutes).toBe(minutes);
});
