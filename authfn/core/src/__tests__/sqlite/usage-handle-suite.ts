/**
 * The handle that `reservation.id` is, on the real BillFn. The same cases run on
 * better-sqlite3 under Node and on Cloudflare D1 under workerd, which have
 * different Web Crypto implementations.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBillFn } from '../../../../../billfn/core/src/index.js';
import { memoryAdapter } from '../../../../../packages/db/src/testing/index.js';
import { createApiKeyQuotaAdmission } from '../../core/api-key-quota-admission.js';
import { openUsageHandle, sealUsageHandle } from '../../core/api-key-usage-handle.js';
import {
  authenticateRootApiKey, cancelApiKeyUsage, commitApiKeyUsage, createApiKey, findApiKeyById, issueRootApiKey, revokeApiKeyById,
  rotateApiKey, verifyApiKey, type ApiKeyAdmission, type ApiKeyReservation, type RootApiKeyScope
} from '../../core/api-keys.js';
import { hashSecret } from '../../core/sessions.js';
import { createUser } from '../../core/users.js';
import type { AuthFnRuntimeConfig } from '../../index.js';
import { drizzleVariants } from './drizzle-variants.js';
import { migrationStatements } from './fixture.js';
import type { SqliteHarness } from './suite.js';

const resource = 'api_requests';
const OPERATOR = { operator: true } as const;
const NOT_FOUND = { code: 'not_found' };

export function describeApiKeyUsageHandles(driver: string, createHarness: () => Promise<SqliteHarness>): void {
  describe.each(drizzleVariants)(`API key usage handles on ${driver} ($source)`, { timeout: 30_000 }, ({ drizzleAdapter }) => {
    let harness: SqliteHarness;
    beforeEach(async () => {
      harness = await createHarness();
      await harness.exec(migrationStatements);
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      await harness.close();
    });

    /** Two tenants of one user, who pays for both from one limit, each with a key and a root key. */
    async function twoTenants(wrap: (step: ApiKeyAdmission) => ApiKeyAdmission = (step) => step, cache = false) {
      const billDb = memoryAdapter({ debug: false });
      const billfn = createBillFn({
        db: billDb as never,
        catalog: { plans: [{ productKey: 'test-product', planKey: 'test-plan', displayName: 'test', features: {}, prices: [], limits: { [resource]: 10 } }] }
      });
      const calls = [vi.spyOn(billfn, 'commitUsage'), vi.spyOn(billfn, 'releaseUsage')];
      const events: unknown[] = [];
      const config: AuthFnRuntimeConfig = {
        database: drizzleAdapter({ db: harness.db as never, dialect: 'sqlite' }) as never,
        namespace: 'authfn',
        plugins: [],
        apiKeyVerificationCache: cache,
        apiKeyAdmission: wrap(createApiKeyQuotaAdmission({ billing: billfn, resource })),
        observability: { events: { emit: async (event: unknown) => { events.push(event); } } } as never
      };
      const user = await createUser(config, { primaryEmail: 'ada@example.com' });
      const entitle = (id: string) => billfn.services.grants.create({
        billingAccountId: `ba_user_${id}`, planKey: 'test-plan', kind: 'comp', expiresAt: '2099-01-01T00:00:00.000Z',
        subject: { principalId: id }, operator: { id: `test-operator-${id}`, type: 'service' }
      });
      await entitle(user.id);
      const issue = (externalIdentity: string, userId = user.id) => createApiKey(config, { userId, externalIdentity, name: 'test-key' });
      const rootOf = async (rootScope: RootApiKeyScope) => {
        const { secret } = await issueRootApiKey(config, OPERATOR, { name: 'test-root', rootScope });
        return (await authenticateRootApiKey(config, secret))!;
      };
      const tenant = async (externalIdentity: string) => ({
        ...await issue(externalIdentity), root: await rootOf({ type: 'tenant', userId: user.id, externalIdentity })
      });
      const [one, two] = [await tenant('org_one'), await tenant('org_two')];
      const reserve = async ({ secret, root }: Pick<typeof one, 'secret' | 'root'>) => {
        const answer = await verifyApiKey(config, root, secret);
        if (answer.code !== 'allowed' || !answer.reservation) throw new Error(`Expected a reservation, got ${answer.code}`);
        return answer.reservation.id;
      };
      const rows = () => billDb.findMany<{ id: string; status: string }>({ model: 'usageReservations', where: [], namespace: 'billfn' });
      const usage = async () => {
        const { used, reserved } = (await billfn.getUsageQuota({ subject: { principalId: user.id }, resource }))!;
        return { used, reserved };
      };
      /** What commit and cancel answer, and how often BillFn was asked. */
      const settle = async (root: typeof one.root, keyId: string, reservationId: unknown) => {
        const before = calls.map(({ mock }) => mock.calls.length);
        const held = { keyId, reservationId: reservationId as string };
        const answers = [await commitApiKeyUsage(config, root, held), await cancelApiKeyUsage(config, root, held)];
        return { answers, asked: calls.map(({ mock }, index) => mock.calls.length - before[index]!) };
      };
      const refused = { answers: [NOT_FOUND, NOT_FOUND], asked: [0, 0] };
      return { config, events, billfn, calls, user, entitle, issue, rootOf, one, two, reserve, rows, usage, settle, refused };
    }

    it('settles with its own key, once however often it is asked, and gives BillFn its own ID', async () => {
      const { config, calls, one, reserve, rows, usage } = await twoTenants();
      const [first, second] = [await reserve(one), await reserve(one)];
      const [stored] = await rows();
      expect(first).toMatch(/^authfn_usage_v1\.[\w-]+$/);
      expect(first.length).toBeLessThanOrEqual(256);
      for (let count = 0; count < 3; count += 1) {
        expect(await commitApiKeyUsage(config, one.root, { keyId: one.keyId, reservationId: first })).toEqual({ code: 'committed' });
        expect(await cancelApiKeyUsage(config, one.root, { keyId: one.keyId, reservationId: second })).toEqual({ code: 'ended' });
      }
      expect(await usage()).toEqual({ used: 1, reserved: 0 });
      expect(calls[0]!.mock.calls[0]![0]).toBe(stored!.id);
    });

    it('is worth nothing to another tenant with the same payer and resource, and BillFn is not asked', async () => {
      const { one, two, reserve, rows, usage, settle, refused } = await twoTenants();
      const handle = await reserve(two);
      const [{ id: bare }] = await rows() as [{ id: string }];
      // Its own key with the foreign handle or ID, and the foreign key itself, which its root key does not reach.
      for (const [keyId, id] of [[one.keyId, handle], [one.keyId, bare], [two.keyId, handle], [two.keyId, bare]] as const) {
        expect(await settle(one.root, keyId, id)).toEqual(refused);
      }
      expect(await usage()).toEqual({ used: 0, reserved: 1 });
      expect((await rows()).map(({ status }) => status)).toEqual(['active']);
      expect((await settle(two.root, two.keyId, handle)).answers).toEqual([{ code: 'committed' }, { code: 'ended' }]);
    });

    it('does not open for another key of the same tenant, also one with the same stored hash', async () => {
      const { config, issue, two, reserve, settle, refused, usage } = await twoTenants();
      const handle = await reserve(two);
      const other = await issue('org_two');
      expect(await settle(two.root, other.keyId, handle)).toEqual(refused);
      const stored = (await findApiKeyById(config, two.keyId))!;
      expect(await openUsageHandle(stored, handle)).toMatch(/^usr_/);
      expect(await openUsageHandle({ ...stored, id: other.keyId }, handle)).toBeNull();
      expect(await usage()).toEqual({ used: 0, reserved: 1 });
    });

    it('stays with the tenant it was made for when its key is moved to another one', async () => {
      const { config, one, two, reserve, settle, refused, usage } = await twoTenants();
      const handle = await reserve(two);
      const move = (externalIdentity: string) => config.database.update({
        model: 'api_keys', where: [{ field: 'id', operator: 'eq', value: two.keyId }], data: { externalIdentity }, namespace: 'authfn'
      });
      await move('org_one');
      expect(await settle(one.root, two.keyId, handle)).toEqual(refused);
      expect(await settle(two.root, two.keyId, handle)).toEqual(refused);
      expect(await usage()).toEqual({ used: 0, reserved: 1 });
      await move('org_two');
      expect((await settle(two.root, two.keyId, handle)).answers).toEqual([{ code: 'committed' }, { code: 'ended' }]);
    });

    it('is refused when it is changed, bare, malformed or too long, and BillFn is not asked', async () => {
      const { config, two, reserve, rows, settle, refused, usage } = await twoTenants();
      const handle = await reserve(two);
      const [{ id: bare }] = await rows() as [{ id: string }];
      const changed = [...handle].map((character, index) => `${handle.slice(0, index)}${character === 'A' ? 'B' : 'A'}${handle.slice(index + 1)}`);
      const lastBits = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'.split('').map((last) => handle.slice(0, -1) + last)
        .filter((text) => text !== handle);
      for (const wrong of [
        // The routes and functions are the same for each; a few go all the way, the others are opened below.
        changed[0], changed[16], changed[40], changed.at(-1), bare, `authfn_usage_v1.${bare}`, handle.replace('_v1.', '_v2.'), handle.slice(16),
        `${handle}=`, `${handle} `, ` ${handle}`, `${handle}\n`, handle.slice(0, -1), 'authfn_usage_v1.', 'authfn_usage_v1.AAAA', handle.padEnd(257, 'A'),
        'x'.repeat(100_000), '', 7, null, undefined, {}, [handle]
      ]) {
        expect(await settle(two.root, two.keyId, wrong)).toEqual(refused);
      }
      const apiKey = (await findApiKeyById(config, two.keyId))!;
      expect(await openUsageHandle(apiKey, handle)).toBe(bare);
      expect(await Promise.all([...changed, ...lastBits].map((text) => openUsageHandle(apiKey, text)))).toEqual(Array(changed.length + lastBits.length).fill(null));
      expect(await usage()).toEqual({ used: 0, reserved: 1 });
    });

    it('cannot be made anew by a holder of another key who only learned the handle', async () => {
      const { user, one, two, reserve, rows, settle, refused, usage } = await twoTenants();
      const handle = await reserve(two);
      const [{ id: bare }] = await rows() as [{ id: string }];
      expect(Buffer.from(handle.slice(16), 'base64url').toString('latin1')).not.toContain(bare.slice(0, 8));
      // The stored hash of a key can be worked out from its secret, so the holder can make handles, but of nothing they know.
      const own = { id: one.keyId, userId: user.id, externalIdentity: 'org_one', secretHash: hashSecret(one.secret) };
      expect(await openUsageHandle(own, handle)).toBeNull();
      expect(await settle(one.root, one.keyId, await sealUsageHandle(own, handle))).toEqual({ answers: [NOT_FOUND, NOT_FOUND], asked: [1, 1] });
      expect(await settle(two.root, two.keyId, await sealUsageHandle(own, bare))).toEqual(refused);
      expect(await usage()).toEqual({ used: 0, reserved: 1 });
    });

    it('made for a stolen BillFn ID reaches no hold of another payer, and only the shared account of the same payer', async () => {
      const { config, entitle, issue, rootOf, user, one, two, reserve, rows, usage, settle } = await twoTenants();
      const stranger = await createUser(config, { primaryEmail: 'eve@example.com' });
      await entitle(stranger.id);
      const theirs = { ...await issue('org_one', stranger.id), root: await rootOf({ type: 'tenant', userId: stranger.id, externalIdentity: 'org_one' }) };
      await reserve(two);
      const [{ id: bare }] = await rows() as [{ id: string }];
      const forge = ({ keyId, secret }: { keyId: string; secret: string }, userId: string) =>
        sealUsageHandle({ id: keyId, userId, externalIdentity: 'org_one', secretHash: hashSecret(secret) }, bare);
      expect((await settle(theirs.root, theirs.keyId, await forge(theirs, stranger.id))).answers).toEqual([NOT_FOUND, NOT_FOUND]);
      expect(await usage()).toEqual({ used: 0, reserved: 1 });
      // BillFn binds a hold to the account and the meter, not to a key. So its ID must never leave the server.
      expect((await settle(one.root, one.keyId, await forge(one, user.id))).answers).toEqual([{ code: 'committed' }, { code: 'ended' }]);
      expect(await usage()).toEqual({ used: 1, reserved: 0 });
    });

    it.each([false, true])('is a new one for each check, and BillFn\'s ID is in no answer, event, log or error (cache %s)', async (cache) => {
      const logs = (['debug', 'log', 'info', 'warn', 'error'] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => undefined));
      const { config, events, calls, one, rows } = await twoTenants(undefined, cache);
      const answers = [];
      for (let count = 0; count < 3; count += 1) answers.push(await verifyApiKey(config, one.root, one.secret));
      const handles = answers.map((answer) => (answer.code === 'allowed' ? answer.reservation!.id : ''));
      expect(new Set(handles).size).toBe(3);
      const ids = (await rows()).map(({ id }) => id);
      expect(ids).toHaveLength(3);
      calls[0]!.mockRejectedValueOnce(Object.assign(new Error(`test failure of ${ids[0]}`), { details: { reservationId: ids[0] } }));
      const failed = await commitApiKeyUsage(config, one.root, { keyId: one.keyId, reservationId: handles[0]! }).catch((error: unknown) => error);
      expect(failed).toMatchObject({ code: 'AUTHFN_INTERNAL_ERROR' });
      const { message, details, cause, stack } = failed as Error & { details?: unknown };
      const seen = [JSON.stringify([answers, events, logs.map(({ mock }) => mock.calls), message, details, stack]), String(cause), (cause as Error).stack].join();
      expect(seen).toContain('authfn.api_key.verified');
      for (const id of ids) expect(seen).not.toContain(id);
      expect(JSON.stringify(events)).not.toContain(handles[0]);
    });

    it.each<[string, (reservation: ApiKeyReservation) => ApiKeyReservation, boolean]>([
      ['passes the reservation on', (reservation) => reservation, true],
      ['copies the reservation', (reservation) => ({ ...reservation }), true],
      ['makes a new one from its two fields', ({ id, expiresAt }) => ({ id, expiresAt }), false],
      ['sends it through JSON', (reservation) => JSON.parse(JSON.stringify(reservation)) as ApiKeyReservation, false]
    ])('with a step of the host that %s', async (_name, change, isHandle) => {
      const { one, reserve, rows, settle, refused } = await twoTenants((step) => Object.assign(async (check: Parameters<ApiKeyAdmission>[0]) => {
        const { code, reservation } = await step(check);
        return { code, reservation: reservation && change(reservation) };
      }, { settle: step.settle }));
      const id = await reserve(one);
      const [{ id: bare }] = await rows() as [{ id: string }];
      expect(id === bare).toBe(!isHandle);
      expect(await settle(one.root, one.keyId, id)).toEqual(isHandle ? { answers: [{ code: 'committed' }, { code: 'ended' }], asked: [1, 1] } : refused);
    });

    it('of a rotated key settles with the ID of the old key, not with that of the new one', async () => {
      const { config, two, reserve, settle, refused } = await twoTenants();
      const handle = await reserve(two);
      const next = await rotateApiKey(config, OPERATOR, two.keyId);
      expect(await settle(two.root, next.keyId, handle)).toEqual(refused);
      await revokeApiKeyById(config, two.keyId);
      expect((await settle(two.root, two.keyId, handle)).answers).toEqual([{ code: 'committed' }, { code: 'ended' }]);
    });

    it('is at most 256 characters long, or not made', async () => {
      const apiKey = { id: 'key_test', userId: null, externalIdentity: null, secretHash: hashSecret('test-secret') };
      expect((await sealUsageHandle(apiKey, 'x'.repeat(152))).length).toBe(256);
      await expect(sealUsageHandle(apiKey, 'x'.repeat(153))).rejects.toThrow(TypeError);
    });
  });
}
