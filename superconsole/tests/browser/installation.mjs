import { createAdminCapabilityAdapter, defineAdminCapability } from '@superfunctions/admin';
import { createSuperConsole } from '../../dist/server/index.js';

const sessionCookie = 'browser-test-session';
const scope = {
  organizationId: 'test-org',
  workspaceId: 'test-workspace',
  projectId: 'test-project',
  environmentId: 'test-environment',
  namespace: 'test-tenant',
  region: 'local',
};

const principal = {
  actor: { id: 'test-operator', permissions: ['*'] },
  displayName: 'Test Operator',
  email: 'operator@example.test',
  role: 'installation administrator',
  defaultScope: scope,
};

const signedIn = () => ({
  principal,
  headers: { 'set-cookie': `${sessionCookie}=signed-in; Path=/; HttpOnly; SameSite=Lax` },
});

class SecondFactorRequired extends Error {}

function adapter(id, displayName, description) {
  const operationId = `${id}.records.list`;
  return createAdminCapabilityAdapter(defineAdminCapability({
    schemaVersion: '1.0',
    id,
    displayName,
    version: '1.0.0',
    description,
    category: 'Functions',
    availability: 'optional-product',
    scopeLevels: ['organization', 'workspace', 'project', 'environment'],
    navigation: [{ id, label: displayName, path: `/modules/${id}` }],
    operations: [{
      id: operationId,
      title: 'List records',
      description: 'List records.',
      inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 200 } }, additionalProperties: false },
      outputSchema: { type: 'object', properties: { items: { type: 'array', items: { type: 'object' } } }, required: ['items'], additionalProperties: false },
      route: { method: 'GET', path: '/resources/records' },
      permission: `${id}.records.read`,
      safety: { classification: 'read', idempotent: true, audit: 'optional' },
      target: { resource: 'records', collection: true },
    }],
  }), { [operationId]: async () => ({ ok: true, data: { items: [{ id: 'record-1' }] } }) });
}

/** `operator@example.test` signs in with a password; `second-factor@example.test` also needs a code. */
export const superConsole = createSuperConsole({
  adapters: [
    adapter('accountsfn', 'AccountsFn', 'Inspect accounts, sessions and the operators who can manage them.'),
    adapter('recordsfn', 'RecordsFn', 'Browse the records this deployment stores and follow their history.'),
    adapter('messagesfn', 'MessagesFn', 'Review delivered messages, their recipients and failed attempts.'),
  ],
  enabledModules: ['accountsfn', 'recordsfn', 'messagesfn'],
  auth: {
    authenticate: async (request) =>
      request.headers.get('cookie')?.includes(`${sessionCookie}=signed-in`) ? principal : null,
    authorizeScope: async ({ requested }) => requested,
    signIn: async ({ email }) => {
      if (email === 'second-factor@example.test') throw new SecondFactorRequired();
      return signedIn();
    },
    completeTwoFactor: async () => signedIn(),
    mapError: (error) => error instanceof SecondFactorRequired
      ? Response.json({
          ok: false,
          error: {
            code: 'OPERATOR_2FA_REQUIRED',
            message: 'A verification code is required.',
            status: 401,
            details: { challengeId: 'test-challenge', availableMethods: ['totp'] },
          },
        }, { status: 401 })
      : undefined,
  },
  shellPolicy: { authorize: () => true },
  search: {
    permission: 'search.read',
    search: async () => ({
      results: [{
        id: 'record-1',
        title: 'long-record-name@example.test',
        description: 'A record with a long name.',
        moduleId: 'recordsfn',
        resource: 'records',
        href: '/modules/recordsfn',
        status: 'suspended',
      }],
      total: 1,
    }),
  },
  openApiSecuritySchemes: {
    operatorSession: { type: 'apiKey', in: 'cookie', name: sessionCookie },
    operatorApiKey: { type: 'http', scheme: 'bearer' },
  },
});
