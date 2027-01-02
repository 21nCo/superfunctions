import { describe, expect, it, vi } from 'vitest';
import { memoryAdapter } from '@superfunctions/db/testing';
import {
  BILLFN_IMPORTED_AT_METADATA_KEY,
  BILLFN_IMPORT_PENDING_METADATA_KEY,
  BILLFN_IMPORT_REPLAY_UNFINISHED_REASON,
  createBillFn,
  createBillFnError
} from '../index.js';
import { resolveDodoOwnershipEvidence } from '../service.js';
import { looseStore } from './loose-store.js';
import type {
  BillFnBillingEvent,
  BillFnCatalog,
  BillFnImportSubscriptionInput,
  BillFnImportSubscriptionRequest,
  BillFnLifecycleEvent,
  BillFnLifecycleEventHandler,
  BillFnParsedWebhookEvent,
  BillFnProviderAdapter,
  BillFnSubscription,
  BillFnUnlinkedWebhookEvent,
  BillFnVerifiedBillingState,
  SubscriptionStatus
} from '../types.js';

const catalog: BillFnCatalog = {
  plans: [
    {
      productKey: 'nucleus',
      planKey: 'nucleus',
      displayName: 'Nucleus',
      features: { memotron: true, pointron: true },
      limits: { storage: 1000 },
      prices: [
        {
          priceId: 'price_nucleus_dodo_month',
          provider: 'dodo',
          providerProductId: 'pdt_nucleus_month',
          currency: 'USD',
          amount: 12,
          kind: 'subscription',
          interval: 'month'
        },
        {
          priceId: 'price_nucleus_dodo_year',
          provider: 'dodo',
          providerProductId: 'pdt_nucleus_year',
          currency: 'USD',
          amount: 120,
          kind: 'subscription',
          interval: 'year'
        }
      ]
    },
    {
      productKey: 'nucleus',
      planKey: 'team',
      displayName: 'Team',
      features: { memotron: true },
      limits: { storage: 5000 },
      prices: [
        {
          priceId: 'price_team_dodo_month',
          provider: 'dodo',
          providerProductId: 'pdt_team_month',
          currency: 'USD',
          amount: 30,
          kind: 'subscription',
          interval: 'month'
        }
      ]
    }
  ]
};

const OPERATOR = { id: 'operator_1', type: 'user', requestId: 'request_1' };
const REPLAY_LEASE_MS = 15 * 60 * 1000;

/**
 * A legacy Dodo subscription created outside BillFn: its record carries no
 * billfn_* metadata. The adapter returns what Dodo's GET /subscriptions/:id does.
 */
function legacyRecord(subscriptionId: string, overrides: Partial<{ productId: string; status: string }> = {}) {
  return {
    subscription_id: subscriptionId,
    product_id: overrides.productId ?? 'pdt_nucleus_year',
    status: overrides.status ?? 'active',
    next_billing_date: '2027-01-01T00:00:00.000Z',
    metadata: { legacy_user_id: 'u_123' }
  };
}

type ProviderOptions = {
  provider?: 'dodo' | 'apple';
  /** A record's `providerProductId` is returned as the adapter's hint, as the Apple adapter sets it. */
  record?: (reference: string) => Record<string, unknown> | null;
  /** Runs inside the provider read, before it returns. */
  duringRead?: (input: BillFnImportSubscriptionInput) => Promise<void>;
};

function createProvider(options: ProviderOptions = {}) {
  const importSubscription = vi.fn(async (input: BillFnImportSubscriptionInput): Promise<BillFnVerifiedBillingState | null> => {
    await options.duringRead?.(input);
    const record = (options.record ?? legacyRecord)(input.providerReference);
    if (!record) {
      return null;
    }
    const status = record.status as SubscriptionStatus;
    return {
      subscriptionStatus: status,
      checkoutStatus: 'succeeded',
      providerSubscriptionId: record.subscription_id as string,
      providerProductId: record.providerProductId as string | undefined,
      currentPeriodEnd: record.next_billing_date as string,
      autoRenew: (record.auto_renew as boolean | undefined) ?? status === 'active',
      raw: record
    };
  });
  const adapter: BillFnProviderAdapter = {
    provider: options.provider ?? 'dodo',
    capabilities: {
      createCheckout: false,
      verifyCheckout: false,
      cancelSubscription: false,
      syncSubscription: false,
      restorePurchases: false,
      webhookIngestion: true,
      importSubscription: true
    },
    importSubscription,
    async parseWebhook(input) {
      return JSON.parse(input.rawBody) as BillFnParsedWebhookEvent[];
    }
  };
  return { adapter, importSubscription };
}

/** A verified Dodo event for a subscription BillFn has not seen, without billfn_* metadata. */
function legacyEvent(eventId: string, subscriptionId: string, status: SubscriptionStatus, occurredAt: string): BillFnParsedWebhookEvent {
  const data = { subscription_id: subscriptionId, product_id: 'pdt_nucleus_year', status };
  return {
    providerEventId: eventId,
    type: `subscription.${status}`,
    signatureVerified: true,
    occurredAt,
    priceId: 'pdt_nucleus_year',
    providerSubscriptionId: subscriptionId,
    billingState: {
      subscriptionStatus: status,
      checkoutStatus: 'succeeded',
      providerSubscriptionId: subscriptionId,
      autoRenew: status === 'active',
      raw: data
    },
    raw: { type: `subscription.${status}`, data }
  };
}

type Db = ReturnType<typeof memoryAdapter>;

/** Enforces the unique (provider, providerSubscriptionId) index the memory adapter does not. */
function withSubscriptionReferenceUniqueness(db: Db): Db {
  let lock: Promise<unknown> = Promise.resolve();
  return {
    ...db,
    async create<T>(params: Parameters<Db['create']>[0]): Promise<T> {
      if (params.model !== 'subscriptions') {
        return db.create<T>(params);
      }
      const run = lock.then(async () => {
        const data = params.data as Partial<BillFnSubscription>;
        const existing = await db.findOne({
          model: 'subscriptions',
          where: [
            { field: 'provider', operator: 'eq', value: data.provider },
            { field: 'providerSubscriptionId', operator: 'eq', value: data.providerSubscriptionId }
          ],
          namespace: params.namespace
        });
        if (existing) {
          throw new Error('duplicate key value violates unique constraint "subscriptions_provider_subscription_idx"');
        }
        return db.create<T>(params);
      });
      lock = run.catch(() => undefined);
      return run;
    }
  } as Db;
}

function setup(
  options: ProviderOptions & { wrapDb?: (db: Db) => Db; catalog?: BillFnCatalog; onEvent?: BillFnLifecycleEventHandler } = {}
) {
  const base = memoryAdapter({ debug: false });
  const unique = withSubscriptionReferenceUniqueness(base);
  const db = options.wrapDb ? options.wrapDb(unique) : unique;
  const clock = { current: new Date('2026-11-10T00:00:00.000Z') };
  const provider = createProvider(options);
  const billfn = createBillFn({
    db,
    catalog: options.catalog ?? catalog,
    providers: { [options.provider ?? 'dodo']: provider.adapter },
    now: () => clock.current,
    onEvent: options.onEvent
  });
  return {
    db,
    billfn,
    clock,
    importSubscription: provider.importSubscription,
    async account(principalId: string) {
      // Recording usage is the existing way a subject's billing account is created.
      await billfn.quotaProvider.recordUsage({ principalId, bytes: 0 });
      return `ba_user_${principalId}`;
    },
    import(input: Partial<BillFnImportSubscriptionRequest> & { billingAccountId: string }) {
      return billfn.services.subscriptions.import({
        provider: options.provider ?? 'dodo',
        providerSubscriptionId: 'sub_legacy',
        planKey: 'nucleus',
        operator: OPERATOR,
        ...input
      });
    },
    deliver(events: BillFnParsedWebhookEvent[]) {
      return billfn.handleWebhook({ provider: 'dodo', rawBody: JSON.stringify(events), headers: new Headers() });
    },
    subscriptions() {
      return db.findMany<BillFnSubscription>({ model: 'subscriptions', where: [], namespace: 'billfn' });
    },
    importEvents() {
      return db.findMany<BillFnBillingEvent>({
        model: 'billingEvents',
        where: [{ field: 'type', operator: 'eq', value: 'billfn.subscription.imported' }],
        namespace: 'billfn'
      });
    },
    unlinked() {
      return db.findMany<BillFnUnlinkedWebhookEvent>({
        model: 'unlinkedWebhookEvents',
        where: [],
        orderBy: [{ field: 'providerEventId', direction: 'asc' }],
        namespace: 'billfn'
      });
    }
  };
}

/**
 * A subscription write that replaces `sub_legacy` on its row with
 * `sub_replacement`, as a plan change does: it records the dropped reference
 * before the write, or (a committed provider mutation that could not record it)
 * saves it pending in that same write.
 */
async function replaceLegacyReference(db: Db, subscriptionId: string, mode: 'recorded' | 'pending') {
  const row = await db.findOne<BillFnSubscription>({
    model: 'subscriptions',
    where: [{ field: 'id', operator: 'eq', value: subscriptionId }],
    namespace: 'billfn'
  });
  if (!row) {
    throw new Error(`no subscription ${subscriptionId}`);
  }
  const at = new Date(Date.parse(row.updatedAt) + 1000).toISOString();
  if (mode === 'recorded') {
    await db.create({
      model: 'replacedProviderReferences',
      data: {
        id: 'rpr_dodo_legacy',
        provider: 'dodo',
        providerReference: 'sub_legacy',
        subscriptionId: row.id,
        billingAccountId: row.billingAccountId,
        replacedAt: at,
        createdAt: at,
        updatedAt: at
      },
      namespace: 'billfn'
    });
  }
  await db.updateMany({
    model: 'subscriptions',
    where: [{ field: 'id', operator: 'eq', value: row.id }],
    data: {
      providerSubscriptionId: 'sub_replacement',
      updatedAt: at,
      ...(mode === 'pending'
        ? { replacedReferencesPending: true, metadata: { ...row.metadata, billfnPendingReplacedReferences: ['sub_legacy'] } }
        : {})
    },
    namespace: 'billfn'
  });
}

/** Fails the first armed subscriptions delete, as a process stopped between an import's create and its cleanup would. */
function interruptFirstSubscriptionDelete(control: { armed: boolean }) {
  return (db: Db): Db =>
    ({
      ...db,
      async deleteMany(params: Parameters<Db['deleteMany']>[0]) {
        if (control.armed && params.model === 'subscriptions') {
          control.armed = false;
          throw new Error('process interrupted');
        }
        return db.deleteMany(params);
      }
    }) as Db;
}

function entitlementsOf(db: Db, billingAccountId: string) {
  return db.findMany({
    model: 'entitlementSnapshots',
    where: [{ field: 'billingAccountId', operator: 'eq', value: billingAccountId }],
    namespace: 'billfn'
  });
}

function billingEventsOf(db: Db, billingAccountId: string) {
  return db.findMany<BillFnBillingEvent>({
    model: 'billingEvents',
    where: [{ field: 'billingAccountId', operator: 'eq', value: billingAccountId }],
    namespace: 'billfn'
  });
}

/**
 * Holds the subscriptions updates whose 1-based call numbers are in `holds`
 * until released: `reached(n)` resolves once call n is held, `release(n)` lets
 * it run (with the where clause it was issued with, so a stale ordered write
 * then loses). Other updates run at once.
 */
function holdSubscriptionUpdates(holds: number[]) {
  let calls = 0;
  const gates = new Map(
    holds.map((call) => {
      let reached!: () => void;
      let release!: () => void;
      const reachedPromise = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const releasePromise = new Promise<void>((resolve) => {
        release = resolve;
      });
      return [call, { reached, release, reachedPromise, releasePromise }] as const;
    })
  );
  const control = {
    armed: false,
    reached: (call: number) => gates.get(call)!.reachedPromise,
    release: (call: number) => gates.get(call)!.release(),
    wrap: (db: Db): Db =>
      ({
        ...db,
        async updateMany(params: Parameters<Db['updateMany']>[0]) {
          if (control.armed && params.model === 'subscriptions') {
            calls += 1;
            const gate = gates.get(calls);
            if (gate) {
              gate.reached();
              await gate.releasePromise;
            }
          }
          return db.updateMany(params);
        }
      }) as Db
  };
  return control;
}

function lifecycleEventsOf(db: Db, billingAccountId: string) {
  return billingEventsOf(db, billingAccountId).then((events) =>
    events.filter((event) => event.type.startsWith('billfn.subscription.') && event.type !== 'billfn.subscription.imported')
  );
}

function unwrap<T>(response: { ok: true; data: T } | { ok: false }): T {
  if (!response.ok) {
    throw new Error('expected an ok envelope');
  }
  return response.data;
}

describe('billfn.services.subscriptions.import', () => {
  it.each([
    ['providerSubscriptionId', 'sub_legacy', 'sub_Legacy'],
    ['providerChargeId', 'pay_legacy', 'pay_Legacy']
  ] as const)('requires exact %s ownership even when the database ignores case', async (field, stored, incoming) => {
    const env = setup();
    const billingAccountId = await env.account('alice');
    const { subscription } = unwrap(await env.import({ billingAccountId }));
    await env.db.updateMany({
      model: 'subscriptions', namespace: 'billfn', where: [{ field: 'id', operator: 'eq', value: subscription.id }],
      data: { providerChargeId: 'pay_legacy' }
    });
    const deps = { db: looseStore(env.db, [field]), namespace: 'billfn', catalog, providers: {} };
    const state = { subscriptionStatus: 'active', checkoutStatus: 'succeeded' } as const;
    const input = { provider: 'dodo' as const, billingAccountId };

    await expect(resolveDodoOwnershipEvidence(deps, { ...input, state: { ...state, [field]: stored } })).resolves.toMatchObject({
      kind: field === 'providerSubscriptionId' ? 'verified_import' : 'existing_owner', subscription: { id: subscription.id }
    });
    await expect(resolveDodoOwnershipEvidence(deps, { ...input, state: { ...state, [field]: incoming } })).resolves.toBeNull();
  });

  it('uses an accepted audited import as ownership evidence for the exact reference and account', async () => {
    const env = setup();
    const billingAccountId = await env.account('alice');
    const otherAccountId = await env.account('bob');
    const state = legacyEvent('evt_import_evidence', 'sub_legacy', 'active', '2026-11-10T00:00:00Z').billingState!;
    const deps = { db: env.db, namespace: 'billfn', catalog, providers: {} };
    const input = { provider: 'dodo' as const, state, billingAccountId };
    await expect(resolveDodoOwnershipEvidence(deps, input)).resolves.toBeNull();

    const { subscription } = unwrap(await env.import({ billingAccountId }));

    await expect(resolveDodoOwnershipEvidence(deps, input)).resolves.toMatchObject({
      kind: 'verified_import', billingAccount: { id: billingAccountId }, subscription: { id: subscription.id }
    });
    await expect(resolveDodoOwnershipEvidence(deps, { ...input, billingAccountId: otherAccountId })).resolves.toBeNull();
    await expect(resolveDodoOwnershipEvidence(deps, { ...input, selection: { planKey: 'nucleus', priceId: 'price_nucleus_dodo_month' } })).resolves.toBeNull();

    await env.db.updateMany({
      model: 'subscriptions', namespace: 'billfn', where: [{ field: 'id', operator: 'eq', value: subscription.id }],
      data: { metadata: { ...subscription.metadata, [BILLFN_IMPORT_PENDING_METADATA_KEY]: true } }
    });
    await expect(resolveDodoOwnershipEvidence(deps, input)).resolves.toBeNull();
  });

  it.each([
    { name: 'the same account', importer: 'alice', pending: false, kind: 'verified_import' },
    { name: 'another account', importer: 'bob', pending: false, kind: null },
    { name: 'the same account, still pending', importer: 'alice', pending: true, kind: null }
  ])('reads the stored owner again when an import binds $name while Dodo confirms the checkout', async ({ importer, pending, kind }) => {
    const env = setup();
    const billingAccountId = await env.account('alice');
    const importAccountId = await env.account(importer);
    const at = '2026-11-10T00:00:00.000Z';
    await env.db.create({ model: 'checkoutSessions', namespace: 'billfn', data: {
      id: 'checkout_alice', checkoutSessionId: 'checkout_alice', billingAccountId, planKey: 'nucleus', priceId: 'price_nucleus_dodo_year',
      provider: 'dodo', providerCheckoutId: 'cks_alice', status: 'requires_action', createdAt: at, updatedAt: at
    } });
    let asked!: () => void;
    let answer!: (confirmed: boolean) => void;
    const verifierAsked = new Promise<void>((resolve) => { asked = resolve; });
    const dodoAnswer = new Promise<boolean>((resolve) => { answer = resolve; });
    const verifyCheckoutBinding = vi.fn(() => {
      asked();
      return dodoAnswer;
    });
    const deps = { db: env.db, namespace: 'billfn', catalog, providers: { dodo: { ...createProvider().adapter, verifyCheckoutBinding } } };
    const { billingState } = legacyEvent('evt_import_race', 'sub_legacy', 'active', at);

    // 1. Nothing is stored, so the resolver asks Dodo. 2. The import binds the subscription. 3. Dodo confirms the checkout.
    const resolving = resolveDodoOwnershipEvidence(deps, {
      provider: 'dodo', state: { ...billingState!, raw: { checkout_session_id: 'cks_alice' } }
    });
    await verifierAsked;
    const { subscription } = unwrap(await env.import({ billingAccountId: importAccountId }));
    expect(subscription.providerChargeId ?? null).toBeNull();
    if (pending) {
      await env.db.updateMany({
        model: 'subscriptions', namespace: 'billfn', where: [{ field: 'id', operator: 'eq', value: subscription.id }],
        data: { metadata: { ...subscription.metadata, [BILLFN_IMPORT_PENDING_METADATA_KEY]: true } }
      });
    }
    answer(true);

    const evidence = await resolving;
    expect(evidence?.kind ?? null).toBe(kind);
    if (kind) expect(evidence).toMatchObject({ billingAccount: { id: billingAccountId }, subscription: { id: subscription.id } });
    expect(verifyCheckoutBinding).toHaveBeenCalledTimes(1);
  });

  it('binds a legacy provider subscription without BillFn metadata, syncs it and records the operator', async () => {
    const env = setup();
    const billingAccountId = await env.account('alice');

    const data = unwrap(await env.import({ billingAccountId, reason: 'TIDY-558 cutover' }));

    expect(env.importSubscription).toHaveBeenCalledWith(
      expect.objectContaining({ providerReference: 'sub_legacy', billingAccount: expect.objectContaining({ id: billingAccountId }) })
    );
    // The product the provider record names selects the plan's price; the state is the provider's.
    expect(data.subscription).toMatchObject({
      billingAccountId,
      planKey: 'nucleus',
      priceId: 'price_nucleus_dodo_year',
      provider: 'dodo',
      providerSubscriptionId: 'sub_legacy',
      status: 'active',
      currentPeriodEnd: '2027-01-01T00:00:00.000Z',
      metadata: expect.objectContaining({ [BILLFN_IMPORTED_AT_METADATA_KEY]: '2026-11-10T00:00:00.000Z' })
    });
    expect(data.entitlements).toMatchObject({ billingAccountId, planKey: 'nucleus', status: 'active', features: { memotron: true, pointron: true } });
    // Accepted: the pending marker the row was created with is cleared before entitlements are written.
    expect((await env.subscriptions())[0]?.metadata).not.toHaveProperty(BILLFN_IMPORT_PENDING_METADATA_KEY);
    expect(await env.billfn.subscriptionProvider.hasFeature({ principalId: 'alice' }, 'pointron')).toBe(true);
    expect(await env.importEvents()).toEqual([
      expect.objectContaining({
        id: data.billingEvent.id,
        billingAccountId,
        payload: {
          subscriptionId: data.subscription.id,
          provider: 'dodo',
          providerReference: 'sub_legacy',
          planKey: 'nucleus',
          priceId: 'price_nucleus_dodo_year',
          status: 'active',
          currentPeriodStart: null,
          currentPeriodEnd: '2027-01-01T00:00:00.000Z',
          autoRenew: true,
          operator: OPERATOR,
          reason: 'TIDY-558 cutover'
        }
      })
    ]);
  });

  it('replays the unlinked events stored for the reference: newer ones are applied, older ones skipped', async () => {
    const env = setup();
    const billingAccountId = await env.account('alice');
    // Delivered before the import: no metadata, so BillFn stored them unlinked.
    await env.deliver([
      legacyEvent('evt_old_renewal', 'sub_legacy', 'active', '2026-11-01T00:00:00.000Z'),
      legacyEvent('evt_new_cancel', 'sub_legacy', 'canceled', '2026-11-10T00:00:05.000Z')
    ]);
    expect((await env.unlinked()).map((row) => [row.providerEventId, row.status, row.reason])).toEqual([
      ['evt_new_cancel', 'unlinked', 'billing_account_metadata_missing'],
      ['evt_old_renewal', 'unlinked', 'billing_account_metadata_missing']
    ]);

    const data = unwrap(await env.import({ billingAccountId }));

    // The cancellation occurred after the import's provider read started, so it is applied over the read.
    expect(data.subscription).toMatchObject({ providerSubscriptionId: 'sub_legacy', status: 'canceled' });
    expect(data.entitlements.status).toBe('inactive');
    // The returned event describes the returned (replayed) state; the audit recorded before acceptance stays.
    expect(data.billingEvent.payload).toMatchObject({ subscriptionId: data.subscription.id, status: 'canceled', autoRenew: false });
    expect((await env.importEvents()).map((event) => event.payload.status).sort()).toEqual(['active', 'canceled']);
    expect((await env.unlinked()).map((row) => [row.providerEventId, row.status, row.subscriptionId])).toEqual([
      ['evt_new_cancel', 'replayed', data.subscription.id],
      ['evt_old_renewal', 'skipped', data.subscription.id]
    ]);
    // Later events for the reference apply to the imported subscription.
    env.clock.current = new Date('2026-11-11T00:00:00.000Z');
    await env.deliver([legacyEvent('evt_reactivated', 'sub_legacy', 'active', '2026-11-11T00:00:00.000Z')]);
    expect(await env.subscriptions()).toEqual([expect.objectContaining({ id: data.subscription.id, status: 'active' })]);
  });

  it('is idempotent per provider reference and records every import', async () => {
    const env = setup();
    const billingAccountId = await env.account('alice');
    const first = unwrap(await env.import({ billingAccountId }));
    env.clock.current = new Date('2026-11-12T00:00:00.000Z');

    const second = unwrap(await env.import({ billingAccountId, operator: { id: 'operator_2' } }));

    expect(second.subscription.id).toBe(first.subscription.id);
    expect(await env.subscriptions()).toHaveLength(1);
    // The first import time is kept; each run syncs from the provider and records its operator.
    expect(second.subscription.metadata?.[BILLFN_IMPORTED_AT_METADATA_KEY]).toBe('2026-11-10T00:00:00.000Z');
    expect(env.importSubscription).toHaveBeenCalledTimes(2);
    expect((await env.importEvents()).map((event) => (event.payload.operator as { id: string }).id).sort()).toEqual([
      'operator_1',
      'operator_2'
    ]);
  });

  it('keeps every recorded audit: a rerun records a changed state separately, and typed operators and long reasons stay distinct', async () => {
    let status = 'active';
    const env = setup({ record: (reference) => legacyRecord(reference, { status }) });
    const billingAccountId = await env.account('alice');
    const reason = 'r'.repeat(2000);
    const first = unwrap(await env.import({ billingAccountId, reason }));
    env.clock.current = new Date('2026-11-12T00:00:00.000Z');
    status = 'paused';

    const rerun = unwrap(await env.import({ billingAccountId, reason }));
    await env.import({ billingAccountId, reason, operator: { ...OPERATOR, type: 'service' } });

    // The id is a fixed-length digest; the first import's event keeps its state and time.
    expect(first.billingEvent.id.length).toBeLessThan(64);
    expect(rerun.billingEvent.id).not.toBe(first.billingEvent.id);
    const events = await env.importEvents();
    expect(events).toHaveLength(3);
    expect(events.find((event) => event.id === first.billingEvent.id)).toEqual(first.billingEvent);
    expect(first.billingEvent).toMatchObject({ createdAt: '2026-11-10T00:00:00.000Z', payload: { status: 'active', reason } });
    expect(events.map((event) => (event.payload.operator as { type: string }).type).sort()).toEqual(['service', 'user', 'user']);
  });

  it('completes on a rerun after an import interrupted before its replay finished', async () => {
    const env = setup();
    const billingAccountId = await env.account('alice');
    // Occurs after both imports' provider reads start, so the rerun applies it over its read.
    await env.deliver([legacyEvent('evt_cancel', 'sub_legacy', 'canceled', '2026-11-10T00:30:00.000Z')]);
    // An interrupted replay run still holds the retained event.
    await env.db.updateMany({
      model: 'unlinkedWebhookEvents',
      where: [{ field: 'providerEventId', operator: 'eq', value: 'evt_cancel' }],
      data: { status: 'replaying', replayClaimId: 'uwr_interrupted', replayClaimedAt: env.clock.current.toISOString() },
      namespace: 'billfn'
    });

    // Unlike a reference bound elsewhere, the operator can retry it.
    await expect(env.import({ billingAccountId })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      retryable: true,
      details: { reason: BILLFN_IMPORT_REPLAY_UNFINISHED_REASON }
    });
    // The binding and its audit record committed before the replay stopped.
    expect(await env.subscriptions()).toEqual([expect.objectContaining({ billingAccountId, status: 'active' })]);
    expect(await env.importEvents()).toHaveLength(1);

    env.clock.current = new Date(env.clock.current.getTime() + REPLAY_LEASE_MS + 1000);
    const rerun = unwrap(await env.import({ billingAccountId }));

    expect(rerun.subscription).toMatchObject({ status: 'canceled' });
    expect(await env.subscriptions()).toHaveLength(1);
    expect(await env.unlinked()).toEqual([expect.objectContaining({ providerEventId: 'evt_cancel', status: 'replayed' })]);
    // A rerun of the operator's request (same requestId) keeps its audit of the accepted state and records the
    // canceled state it returns once.
    expect(rerun.billingEvent.payload).toMatchObject({ subscriptionId: rerun.subscription.id, status: 'canceled', operator: OPERATOR });
    expect((await env.importEvents()).map((event) => event.payload.status).sort()).toEqual(['active', 'canceled']);
  });

  it('ends two racing imports of one reference into one billing account with one subscription', async () => {
    let arrived = 0;
    let release!: () => void;
    const bothRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    const env = setup({
      async duringRead() {
        arrived += 1;
        if (arrived === 2) {
          release();
        }
        await bothRead;
      }
    });
    const billingAccountId = await env.account('alice');

    const [left, right] = await Promise.all([
      env.import({ billingAccountId }),
      env.import({ billingAccountId, operator: { ...OPERATOR, requestId: 'request_2' } })
    ]);

    expect(unwrap(left).subscription.id).toBe(unwrap(right).subscription.id);
    expect(await env.subscriptions()).toHaveLength(1);
    expect(await env.importEvents()).toHaveLength(2);
  });

  const ALICE_OPERATORS = [
    ['with', OPERATOR],
    ['without', { id: 'operator_1', type: 'user' }]
  ] as const;

  it.each(ALICE_OPERATORS)('publishes the plan of the state that wins when another import writes and accepts the row before its acceptance (%s a requestId)', async (_name, operator) => {
    const holds = holdSubscriptionUpdates([1]);
    let productId = 'pdt_nucleus_year';
    const env = setup({ wrapDb: holds.wrap, record: (reference) => legacyRecord(reference, { productId }) });
    const billingAccountId = await env.account('alice');
    holds.armed = true;

    // A creates its pending row with the nucleus state and is held at its acceptance write.
    const first = env.import({ billingAccountId, planKey: 'nucleus', operator });
    await holds.reached(1);
    // B reads the product moved to team, writes that state onto the row and accepts it.
    productId = 'pdt_team_month';
    env.clock.current = new Date('2026-11-10T00:00:01.000Z');
    const second = unwrap(await env.import({ billingAccountId, planKey: 'team', operator }));
    holds.release(1);
    const firstResult = unwrap(await first);

    const [subscription] = await env.subscriptions();
    expect(await env.subscriptions()).toHaveLength(1);
    expect(subscription).toMatchObject({ planKey: 'team', priceId: 'price_team_dodo_month' });
    expect(subscription.metadata?.[BILLFN_IMPORT_PENDING_METADATA_KEY]).toBeUndefined();
    const team = { planKey: 'team', features: { memotron: true }, limits: { storage: 5000 } };
    expect(await entitlementsOf(env.db, billingAccountId)).toEqual([expect.objectContaining(team)]);
    for (const result of [firstResult, second]) {
      expect(result.subscription).toMatchObject({ id: subscription.id, planKey: 'team' });
      expect(result.entitlements).toMatchObject(team);
      expect(result.billingEvent.payload).toMatchObject({ planKey: 'team' });
    }
    // Only the import whose state the row accepted records its lifecycle event.
    expect(await lifecycleEventsOf(env.db, billingAccountId)).toEqual([
      expect.objectContaining({ type: 'billfn.subscription.active', payload: expect.objectContaining({ priceId: 'price_team_dodo_month' }) })
    ]);
    // A's event for the state it was about to accept stays; each import also records the state it returned.
    expect((await env.importEvents()).map((event) => event.payload.planKey).sort()).toEqual(['nucleus', 'team', 'team']);
  });

  it.each(ALICE_OPERATORS)('publishes the plan of the state that wins when it accepts another import\'s state written before its acceptance (%s a requestId)', async (_name, operator) => {
    // Update 1: A's acceptance write (held). 2: B's state write. 3: B's acceptance write (held). 4: A accepts B's state.
    const holds = holdSubscriptionUpdates([1, 3]);
    let productId = 'pdt_nucleus_year';
    const env = setup({ wrapDb: holds.wrap, record: (reference) => legacyRecord(reference, { productId }) });
    const billingAccountId = await env.account('alice');
    holds.armed = true;

    const first = env.import({ billingAccountId, planKey: 'nucleus', operator });
    await holds.reached(1);
    productId = 'pdt_team_month';
    env.clock.current = new Date('2026-11-10T00:00:01.000Z');
    const second = env.import({ billingAccountId, planKey: 'team', operator });
    await holds.reached(3);
    // A's acceptance write loses to B's state write, so A re-finds the row pending with B's state and accepts it.
    env.clock.current = new Date('2026-11-10T00:00:02.000Z');
    holds.release(1);
    const firstResult = unwrap(await first);
    // B's acceptance write then loses to A's, and B returns the row A accepted.
    holds.release(3);
    const secondResult = unwrap(await second);

    const [subscription] = await env.subscriptions();
    expect(await env.subscriptions()).toHaveLength(1);
    expect(subscription).toMatchObject({ planKey: 'team', priceId: 'price_team_dodo_month' });
    expect(subscription.metadata?.[BILLFN_IMPORT_PENDING_METADATA_KEY]).toBeUndefined();
    const team = { planKey: 'team', features: { memotron: true }, limits: { storage: 5000 } };
    expect(await entitlementsOf(env.db, billingAccountId)).toEqual([expect.objectContaining(team)]);
    for (const result of [firstResult, secondResult]) {
      expect(result.subscription).toMatchObject({ id: subscription.id, planKey: 'team' });
      expect(result.entitlements).toMatchObject(team);
      expect(result.billingEvent.payload).toMatchObject({ planKey: 'team' });
    }
    // The import that accepted the row records its lifecycle event once.
    expect(await lifecycleEventsOf(env.db, billingAccountId)).toEqual([
      expect.objectContaining({ type: 'billfn.subscription.active', payload: expect.objectContaining({ priceId: 'price_team_dodo_month' }) })
    ]);
    expect(await env.billfn.subscriptionProvider.isActive({ principalId: 'alice' })).toBe(true);
    // A's event for the nucleus state it did not accept stays; each import records the team state it returned.
    expect((await env.importEvents()).map((event) => event.payload.planKey).sort()).toEqual(['nucleus', 'team', 'team']);
  });

  it('lets only one of two imports racing one reference into different billing accounts bind it', async () => {
    let arrived = 0;
    let release!: () => void;
    const bothRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    const env = setup({
      async duringRead() {
        arrived += 1;
        if (arrived === 2) {
          release();
        }
        await bothRead;
      }
    });
    const alice = await env.account('alice');
    const bob = await env.account('bob');

    const results = await Promise.allSettled([env.import({ billingAccountId: alice }), env.import({ billingAccountId: bob })]);

    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({
      code: 'BILLFN_CONFLICT',
      message: expect.stringContaining('already bound to a different billing account')
    });
    const [subscription] = await env.subscriptions();
    expect(await env.subscriptions()).toHaveLength(1);
    expect(await env.importEvents()).toEqual([expect.objectContaining({ billingAccountId: subscription.billingAccountId })]);
    // The loser's billing account gets no entitlements from the reference.
    expect(await env.db.findMany({ model: 'entitlementSnapshots', where: [], namespace: 'billfn' })).toEqual([
      expect.objectContaining({ billingAccountId: subscription.billingAccountId })
    ]);
    expect(rejected[0].reason).toMatchObject({ retryable: false });
  });

  it('refuses a reference bound to another billing account without reading the provider or writing', async () => {
    const env = setup();
    const alice = await env.account('alice');
    const bob = await env.account('bob');
    const bound = unwrap(await env.import({ billingAccountId: alice }));
    env.importSubscription.mockClear();

    await expect(env.import({ billingAccountId: bob })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      retryable: false,
      message: expect.stringContaining('already bound to a different billing account')
    });

    expect(env.importSubscription).not.toHaveBeenCalled();
    expect(await env.subscriptions()).toEqual([expect.objectContaining({ id: bound.subscription.id, billingAccountId: alice })]);
    expect(await env.importEvents()).toEqual([expect.objectContaining({ billingAccountId: alice })]);
    expect(await env.billfn.subscriptionProvider.isActive({ principalId: 'bob' })).toBe(false);
  });

  it('refuses a reference a subscription write replaced', async () => {
    const env = setup();
    const billingAccountId = await env.account('alice');
    await env.db.create({
      model: 'replacedProviderReferences',
      data: {
        id: 'rpr_1',
        provider: 'dodo',
        providerReference: 'sub_legacy',
        subscriptionId: 'sub_other',
        billingAccountId: 'ba_user_other',
        replacedAt: '2026-11-01T00:00:00.000Z',
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z'
      },
      namespace: 'billfn'
    });

    await expect(env.import({ billingAccountId })).rejects.toMatchObject({ code: 'BILLFN_CONFLICT' });
    expect(env.importSubscription).not.toHaveBeenCalled();
    expect(await env.subscriptions()).toEqual([]);
  });

  it('refuses a reference whose replacement a writer records and clears from pending between its reads', async () => {
    let armed = false;
    const replacedRead = (params: { model: string; where?: Array<{ field: string }> }) =>
      params.model === 'replacedProviderReferences' || Boolean(params.where?.some((clause) => clause.field === 'replacedReferencesPending'));
    // After the import's first replaced-reference read returns, the writer that dropped `sub_legacy` records it and clears pending.
    const writerFinishes = async (db: Db, params: { model: string; where?: Array<{ field: string }> }) => {
      if (!armed || !replacedRead(params)) {
        return;
      }
      armed = false;
      await db.create({
        model: 'replacedProviderReferences',
        data: {
          id: 'rpr_1',
          provider: 'dodo',
          providerReference: 'sub_legacy',
          subscriptionId: 'sub_row_other',
          billingAccountId: 'ba_user_other',
          replacedAt: '2026-11-09T00:00:00.000Z',
          createdAt: '2026-11-09T00:00:00.000Z',
          updatedAt: '2026-11-09T00:00:00.000Z'
        },
        namespace: 'billfn'
      });
      await db.updateMany({
        model: 'subscriptions',
        where: [{ field: 'id', operator: 'eq', value: 'sub_row_other' }],
        data: { replacedReferencesPending: null, metadata: {} },
        namespace: 'billfn'
      });
    };
    const env = setup({
      wrapDb: (db) =>
        ({
          ...db,
          async findOne<T>(params: Parameters<Db['findOne']>[0]) {
            const result = await db.findOne<T>(params);
            await writerFinishes(db, params);
            return result;
          },
          async findMany<T>(params: Parameters<Db['findMany']>[0]) {
            const result = await db.findMany<T>(params);
            await writerFinishes(db, params);
            return result;
          }
        }) as Db
    });
    const billingAccountId = await env.account('alice');
    // Another account's subscription dropped `sub_legacy` and has not recorded it yet.
    await env.db.create({
      model: 'subscriptions',
      data: {
        id: 'sub_row_other',
        billingAccountId: 'ba_user_other',
        planKey: 'nucleus',
        priceId: 'price_nucleus_dodo_year',
        provider: 'dodo',
        providerSubscriptionId: 'sub_new',
        status: 'active',
        replacedReferencesPending: true,
        metadata: { billfnPendingReplacedReferences: ['sub_legacy'] },
        createdAt: '2026-11-09T00:00:00.000Z',
        updatedAt: '2026-11-09T00:00:00.000Z'
      },
      namespace: 'billfn'
    });
    armed = true;

    await expect(env.import({ billingAccountId })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      message: expect.stringContaining('replaced')
    });

    expect(armed).toBe(false);
    expect(env.importSubscription).not.toHaveBeenCalled();
    expect(await env.subscriptions()).toEqual([expect.objectContaining({ id: 'sub_row_other' })]);
    expect(await env.importEvents()).toEqual([]);
  });

  it.each(['recorded', 'pending'] as const)(
    'refuses a rerun whose bound reference a write retires during the provider read (%s)',
    async (mode) => {
      let duringRead: (() => Promise<void>) | undefined;
      const env = setup({
        async duringRead() {
          const run = duringRead;
          duringRead = undefined;
          await run?.();
        }
      });
      const billingAccountId = await env.account('alice');
      const first = unwrap(await env.import({ billingAccountId }));
      const entitlementsBefore = await env.db.findMany({ model: 'entitlementSnapshots', where: [], namespace: 'billfn' });
      env.clock.current = new Date('2026-11-12T00:00:00.000Z');
      // The rerun finds `sub_legacy` bound, so no check runs before its read; the plan change lands during it.
      duringRead = () => replaceLegacyReference(env.db, first.subscription.id, mode);
      const eventsBefore = await env.db.findMany({ model: 'billingEvents', where: [], namespace: 'billfn' });

      await expect(env.import({ billingAccountId })).rejects.toMatchObject({
        code: 'BILLFN_CONFLICT',
        retryable: false,
        message: expect.stringContaining('replaced')
      });

      expect(duringRead).toBeUndefined();
      // Only the replacement row remains: no row on the retired reference, and no event or entitlement change for it.
      expect(await env.subscriptions()).toEqual([
        expect.objectContaining({ id: first.subscription.id, providerSubscriptionId: 'sub_replacement' })
      ]);
      expect(await env.db.findMany({ model: 'billingEvents', where: [], namespace: 'billfn' })).toEqual(eventsBefore);
      expect(await env.importEvents()).toHaveLength(1);
      expect(await env.db.findMany({ model: 'entitlementSnapshots', where: [], namespace: 'billfn' })).toEqual(entitlementsBefore);
    }
  );

  it('refuses an import whose reference another account imports and a write retires during its provider read', async () => {
    let alice = '';
    let reads = 0;
    const env = setup({
      async duringRead() {
        reads += 1;
        if (reads !== 1) {
          return;
        }
        // Bob's check found `sub_legacy` unbound; while Bob's read runs, Alice imports it and a plan change retires it.
        const imported = unwrap(await env.import({ billingAccountId: alice }));
        await replaceLegacyReference(env.db, imported.subscription.id, 'recorded');
      }
    });
    alice = await env.account('alice');
    const bob = await env.account('bob');

    await expect(env.import({ billingAccountId: bob })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      retryable: false,
      message: expect.stringContaining('replaced')
    });

    expect(reads).toBe(2);
    expect(await env.subscriptions()).toEqual([
      expect.objectContaining({ billingAccountId: alice, providerSubscriptionId: 'sub_replacement' })
    ]);
    expect(await env.importEvents()).toEqual([expect.objectContaining({ billingAccountId: alice })]);
    expect(await env.db.findMany({ model: 'entitlementSnapshots', where: [], namespace: 'billfn' })).toEqual([
      expect.objectContaining({ billingAccountId: alice })
    ]);
    expect(await env.billfn.subscriptionProvider.isActive({ principalId: 'bob' })).toBe(false);
  });

  it('never writes the reference back onto a row a write took it from while the import was writing', async () => {
    let armed = false;
    const env = setup({
      wrapDb: (db) =>
        ({
          ...db,
          async updateMany(params: Parameters<Db['updateMany']>[0]) {
            const data = params.data as Partial<BillFnSubscription>;
            const target = params.where?.find((clause) => clause.field === 'id')?.value;
            if (armed && params.model === 'subscriptions' && data.providerSubscriptionId === 'sub_legacy' && typeof target === 'string') {
              armed = false;
              // The plan change commits between the import's lookup and its ordered write, so that write is lost.
              await replaceLegacyReference(db, target, 'recorded');
            }
            return db.updateMany(params);
          }
        }) as Db
    });
    const billingAccountId = await env.account('alice');
    const first = unwrap(await env.import({ billingAccountId }));
    env.clock.current = new Date('2026-11-12T00:00:00.000Z');
    armed = true;

    await expect(env.import({ billingAccountId })).rejects.toMatchObject({ code: 'BILLFN_CONFLICT', retryable: false });

    expect(armed).toBe(false);
    expect(await env.subscriptions()).toEqual([
      expect.objectContaining({ id: first.subscription.id, providerSubscriptionId: 'sub_replacement' })
    ]);
    // The replacement reference stays held, never recorded as replaced by the import.
    expect(
      await env.db.findMany({ model: 'replacedProviderReferences', where: [], namespace: 'billfn' })
    ).toEqual([expect.objectContaining({ providerReference: 'sub_legacy' })]);
    expect(await env.importEvents()).toHaveLength(1);
  });

  it('removes a refused binding an interrupted import left, on the rerun, and never lets it grant entitlements', async () => {
    let alice = '';
    let reads = 0;
    const interrupt = { armed: false };
    const env = setup({
      wrapDb: interruptFirstSubscriptionDelete(interrupt),
      async duringRead() {
        reads += 1;
        if (reads !== 1) {
          return;
        }
        // Bob's check found `sub_legacy` unbound; while Bob's read runs, Alice imports it and a plan change retires it.
        const imported = unwrap(await env.import({ billingAccountId: alice }));
        await replaceLegacyReference(env.db, imported.subscription.id, 'recorded');
        // Bob's import then stops before it removes the row it created on the retired reference.
        interrupt.armed = true;
      }
    });
    alice = await env.account('alice');
    const bob = await env.account('bob');

    await expect(env.import({ billingAccountId: bob })).rejects.toThrow('process interrupted');

    // The interrupted run left Bob's row pending: no lookup, webhook or entitlement uses it.
    expect(await env.subscriptions()).toEqual([
      expect.objectContaining({ billingAccountId: alice, providerSubscriptionId: 'sub_replacement' }),
      expect.objectContaining({
        billingAccountId: bob,
        providerSubscriptionId: 'sub_legacy',
        metadata: expect.objectContaining({ [BILLFN_IMPORT_PENDING_METADATA_KEY]: true })
      })
    ]);
    env.clock.current = new Date('2026-11-11T00:00:00.000Z');
    await env.deliver([legacyEvent('evt_while_pending', 'sub_legacy', 'active', '2026-11-11T00:00:00.000Z')]);
    expect(await env.billfn.subscriptionProvider.isActive({ principalId: 'bob' })).toBe(false);
    expect(await env.billfn.subscriptionProvider.getActiveSubscription({ principalId: 'bob' })).toBeNull();
    expect(await env.unlinked()).toEqual([
      expect.objectContaining({ providerEventId: 'evt_while_pending', status: 'unlinked', reason: 'subscription_import_pending' })
    ]);

    // The rerun removes the pending row and fails as replaced, without reading the provider again.
    await expect(env.import({ billingAccountId: bob })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      retryable: false,
      message: expect.stringContaining('replaced')
    });
    expect(reads).toBe(2);
    expect(await env.subscriptions()).toEqual([
      expect.objectContaining({ billingAccountId: alice, providerSubscriptionId: 'sub_replacement' })
    ]);
    expect(await entitlementsOf(env.db, bob)).toEqual([]);
    expect(await billingEventsOf(env.db, bob)).toEqual([]);
    expect(await env.importEvents()).toEqual([expect.objectContaining({ billingAccountId: alice })]);

    // A later event on the retired reference reaches no one.
    env.clock.current = new Date('2026-11-12T00:00:00.000Z');
    await env.deliver([legacyEvent('evt_after', 'sub_legacy', 'active', '2026-11-12T00:00:00.000Z')]);
    expect(await env.billfn.subscriptionProvider.isActive({ principalId: 'bob' })).toBe(false);
    expect(await env.subscriptions()).toHaveLength(1);
  });

  it('stores an event delivered while a refused import holds its row unlinked, never applying it to the row', async () => {
    let alice = '';
    let bob = '';
    let reads = 0;
    let deliverDuringCreate: (() => Promise<unknown>) | undefined;
    const env = setup({
      wrapDb: (db) =>
        ({
          ...db,
          async create<T>(params: Parameters<Db['create']>[0]): Promise<T> {
            const created = await db.create<T>(params);
            const data = params.data as Partial<BillFnSubscription>;
            if (params.model === 'subscriptions' && data.billingAccountId === bob && deliverDuringCreate) {
              const deliver = deliverDuringCreate;
              deliverDuringCreate = undefined;
              // Between Bob's create and his import's retirement check, a webhook for the reference arrives.
              await deliver();
            }
            return created;
          }
        }) as Db,
      async duringRead() {
        reads += 1;
        if (reads !== 1) {
          return;
        }
        const imported = unwrap(await env.import({ billingAccountId: alice }));
        await replaceLegacyReference(env.db, imported.subscription.id, 'recorded');
      }
    });
    alice = await env.account('alice');
    bob = await env.account('bob');
    deliverDuringCreate = () =>
      env.deliver([legacyEvent('evt_window', 'sub_legacy', 'active', '2026-11-10T00:00:05.000Z')]);

    await expect(env.import({ billingAccountId: bob })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      retryable: false,
      message: expect.stringContaining('replaced')
    });

    expect(deliverDuringCreate).toBeUndefined();
    expect(await env.subscriptions()).toEqual([
      expect.objectContaining({ billingAccountId: alice, providerSubscriptionId: 'sub_replacement' })
    ]);
    expect(await env.billfn.subscriptionProvider.isActive({ principalId: 'bob' })).toBe(false);
    expect(await entitlementsOf(env.db, bob)).toEqual([]);
    // No lifecycle event was recorded for the retired reference: the event stays unlinked.
    expect(await billingEventsOf(env.db, bob)).toEqual([]);
    expect(await env.unlinked()).toEqual([
      expect.objectContaining({ providerEventId: 'evt_window', status: 'unlinked', reason: 'subscription_import_pending' })
    ]);
  });

  it('replays an event delivered while its import holds the row pending, once the import accepts it', async () => {
    let billingAccountId = '';
    let deliverDuringCreate: (() => Promise<unknown>) | undefined;
    const env = setup({
      wrapDb: (db) =>
        ({
          ...db,
          async create<T>(params: Parameters<Db['create']>[0]): Promise<T> {
            const created = await db.create<T>(params);
            if (params.model === 'subscriptions' && deliverDuringCreate) {
              const deliver = deliverDuringCreate;
              deliverDuringCreate = undefined;
              await deliver();
            }
            return created;
          }
        }) as Db
    });
    billingAccountId = await env.account('alice');
    deliverDuringCreate = () =>
      env.deliver([legacyEvent('evt_window_cancel', 'sub_legacy', 'canceled', '2026-11-10T00:00:05.000Z')]);

    const data = unwrap(await env.import({ billingAccountId }));

    expect(deliverDuringCreate).toBeUndefined();
    // The cancellation, newer than the import's read, was held unlinked while the row was pending and applied after.
    expect(data.subscription).toMatchObject({ providerSubscriptionId: 'sub_legacy', status: 'canceled' });
    expect(data.subscription.metadata).not.toHaveProperty(BILLFN_IMPORT_PENDING_METADATA_KEY);
    expect(await env.unlinked()).toEqual([
      expect.objectContaining({ providerEventId: 'evt_window_cancel', status: 'replayed', subscriptionId: data.subscription.id })
    ]);
    expect(await env.billfn.subscriptionProvider.isActive({ principalId: 'alice' })).toBe(false);
  });

  it.each(['recorded', 'pending'] as const)(
    'converges a same-account rerun interrupted after a write retired its reference (%s)',
    async (mode) => {
      let duringRead: (() => Promise<void>) | undefined;
      const interrupt = { armed: false };
      const env = setup({
        wrapDb: interruptFirstSubscriptionDelete(interrupt),
        async duringRead() {
          const run = duringRead;
          duringRead = undefined;
          await run?.();
        }
      });
      const billingAccountId = await env.account('alice');
      const first = unwrap(await env.import({ billingAccountId }));
      const entitlementsBefore = await entitlementsOf(env.db, billingAccountId);
      const eventsBefore = await billingEventsOf(env.db, billingAccountId);
      env.clock.current = new Date('2026-11-12T00:00:00.000Z');
      duringRead = async () => {
        await replaceLegacyReference(env.db, first.subscription.id, mode);
        interrupt.armed = true;
      };

      await expect(env.import({ billingAccountId })).rejects.toThrow('process interrupted');
      // The pending row the interrupted rerun left is not the account's subscription.
      expect(await env.billfn.subscriptionProvider.getActiveSubscription({ principalId: 'alice' })).toMatchObject({
        id: first.subscription.id,
        providerSubscriptionId: 'sub_replacement'
      });

      await expect(env.import({ billingAccountId })).rejects.toMatchObject({
        code: 'BILLFN_CONFLICT',
        retryable: false,
        message: expect.stringContaining('replaced')
      });
      expect(await env.subscriptions()).toEqual([
        expect.objectContaining({ id: first.subscription.id, providerSubscriptionId: 'sub_replacement' })
      ]);
      expect(await billingEventsOf(env.db, billingAccountId)).toEqual(eventsBefore);
      expect(await entitlementsOf(env.db, billingAccountId)).toEqual(entitlementsBefore);
    }
  );

  it('never accepts or projects another account\'s row its reload finds, and never deletes a row another import accepted', async () => {
    // Update 1: A's acceptance write (held). Bob is held in his provider read, then after creating his pending row.
    const holds = holdSubscriptionUpdates([1]);
    let alice = '';
    let bob = '';
    let bobRow = '';
    let releaseBobRead!: () => void;
    const bobRead = new Promise<void>((resolve) => (releaseBobRead = resolve));
    let bobCreated!: () => void;
    const bobCreatedPromise = new Promise<void>((resolve) => (bobCreated = resolve));
    let releaseBobSettle!: () => void;
    const bobSettle = new Promise<void>((resolve) => (releaseBobSettle = resolve));
    const env = setup({
      wrapDb: (db) => {
        const held = holds.wrap(db);
        return {
          ...held,
          async create<T>(params: Parameters<Db['create']>[0]): Promise<T> {
            const created = await held.create<T>(params);
            const data = params.data as Partial<BillFnSubscription>;
            if (params.model === 'subscriptions' && data.billingAccountId === bob) {
              bobRow = data.id!;
              bobCreated();
              await bobSettle;
            }
            return created;
          }
        } as Db;
      },
      async duringRead(input) {
        if (input.billingAccount.id === bob) {
          await bobRead;
        }
      }
    });
    alice = await env.account('alice');
    bob = await env.account('bob');
    holds.armed = true;

    // Bob finds `sub_legacy` unbound and is held in his read; Alice's import A creates its pending row and is held at acceptance.
    const bobImport = env.import({ billingAccountId: bob });
    const first = env.import({ billingAccountId: alice });
    await holds.reached(1);
    // Another Alice import accepts that row, and a plan change retires `sub_legacy` from it.
    const accepted = unwrap(await env.import({ billingAccountId: alice, operator: { ...OPERATOR, requestId: 'request_2' } }));
    await replaceLegacyReference(env.db, accepted.subscription.id, 'recorded');
    // Bob creates a pending row on the freed reference and is held before settling it; then A resumes.
    releaseBobRead();
    await bobCreatedPromise;
    holds.release(1);
    await expect(first).rejects.toMatchObject({ code: 'BILLFN_CONFLICT', retryable: false });
    releaseBobSettle();
    await expect(bobImport).rejects.toMatchObject({ code: 'BILLFN_CONFLICT', retryable: false, message: expect.stringContaining('replaced') });

    expect(await env.subscriptions()).toEqual([
      expect.objectContaining({ id: accepted.subscription.id, billingAccountId: alice, providerSubscriptionId: 'sub_replacement' })
    ]);
    expect((await billingEventsOf(env.db, alice)).filter((event) => event.payload.subscriptionId === bobRow)).toEqual([]);
    expect(await entitlementsOf(env.db, alice)).toEqual([expect.objectContaining({ planKey: 'nucleus', status: 'active' })]);
    expect(await entitlementsOf(env.db, bob)).toEqual([]);
    expect(await billingEventsOf(env.db, bob)).toEqual([]);
    expect(await env.billfn.subscriptionProvider.isActive({ principalId: 'bob' })).toBe(false);
  });

  it('fails as bound elsewhere, leaving the row untouched, when its reload finds another account\'s pending row', async () => {
    const holds = holdSubscriptionUpdates([1]);
    const env = setup({ wrapDb: holds.wrap });
    const alice = await env.account('alice');
    const bob = await env.account('bob');
    holds.armed = true;

    const first = env.import({ billingAccountId: alice });
    await holds.reached(1);
    // While A is held at acceptance, its row is gone and another account's import holds the (not retired) reference pending.
    const [row] = await env.subscriptions();
    await env.db.deleteMany({ model: 'subscriptions', where: [{ field: 'id', operator: 'eq', value: row.id }], namespace: 'billfn' });
    const foreign = { ...row, id: 'sub_bob_pending', billingAccountId: bob, updatedAt: '2026-11-10T00:00:01.000Z' };
    await env.db.create({ model: 'subscriptions', data: foreign, namespace: 'billfn' });
    holds.release(1);

    await expect(first).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      retryable: false,
      message: expect.stringContaining('already bound to a different billing account')
    });
    expect(await env.subscriptions()).toEqual([foreign]);
    expect(await entitlementsOf(env.db, alice)).toEqual([]);
    expect(await entitlementsOf(env.db, bob)).toEqual([]);
  });

  it('never deletes a row another import accepted after a refused import read it pending', async () => {
    let alice = '';
    let bob = '';
    let reads = 0;
    let armed = false;
    const env = setup({
      wrapDb: (db) =>
        ({
          ...db,
          async findOne<T>(params: Parameters<Db['findOne']>[0]): Promise<T | null> {
            const found = await db.findOne<T>(params);
            if (armed && params.model === 'replacedProviderReferences') {
              armed = false;
              // Between Bob's read of his pending row and its refusal, the stored row is accepted.
              const [pending] = await db.findMany<BillFnSubscription>({
                model: 'subscriptions',
                where: [{ field: 'billingAccountId', operator: 'eq', value: bob }],
                namespace: 'billfn'
              });
              await db.updateMany({
                model: 'subscriptions',
                where: [{ field: 'id', operator: 'eq', value: pending.id }],
                data: { metadata: { ...pending.metadata, [BILLFN_IMPORT_PENDING_METADATA_KEY]: undefined }, updatedAt: '2026-11-10T00:00:09.000Z' },
                namespace: 'billfn'
              });
            }
            return found;
          }
        }) as Db,
      async duringRead() {
        reads += 1;
        if (reads !== 1) {
          return;
        }
        const imported = unwrap(await env.import({ billingAccountId: alice }));
        await replaceLegacyReference(env.db, imported.subscription.id, 'recorded');
        armed = true;
      }
    });
    alice = await env.account('alice');
    bob = await env.account('bob');

    await expect(env.import({ billingAccountId: bob })).rejects.toMatchObject({ code: 'BILLFN_CONFLICT', retryable: false });

    expect(await env.subscriptions()).toEqual([
      expect.objectContaining({ billingAccountId: alice, providerSubscriptionId: 'sub_replacement' }),
      expect.objectContaining({ billingAccountId: bob, providerSubscriptionId: 'sub_legacy', updatedAt: '2026-11-10T00:00:09.000Z' })
    ]);
  });

  it.each([
    ['its lifecycle event write fails', (model: string, type?: string) => model === 'billingEvents' && type === 'billfn.subscription.active', false, true],
    ['its import audit write fails', (model: string, type?: string) => model === 'billingEvents' && type === 'billfn.subscription.imported', true, false],
    ['it stops right after acceptance', (model: string) => model === 'entitlementSnapshots', false, false]
  ])('never leaves an accepted binding without its operator audit when %s, and a rerun records it once', async (_name, fails, pendingAfter, activeAfter) => {
    let armed = false;
    const fail = (model: string, data: unknown) => {
      if (armed && fails(model, (data as { type?: string } | undefined)?.type)) {
        armed = false;
        throw new Error('process interrupted');
      }
    };
    const env = setup({
      wrapDb: (db) =>
        ({
          ...db,
          async create<T>(params: Parameters<Db['create']>[0]): Promise<T> {
            fail(params.model, params.data);
            return db.create<T>(params);
          },
          async updateMany(params: Parameters<Db['updateMany']>[0]) {
            fail(params.model, params.data);
            return db.updateMany(params);
          }
        }) as Db
    });
    const billingAccountId = await env.account('alice');
    armed = true;
    const audit = expect.objectContaining({ payload: expect.objectContaining({ operator: OPERATOR, reason: 'cutover' }) });

    await expect(env.import({ billingAccountId, reason: 'cutover' })).rejects.toThrow('process interrupted');

    const [row] = await env.subscriptions();
    expect(row.metadata?.[BILLFN_IMPORT_PENDING_METADATA_KEY] === true).toBe(pendingAfter);
    expect(await env.billfn.subscriptionProvider.isActive({ principalId: 'alice' })).toBe(activeAfter);
    expect(await env.importEvents()).toEqual(pendingAfter ? [] : [audit]);

    const rerun = unwrap(await env.import({ billingAccountId, reason: 'cutover' }));
    expect(rerun.subscription).toMatchObject({ id: row.id, status: 'active' });
    expect(await env.importEvents()).toEqual([audit]);
    expect(await env.billfn.subscriptionProvider.isActive({ principalId: 'alice' })).toBe(true);
  });

  it('records a re-import\'s operator before it changes an accepted subscription, even when a later write fails', async () => {
    let productId = 'pdt_nucleus_year';
    let armed = false;
    const env = setup({
      record: (reference) => legacyRecord(reference, { productId }),
      wrapDb: (db) =>
        ({
          ...db,
          async create<T>(params: Parameters<Db['create']>[0]): Promise<T> {
            if (armed && params.model === 'billingEvents' && (params.data as { type?: string }).type === 'billfn.subscription.active') {
              armed = false;
              throw new Error('process interrupted');
            }
            return db.create<T>(params);
          }
        }) as Db
    });
    const billingAccountId = await env.account('alice');
    unwrap(await env.import({ billingAccountId }));
    productId = 'pdt_team_month';
    env.clock.current = new Date('2026-11-12T00:00:00.000Z');
    armed = true;
    const operator = { id: 'operator_2', type: 'user', requestId: 'request_2' };

    await expect(env.import({ billingAccountId, planKey: 'team', operator })).rejects.toThrow('process interrupted');

    expect(await env.subscriptions()).toEqual([expect.objectContaining({ planKey: 'team' })]);
    const byOperator2 = async () =>
      (await env.importEvents()).filter((event) => (event.payload.operator as { id: string }).id === 'operator_2');
    expect(await byOperator2()).toEqual([expect.objectContaining({ payload: expect.objectContaining({ planKey: 'team', operator }) })]);
    unwrap(await env.import({ billingAccountId, planKey: 'team', operator }));
    expect(await byOperator2()).toHaveLength(1);
  });

  it.each([
    ['its import audit write fails', (model: string, type?: string) => model === 'billingEvents' && type === 'billfn.subscription.imported', false, false],
    ['its entitlement write fails', (model: string) => model === 'entitlementSnapshots', true, true],
    ['its row write fails after its audit', (model: string) => model === 'subscriptions', false, true]
  ])('never marks an accepted row imported without its operator audit when a newer event supersedes the read and %s', async (_name, fails, markedAfter, auditAfter) => {
    let armed = false;
    let delivered = false;
    const fail = (model: string, data: unknown) => {
      if (armed && fails(model, (data as { type?: string } | undefined)?.type)) {
        armed = false;
        throw new Error('process interrupted');
      }
    };
    const env = setup({
      wrapDb: (db) =>
        ({
          ...db,
          async create<T>(params: Parameters<Db['create']>[0]): Promise<T> {
            fail(params.model, params.data);
            return db.create<T>(params);
          },
          async updateMany(params: Parameters<Db['updateMany']>[0]) {
            fail(params.model, params.data);
            return db.updateMany(params);
          }
        }) as Db,
      async duringRead() {
        if (!delivered) {
          delivered = true;
          // Newer than the read: the import only links its marker to the row and keeps the event's state.
          await env.deliver([legacyEvent('evt_newer', 'sub_legacy', 'active', '2026-11-10T00:00:05.000Z')]);
          armed = true;
        }
      }
    });
    const billingAccountId = await env.account('alice');
    // A subscription BillFn already holds (a checkout's), accepted and never imported.
    await env.db.create({
      model: 'subscriptions',
      data: {
        id: 'sub_checkout',
        billingAccountId,
        planKey: 'nucleus',
        priceId: 'price_nucleus_dodo_year',
        provider: 'dodo',
        providerSubscriptionId: 'sub_legacy',
        status: 'active',
        autoRenew: true,
        metadata: {},
        createdAt: '2026-11-09T00:00:00.000Z',
        updatedAt: '2026-11-09T00:00:00.000Z'
      },
      namespace: 'billfn'
    });

    await expect(env.import({ billingAccountId, reason: 'cutover' })).rejects.toThrow('process interrupted');

    const marked = async () => (await env.subscriptions())[0]?.metadata?.[BILLFN_IMPORTED_AT_METADATA_KEY] !== undefined;
    const audit = expect.objectContaining({ payload: expect.objectContaining({ subscriptionId: 'sub_checkout', operator: OPERATOR, reason: 'cutover' }) });
    expect(await marked()).toBe(markedAfter);
    expect(await env.importEvents()).toEqual(auditAfter ? [audit] : []);

    // Still superseded, but a later read: a marker it adds carries this call's time, which is not in the event id.
    env.clock.current = new Date('2026-11-10T00:00:01.000Z');
    const rerun = unwrap(await env.import({ billingAccountId, reason: 'cutover' }));
    expect(rerun.subscription).toMatchObject({ id: 'sub_checkout', status: 'active' });
    expect(await marked()).toBe(true);
    expect(await env.importEvents()).toEqual([audit]);
    expect(rerun.billingEvent.payload).toMatchObject({ subscriptionId: 'sub_checkout', status: 'active' });
  });

  it('keeps a re-import\'s operator event when its read is superseded without a write and its replay does not finish', async () => {
    let status = 'active';
    let deliverDuringRead = false;
    const env = setup({
      record: (reference) => legacyRecord(reference, { status }),
      async duringRead() {
        if (deliverDuringRead) {
          deliverDuringRead = false;
          // Newer than the read, on an already imported row: the read adds nothing, so the import writes no row.
          await env.deliver([legacyEvent('evt_newer', 'sub_legacy', 'paused', '2026-11-12T00:00:05.000Z')]);
          // Another replay run then holds a retained event, so this import's replay does not finish.
          await env.db.updateMany({
            model: 'unlinkedWebhookEvents',
            where: [{ field: 'providerEventId', operator: 'eq', value: 'evt_old' }],
            data: { status: 'replaying', replayClaimId: 'uwr_other', replayClaimedAt: env.clock.current.toISOString() },
            namespace: 'billfn'
          });
        }
      }
    });
    const billingAccountId = await env.account('alice');
    await env.deliver([legacyEvent('evt_old', 'sub_legacy', 'active', '2026-11-01T00:00:00.000Z')]);
    unwrap(await env.import({ billingAccountId }));
    env.clock.current = new Date('2026-11-12T00:00:00.000Z');
    status = 'paused';
    deliverDuringRead = true;
    const operator = { id: 'operator_2', type: 'user', requestId: 'request_2' };
    const byOperator2 = async () =>
      (await env.importEvents()).filter((event) => (event.payload.operator as { id: string }).id === 'operator_2');

    await expect(env.import({ billingAccountId, operator })).rejects.toMatchObject({
      details: { reason: BILLFN_IMPORT_REPLAY_UNFINISHED_REASON }
    });
    expect(await byOperator2()).toEqual([expect.objectContaining({ payload: expect.objectContaining({ status: 'paused', operator }) })]);

    env.clock.current = new Date(env.clock.current.getTime() + REPLAY_LEASE_MS + 1000);
    const rerun = unwrap(await env.import({ billingAccountId, operator }));
    expect(rerun.subscription).toMatchObject({ status: 'paused' });
    expect(await byOperator2()).toEqual([expect.objectContaining({ id: rerun.billingEvent.id })]);
  });

  it('records a same-request rerun that finds a changed period or renewal once each, and dedupes a return to a recorded state', async () => {
    let record = legacyRecord('sub_legacy');
    const env = setup({ record: () => record });
    const billingAccountId = await env.account('alice');
    const rerun = async (next: Record<string, unknown>) => {
      record = next;
      env.clock.current = new Date(env.clock.current.getTime() + 60_000);
      return unwrap(await env.import({ billingAccountId })).billingEvent;
    };
    const first = unwrap(await env.import({ billingAccountId })).billingEvent;

    const renewed = await rerun({ ...legacyRecord('sub_legacy'), next_billing_date: '2028-01-01T00:00:00.000Z' });
    const autoRenewOff = await rerun({ ...legacyRecord('sub_legacy'), next_billing_date: '2028-01-01T00:00:00.000Z', auto_renew: false });

    expect(renewed.payload).toMatchObject({ currentPeriodEnd: '2028-01-01T00:00:00.000Z', autoRenew: true });
    expect(autoRenewOff.payload).toMatchObject({ currentPeriodEnd: '2028-01-01T00:00:00.000Z', autoRenew: false });
    expect(new Set([first.id, renewed.id, autoRenewOff.id]).size).toBe(3);
    expect(await env.importEvents()).toHaveLength(3);

    // A->B->A in one request: the return to a state the request already recorded is that event (documented dedupe).
    const back = await rerun({ ...legacyRecord('sub_legacy'), next_billing_date: '2028-01-01T00:00:00.000Z' });
    expect(back).toEqual(renewed);
    expect(await env.importEvents()).toHaveLength(3);
  });

  it('refuses a provider record whose product is not a subscription price of the plan', async () => {
    const env = setup({ record: (reference) => legacyRecord(reference, { productId: 'pdt_team_month' }) });
    const billingAccountId = await env.account('alice');

    await expect(env.import({ billingAccountId })).rejects.toMatchObject({ code: 'BILLFN_VALIDATION_ERROR' });
    expect(await env.subscriptions()).toEqual([]);
    expect(await env.importEvents()).toEqual([]);
  });

  it.each([
    // Dodo: the record's product_id.
    { provider: 'dodo' as const, nucleus: 'pdt_nucleus_month', team: 'pdt_team_month', product: (id: string) => ({ product_id: id }) },
    // Apple: the adapter's providerProductId hint from the signed transaction; the raw payload carries no product.
    { provider: 'apple' as const, nucleus: 'com.app.nucleus.monthly', team: 'com.app.team.monthly', product: (id: string) => ({ providerProductId: id }) }
  ])('matches the $provider product only against providerProductId, never a catalog priceId another plan\'s product equals', async ({ provider, nucleus, team, product }) => {
    // Nucleus's price id equals Team's provider product; the record's product names Team.
    const colliding: BillFnCatalog = {
      plans: [
        { ...catalog.plans[0]!, prices: [{ ...catalog.plans[0]!.prices[0]!, provider, priceId: team, providerProductId: nucleus }] },
        { ...catalog.plans[1]!, prices: [{ ...catalog.plans[1]!.prices[0]!, provider, providerProductId: team }] }
      ]
    };
    const recordFor = (id: string) => (reference: string) => {
      const { product_id: _ignored, ...legacy } = legacyRecord(reference);
      return { ...legacy, ...product(id) };
    };
    const refused = setup({ provider, catalog: colliding, record: recordFor(team) });
    const aliceAccount = await refused.account('alice');
    await expect(refused.import({ billingAccountId: aliceAccount })).rejects.toMatchObject({
      code: 'BILLFN_VALIDATION_ERROR',
      details: { planKey: 'nucleus', providerProductIds: [team] }
    });
    expect(await refused.subscriptions()).toEqual([]);
    expect(await entitlementsOf(refused.db, aliceAccount)).toEqual([]);
    expect(await billingEventsOf(refused.db, aliceAccount)).toEqual([]);

    // The plan's own product imports, selecting the price whose providerProductId it is.
    const accepted = setup({ provider, catalog: colliding, record: recordFor(nucleus) });
    const bobAccount = await accepted.account('bob');
    const data = unwrap(await accepted.import({ billingAccountId: bobAccount }));
    expect(data.subscription).toMatchObject({ provider, planKey: 'nucleus', priceId: team });
    expect(data.entitlements).toMatchObject({ planKey: 'nucleus', status: 'active' });
  });

  it('reads the adapter\'s product hint before the raw record, and never as a catalog price id', async () => {
    const hinted = (hint: string) => (reference: string) => ({ ...legacyRecord(reference, { productId: 'pdt_nucleus_year' }), providerProductId: hint });
    const accepted = setup({ record: hinted('pdt_nucleus_month') });
    const data = unwrap(await accepted.import({ billingAccountId: await accepted.account('alice') }));
    expect(data.subscription).toMatchObject({ planKey: 'nucleus', priceId: 'price_nucleus_dodo_month' });

    // A hint that is only a catalog price id names no provider product, so the raw product still selects the price.
    const priceIdHint = setup({ record: hinted('price_team_dodo_month') });
    const viaRaw = unwrap(await priceIdHint.import({ billingAccountId: await priceIdHint.account('alice') }));
    expect(viaRaw.subscription).toMatchObject({ planKey: 'nucleus', priceId: 'price_nucleus_dodo_year' });
  });

  it('refuses a provider record for another reference and a missing record', async () => {
    const env = setup({ record: (reference) => (reference === 'sub_missing' ? null : legacyRecord('sub_other')) });
    const billingAccountId = await env.account('alice');

    await expect(env.import({ billingAccountId })).rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR' });
    await expect(env.import({ billingAccountId, providerSubscriptionId: 'sub_missing' })).rejects.toMatchObject({
      code: 'BILLFN_NOT_FOUND'
    });
    expect(await env.subscriptions()).toEqual([]);
  });

  it('surfaces a retryable provider read failure as retryable without writing, and a retry imports', async () => {
    // What an adapter reports for StoreKit's AccountNotFoundRetryableError (404, errorCode 4040002) or a Dodo outage.
    let available = false;
    const env = setup({
      record: (reference) => {
        if (!available) {
          throw createBillFnError({ code: 'BILLFN_PROVIDER_ERROR', message: 'Apple request failed with status 404' });
        }
        return legacyRecord(reference);
      }
    });
    const billingAccountId = await env.account('alice');

    await expect(env.import({ billingAccountId })).rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR', retryable: true });
    expect(await env.subscriptions()).toEqual([]);
    expect(await billingEventsOf(env.db, billingAccountId)).toEqual([]);
    expect(await entitlementsOf(env.db, billingAccountId)).toEqual([]);

    available = true;
    expect(unwrap(await env.import({ billingAccountId })).subscription.providerSubscriptionId).toBe('sub_legacy');
    expect(await env.importEvents()).toHaveLength(1);
  });

  it('surfaces an adapter read failure that is not a BillFn error as a retryable provider error without writing, and a retry imports', async () => {
    // A transport failure an adapter lets through (fetch rejects), or any other unclassified failure of its read.
    let available = false;
    const env = setup({
      record: (reference) => {
        if (!available) {
          const endpoint = 'https://dodo.test';
          const query = new URLSearchParams({ api_key: 'secret' });
          throw new TypeError(`fetch failed: connect ECONNREFUSED ${endpoint}?${query}`);
        }
        return legacyRecord(reference);
      }
    });
    const billingAccountId = await env.account('alice');

    const error = await env.import({ billingAccountId }).then(
      () => undefined,
      (rejection: unknown) => rejection
    );
    expect(error).toMatchObject({ code: 'BILLFN_PROVIDER_ERROR', retryable: true });
    expect(String((error as Error).message)).not.toMatch(/fetch failed|ECONNREFUSED|secret/);
    expect(await env.subscriptions()).toEqual([]);
    expect(await billingEventsOf(env.db, billingAccountId)).toEqual([]);
    expect(await entitlementsOf(env.db, billingAccountId)).toEqual([]);

    available = true;
    expect(unwrap(await env.import({ billingAccountId })).subscription.providerSubscriptionId).toBe('sub_legacy');
    expect(await env.importEvents()).toHaveLength(1);
  });

  it('validates the request before reading the provider', async () => {
    const env = setup();
    const billingAccountId = await env.account('alice');
    const invalid: Array<[Partial<BillFnImportSubscriptionRequest> & { billingAccountId: string }, string]> = [
      [{ billingAccountId, providerSubscriptionId: undefined }, 'BILLFN_VALIDATION_ERROR'],
      [{ billingAccountId, providerSubscriptionId: ' sub_legacy' }, 'BILLFN_VALIDATION_ERROR'],
      [{ billingAccountId, originalTransactionId: '2000000123' }, 'BILLFN_VALIDATION_ERROR'],
      [{ billingAccountId, operator: { id: '' } }, 'BILLFN_VALIDATION_ERROR'],
      [{ billingAccountId: 'ba_user_nobody' }, 'BILLFN_NOT_FOUND'],
      [{ billingAccountId, planKey: 'unknown' }, 'BILLFN_NOT_FOUND'],
      [{ billingAccountId, provider: 'apple', originalTransactionId: '2000000123', providerSubscriptionId: undefined }, 'BILLFN_VALIDATION_ERROR'],
      [{ billingAccountId, subject: { principalId: 'bob' } }, 'BILLFN_VALIDATION_ERROR']
    ];
    for (const [input, code] of invalid) {
      await expect(env.import(input)).rejects.toMatchObject({ code });
    }
    expect(env.importSubscription).not.toHaveBeenCalled();
    expect(await env.subscriptions()).toEqual([]);
  });

  it('creates the billing account of a given subject that has none yet, never for an import refused before the provider read', async () => {
    const env = setup();
    await expect(env.import({ billingAccountId: 'ba_user_carol', subject: { principalId: 'carol' }, planKey: 'unknown' })).rejects.toMatchObject({
      code: 'BILLFN_NOT_FOUND'
    });
    expect(await env.db.findMany({ model: 'billingAccounts', where: [], namespace: 'billfn' })).toEqual([]);

    const data = unwrap(await env.import({ billingAccountId: 'ba_user_carol', subject: { principalId: 'carol' } }));

    expect(data.subscription.billingAccountId).toBe('ba_user_carol');
    expect(await env.billfn.subscriptionProvider.isActive({ principalId: 'carol' })).toBe(true);
  });

  it('is not exposed as a public route', async () => {
    const env = setup();
    const billingAccountId = await env.account('alice');
    for (const path of ['/billfn/subscriptions/import', '/billfn/import-subscription', '/billfn/subscriptions/import-subscription']) {
      const response = await env.billfn.router.handle(
        new Request(`https://billing.example.test${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ provider: 'dodo', providerSubscriptionId: 'sub_legacy', billingAccountId, planKey: 'nucleus', operator: OPERATOR })
        })
      );
      // No route matches (BillFn's router answers an unmatched path with an error response).
      expect(response.ok).toBe(false);
    }
    expect(env.importSubscription).not.toHaveBeenCalled();
    expect(await env.subscriptions()).toEqual([]);
  });
});

/** Turns transactions off, as Drizzle SQLite has none. */
function withoutTransactions(db: Db): Db {
  return {
    ...db,
    capabilities: { ...db.capabilities, transactions: { ...db.capabilities.transactions, supported: false } },
    async transaction(): Promise<never> {
      throw new Error('transaction should not be called');
    }
  } as Db;
}

/**
 * An import setup with an onEvent handler, whose provider record's period end and renewal intent can change
 * between runs, and whose import audit write fails while `failAudit.armed`, so acceptance fails.
 */
function lifecycleImportSetup(transactions: boolean, options: Pick<ProviderOptions, 'duringRead'> = {}) {
  const delivered: BillFnLifecycleEvent[] = [];
  const failAudit = { armed: false };
  const record = { nextBillingDate: '2027-01-01T00:00:00.000Z', autoRenew: true };
  const env = setup({
    ...options,
    record: (reference) => ({ ...legacyRecord(reference), next_billing_date: record.nextBillingDate, auto_renew: record.autoRenew }),
    onEvent: (event) => {
      delivered.push(event);
    },
    wrapDb: (db) => {
      const failing = {
        ...db,
        async create<T>(params: Parameters<Db['create']>[0]): Promise<T> {
          if (failAudit.armed && (params.data as { type?: string }).type === 'billfn.subscription.imported') {
            throw new Error('process interrupted');
          }
          return db.create<T>(params);
        }
      } as Db;
      return transactions ? failing : withoutTransactions(failing);
    }
  });
  return {
    ...env,
    failAudit,
    /** The next provider read reports a later period end that no longer renews: a renewal and a cancellation. */
    renewAndCancel() {
      env.clock.current = new Date('2026-11-12T00:00:00.000Z');
      Object.assign(record, { nextBillingDate: '2027-02-01T00:00:00.000Z', autoRenew: false });
    },
    async transitions() {
      const stored = await env.db.findMany<{ type: string }>({ model: 'lifecycleEvents', where: [], namespace: 'billfn' });
      const isTransition = (type: string) => type === 'subscription.renewed' || type === 'subscription.canceled';
      return {
        delivered: delivered.map((event) => event.type).filter(isTransition).sort(),
        stored: stored.map((event) => event.type).filter(isTransition).sort()
      };
    }
  };
}

describe.each([
  ['with transactions', true],
  ['without transactions', false]
])('lifecycle events of an import (%s)', (_mode, transactions) => {
  it('publishes no renewal or cancellation for a write to a pending import row whose acceptance then fails', async () => {
    const env = lifecycleImportSetup(transactions);
    const billingAccountId = await env.account('alice');
    env.failAudit.armed = true;
    await expect(env.import({ billingAccountId })).rejects.toThrow('process interrupted');

    // A rerun writes a renewed period that no longer renews to the pending row, and its acceptance fails again.
    env.renewAndCancel();
    await expect(env.import({ billingAccountId })).rejects.toThrow('process interrupted');

    expect(await env.subscriptions()).toEqual([
      expect.objectContaining({
        currentPeriodEnd: '2027-02-01T00:00:00.000Z',
        autoRenew: false,
        metadata: expect.objectContaining({ [BILLFN_IMPORT_PENDING_METADATA_KEY]: true })
      })
    ]);
    expect(await env.billfn.subscriptionProvider.getActiveSubscription({ principalId: 'alice' })).toBeNull();
    expect(await env.transitions()).toEqual({ delivered: [], stored: [] });
  });

  it('publishes no renewal or cancellation for a pending import row a retired reference refuses and deletes', async () => {
    let duringRead: (() => Promise<void>) | undefined;
    const env = lifecycleImportSetup(transactions, {
      async duringRead() {
        const run = duringRead;
        duringRead = undefined;
        await run?.();
      }
    });
    const billingAccountId = await env.account('alice');
    env.failAudit.armed = true;
    await expect(env.import({ billingAccountId })).rejects.toThrow('process interrupted');
    env.failAudit.armed = false;

    // While the rerun reads the provider, a write of another subscription retires the reference.
    env.renewAndCancel();
    duringRead = async () => {
      const at = '2026-11-11T00:00:00.000Z';
      await env.db.create({
        model: 'replacedProviderReferences',
        data: {
          id: 'rpr_dodo_legacy',
          provider: 'dodo',
          providerReference: 'sub_legacy',
          subscriptionId: 'sub_other',
          billingAccountId,
          replacedAt: at,
          createdAt: at,
          updatedAt: at
        },
        namespace: 'billfn'
      });
    };
    await expect(env.import({ billingAccountId })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      retryable: false,
      message: expect.stringContaining('replaced')
    });

    expect(await env.subscriptions()).toEqual([]);
    expect(await env.transitions()).toEqual({ delivered: [], stored: [] });
  });

  it('publishes the renewal and cancellation a re-import writes to an accepted subscription', async () => {
    const env = lifecycleImportSetup(transactions);
    const billingAccountId = await env.account('alice');
    unwrap(await env.import({ billingAccountId }));

    env.renewAndCancel();
    unwrap(await env.import({ billingAccountId }));

    const both = ['subscription.canceled', 'subscription.renewed'];
    expect(await env.transitions()).toEqual({ delivered: both, stored: both });
  });
});
