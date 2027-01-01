import {
  createAdminCapabilityAdapter,
  defineAdminCapability,
  MemoryAdminAuditSink,
  MemoryAdminIdempotencyStore,
} from '@superfunctions/admin';
import { createAuthFnAdminAdapter } from '../../../authfn/admin/dist/index.js';
import { createDataFnAdminAdapter } from '../../../datafn/admin/dist/index.js';
import { createFileFnAdminAdapter } from '../../../filefn/admin/dist/index.js';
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

/** Each record has a destructive action that asks for confirmation. */
function adapter(id, displayName, description) {
  const operationId = `${id}.records.list`;
  const deleteId = `${id}.users.delete`;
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
    resources: [{
      id: 'records',
      label: 'Records',
      description: 'The records this deployment stores.',
      risk: 'standard',
      idField: 'id',
      searchableFields: [],
      filterableFields: [],
      presentation: { listOperationId: operationId, titleField: 'id', columns: [{ field: 'id', label: 'ID' }] },
    }],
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
    }, {
      id: deleteId,
      title: 'Delete user',
      description: 'Delete a user.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
      outputSchema: { type: 'object' },
      route: { method: 'DELETE', path: '/resources/records/:id' },
      permission: deleteId,
      safety: { classification: 'destructive', idempotent: true, requiresConfirmation: true, audit: 'required' },
      target: { resource: 'records', idInput: 'id' },
    }],
  }), {
    [operationId]: async () => ({ ok: true, data: { items: [{ id: 'record-1' }] } }),
    [deleteId]: async () => ({ ok: true, data: {} }),
  });
}

const userId = 'test/user %';
const fileId = 'test-file';
const date = '2027-01-01T00:00:00.000Z';
const user = { id: userId, primaryEmail: 'reader@example.test', emailVerifiedAt: null, createdAt: date, updatedAt: date };
const file = { fileId, name: 'Test file' };
const resource = { id: 'tasks', name: 'tasks' };
const record = { id: 'tasks:test-record', name: 'Test record' };
const item = (value) => ({ item: value });
const list = (...items) => ({ items, nextCursor: null });
const scoped = (value, expected, data) => {
  if (value !== expected) throw new Error(`Expected parent ${expected}, got ${value}`);
  return data;
};
const authAdmin = createAuthFnAdminAdapter({
  listUsers: async () => list(user),
  getUser: async ({ id }) => scoped(id, userId, item(user)),
  listSessions: async ({ userId: id }) => scoped(id, userId, { items: [{
    id: 'test-session', userId, methods: ['password'], expiresAt: date,
    revokedAt: null, createdAt: date, updatedAt: date,
  }] }),
});
const dataAdmin = createDataFnAdminAdapter({
  listResources: async () => list(resource),
  getResource: async () => item(resource),
  listRecords: async ({ filter }) => scoped(filter?.resource, resource.name, list(record)),
  getRecord: async () => item(record),
});
const fileAdmin = createFileFnAdminAdapter({
  listFiles: async () => list(file),
  getFile: async () => item(file),
  listVersions: async ({ fileId: id, cursor }) => scoped(id, fileId, {
    ...list({ fileId, versionId: cursor ? 'test-version-2' : 'test-version-1' }),
    nextCursor: cursor ? null : 'test-next-page',
  }),
  listGrants: async ({ fileId: id }) => scoped(id, fileId, list({ fileId, permissionId: 'test-grant' })),
  listShareLinks: async ({ fileId: id }) => scoped(id, fileId, list({ fileId, tokenHashPrefix: 'test-share' })),
  listArtifacts: async ({ fileId: id }) => scoped(id, fileId, list({ fileId, artifactId: 'test-artifact' })),
});

/** `operator@example.test` signs in with a password; `second-factor@example.test` also needs a code. */
export const superConsole = createSuperConsole({
  adapters: [
    adapter('accountsfn', 'AccountsFn', 'Inspect accounts, sessions and the operators who can manage them.'),
    adapter('recordsfn', 'RecordsFn', 'Browse the records this deployment stores and follow their history.'),
    adapter('messagesfn', 'MessagesFn', 'Review delivered messages, their recipients and failed attempts.'),
    authAdmin, dataAdmin, fileAdmin,
  ],
  enabledModules: ['accountsfn', 'recordsfn', 'messagesfn', 'authfn', 'datafn', 'filefn'],
  auth: {
    authenticate: async (request) =>
      request.headers.get('cookie')?.includes(`${sessionCookie}=signed-in`) ? principal : null,
    authorizeScope: async ({ requested }) => requested,
    authorizeMutation: async () => {},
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
  audit: new MemoryAdminAuditSink(),
  idempotency: new MemoryAdminIdempotencyStore(),
  confirmation: {
    issue: async () => ({ token: 'test-token', expiresAt: '2099-01-01T00:00:00.000Z' }),
    prepareActivation: async () => {},
    cancelActivation: async () => {},
    activate: async () => {},
    revoke: async () => {},
    verify: async () => true,
  },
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
