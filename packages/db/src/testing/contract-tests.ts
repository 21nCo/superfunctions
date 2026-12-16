/**
 * Contract tests for adapter compliance
 */

import type { Adapter, TableSchemaMap, WhereClause } from '../adapter/types.js';

/**
 * Options for the `json_array_contains_any` conformance cases.
 *
 * The cases need no adapter schema. They read and write one model with an
 * `id` text primary key, a `label` text column and a `tags` JSON column
 * (`jsonb` on Postgres); the caller creates that table for SQL adapters.
 */
export interface JsonArrayMembershipTestConfig {
  /** Model the cases use. Defaults to `json_array_members`. */
  model?: string;
  /**
   * Converts a JSON value to what the adapter writes for the `tags` column.
   * Defaults to passing the value unchanged. SQL `NULL` rows are written as
   * `null` without calling it.
   */
  encodeJson?: (value: unknown) => unknown;
}

export interface AdapterTestConfig {
  adapter: Adapter;
  namespace: string;
  testSchema: TableSchemaMap;
  capabilities?: string[];
  /**
   * Runs the `json_array_contains_any` conformance cases when the adapter
   * reports `capabilities.operations.jsonArrayMembership`.
   */
  jsonArrayMembership?: JsonArrayMembershipTestConfig;
  beforeEach?: () => Promise<void>;
  afterEach?: () => Promise<void>;
}

/** A value with every character that is special in SQL strings, LIKE patterns or jsonb operators. */
export const JSON_ARRAY_MEMBERSHIP_INJECTION_VALUE = `it's "q"?|\\%_`;

/**
 * Rows the `json_array_contains_any` cases seed. A `tags` of `undefined`
 * leaves the field out of the record.
 */
export const JSON_ARRAY_MEMBERSHIP_ROWS: ReadonlyArray<{ id: string; label: string; tags?: unknown }> = [
  { id: 'jam-ab', label: 'first', tags: ['tag-a', 'tag-b'] },
  { id: 'jam-c', label: 'second', tags: ['tag-c'] },
  { id: 'jam-substring', label: 'third', tags: ['prefix-tag-a-suffix', 'TAG-B'] },
  { id: 'jam-object', label: 'fourth', tags: { 'tag-a': true, 'tag-b': ['tag-b'] } },
  { id: 'jam-scalar', label: 'fifth', tags: 'tag-a' },
  { id: 'jam-null', label: 'sixth', tags: null },
  { id: 'jam-missing', label: 'seventh' },
  { id: 'jam-mixed', label: 'eighth', tags: [1, null, { 'tag-a': 1 }, ['tag-a'], 'tag-d'] },
  { id: 'jam-number', label: 'ninth', tags: [1, true] },
  { id: 'jam-empty', label: 'tenth', tags: [] },
  { id: 'jam-injection', label: 'eleventh', tags: [JSON_ARRAY_MEMBERSHIP_INJECTION_VALUE] },
];

const membership = (value: unknown, connector?: 'AND' | 'OR'): WhereClause => ({
  field: 'tags',
  operator: 'json_array_contains_any',
  value,
  ...(connector ? { connector } : {}),
});

/** Queries every adapter must answer with exactly these row IDs. */
export const JSON_ARRAY_MEMBERSHIP_QUERIES: ReadonlyArray<{
  name: string;
  where: WhereClause[];
  ids: string[];
}> = [
  { name: 'matches one of several values', where: [membership(['tag-z', 'tag-b'])], ids: ['jam-ab'] },
  { name: 'matches rows holding any of the values', where: [membership(['tag-c', 'tag-a'])], ids: ['jam-ab', 'jam-c'] },
  { name: 'matches nothing when no element is equal', where: [membership(['tag-z'])], ids: [] },
  {
    name: 'ignores substrings, other cases, object keys, top-level strings and nested values',
    where: [membership(['tag-a'])],
    ids: ['jam-ab'],
  },
  { name: 'is case-sensitive', where: [membership(['tag-B'])], ids: [] },
  { name: 'matches only string elements', where: [membership(['1', 'true', 'null'])], ids: [] },
  { name: 'matches a string beside non-string elements', where: [membership(['tag-d'])], ids: ['jam-mixed'] },
  { name: 'matches no rows for an empty value', where: [membership([])], ids: [] },
  {
    name: 'binds special characters as an exact value',
    where: [membership([JSON_ARRAY_MEMBERSHIP_INJECTION_VALUE])],
    ids: ['jam-injection'],
  },
  { name: 'treats LIKE wildcards literally', where: [membership(['%', 'tag-%', '_'])], ids: [] },
  {
    name: 'combines with eq through AND',
    where: [membership(['tag-a', 'tag-c']), { field: 'label', operator: 'eq', value: 'second', connector: 'AND' }],
    ids: ['jam-c'],
  },
  {
    name: 'combines with eq through OR',
    where: [membership(['tag-c']), { field: 'label', operator: 'eq', value: 'fifth', connector: 'OR' }],
    ids: ['jam-c', 'jam-scalar'],
  },
  {
    name: 'follows an eq clause through OR',
    where: [{ field: 'label', operator: 'eq', value: 'seventh' }, membership(['tag-b'], 'OR')],
    ids: ['jam-ab', 'jam-missing'],
  },
];

/** Values `json_array_contains_any` rejects before any query runs. */
export const JSON_ARRAY_MEMBERSHIP_INVALID_VALUES: ReadonlyArray<{ name: string; value: unknown }> = [
  { name: 'a non-string element', value: ['tag-a', 1] },
  { name: 'a null element', value: ['tag-a', null] },
  // eslint-disable-next-line no-sparse-arrays
  { name: 'an array with a hole', value: [, 'tag-a'] },
  { name: 'a NUL character', value: ['tag-a', 'x\0'] },
  { name: 'an unpaired surrogate', value: ['\ud800'] },
  { name: 'a string instead of an array', value: 'tag-a' },
  { name: 'null', value: null },
];

const sortedIds = (rows: Array<Record<string, any>>) => rows.map((row) => String(row.id)).sort();
const sameIds = (actual: string[], expected: string[]) =>
  actual.length === expected.length && actual.every((id, index) => id === expected[index]);

/**
 * Test adapter contract compliance
 * Use with your test framework (vitest, jest, etc.)
 */
export function testAdapterContract(config: AdapterTestConfig) {
  const { adapter, namespace } = config;

  return {
    /**
     * Test CRUD operations
     */
    testCRUD() {
      const tests: Array<{ name: string; test: () => Promise<void> }> = [];

      // Test create
      tests.push({
        name: 'should create a record',
        test: async () => {
          const data = { name: 'Test User', email: 'test@example.com', age: 25 };
          const result = await adapter.create({
            model: 'users',
            data,
            namespace,
          });

          if (!result || typeof result !== 'object') {
            throw new Error('Create should return an object');
          }
          if (!('id' in result)) {
            throw new Error('Created record should have an id');
          }
          if (result.name !== data.name) {
            throw new Error('Created record should contain the provided data');
          }
        },
      });

      // Test findOne
      tests.push({
        name: 'should find a record',
        test: async () => {
          const created = await adapter.create({
            model: 'users',
            data: { name: 'Find Me', email: 'find@example.com', age: 30 },
            namespace,
          });

          const found = await adapter.findOne({
            model: 'users',
            where: [{ field: 'id', operator: 'eq', value: created.id }],
            namespace,
          });

          if (!found) {
            throw new Error('Should find the created record');
          }
          if (found.id !== created.id) {
            throw new Error('Found record should match created record');
          }
        },
      });

      // Test findMany
      tests.push({
        name: 'should find multiple records',
        test: async () => {
          await adapter.create({
            model: 'users',
            data: { name: 'User 1', email: 'user1@example.com', age: 20 },
            namespace,
          });
          await adapter.create({
            model: 'users',
            data: { name: 'User 2', email: 'user2@example.com', age: 25 },
            namespace,
          });

          const results = await adapter.findMany({
            model: 'users',
            where: [],
            namespace,
          });

          if (!Array.isArray(results)) {
            throw new Error('findMany should return an array');
          }
          if (results.length < 2) {
            throw new Error('Should find at least 2 records');
          }
        },
      });

      // Test update
      tests.push({
        name: 'should update a record',
        test: async () => {
          const created = await adapter.create({
            model: 'users',
            data: { name: 'Update Me', email: 'update@example.com', age: 30 },
            namespace,
          });

          const updated = await adapter.update({
            model: 'users',
            where: [{ field: 'id', operator: 'eq', value: created.id }],
            data: { age: 31 },
            namespace,
          });

          if (updated.age !== 31) {
            throw new Error('Record should be updated');
          }
        },
      });

      // Test delete
      tests.push({
        name: 'should delete a record',
        test: async () => {
          const created = await adapter.create({
            model: 'users',
            data: { name: 'Delete Me', email: 'delete@example.com', age: 30 },
            namespace,
          });

          await adapter.delete({
            model: 'users',
            where: [{ field: 'id', operator: 'eq', value: created.id }],
            namespace,
          });

          const found = await adapter.findOne({
            model: 'users',
            where: [{ field: 'id', operator: 'eq', value: created.id }],
            namespace,
          });

          if (found !== null) {
            throw new Error('Record should be deleted');
          }
        },
      });

      if (adapter.capabilities.operations.strictUpdateNotFound) {
        tests.push({
          name: 'should throw NotFoundError on update with zero matched rows',
          test: async () => {
            try {
              await adapter.update({
                model: 'users',
                where: [{ field: 'id', operator: 'eq', value: 'missing-update-id' }],
                data: { age: 42 },
                namespace,
              });
              throw new Error('Expected NotFoundError for zero-row update');
            } catch (error: any) {
              if (error?.name !== 'NotFoundError') {
                throw new Error(`Expected NotFoundError, received ${error?.name || 'unknown error'}`);
              }
            }
          },
        });
      }

      return tests;
    },

    /**
     * Test batch operations
     */
    testBatch() {
      if (!adapter.capabilities.operations.batch) {
        return [];
      }

      const tests: Array<{ name: string; test: () => Promise<void> }> = [];

      tests.push({
        name: 'should create multiple records',
        test: async () => {
          const data = [
            { name: 'Batch 1', email: 'batch1@example.com', age: 20 },
            { name: 'Batch 2', email: 'batch2@example.com', age: 25 },
          ];

          const results = await adapter.createMany({
            model: 'users',
            data,
            namespace,
          });

          if (!Array.isArray(results)) {
            throw new Error('createMany should return an array');
          }
          if (results.length !== data.length) {
            throw new Error('Should create all records');
          }
        },
      });

      return tests;
    },

    /**
     * Test advanced operations
     */
    testAdvanced() {
      const tests: Array<{ name: string; test: () => Promise<void> }> = [];

      // Test count
      tests.push({
        name: 'should count records',
        test: async () => {
          await adapter.create({
            model: 'users',
            data: { name: 'Count 1', email: 'count1@example.com', age: 20 },
            namespace,
          });
          await adapter.create({
            model: 'users',
            data: { name: 'Count 2', email: 'count2@example.com', age: 25 },
            namespace,
          });

          const count = await adapter.count({
            model: 'users',
            namespace,
          });

          if (typeof count !== 'number' || count < 2) {
            throw new Error('Count should return the number of records');
          }
        },
      });

      // Test upsert (if supported)
      if (adapter.capabilities.operations.upsert) {
        tests.push({
          name: 'should upsert a record',
          test: async () => {
            const email = 'upsert@example.com';

            // First upsert (create)
            const result1 = await adapter.upsert({
              model: 'users',
              where: [{ field: 'email', operator: 'eq', value: email }],
              create: { name: 'Upsert User', email, age: 30 },
              update: { age: 31 },
              namespace,
            });

            if (!result1 || result1.age !== 30) {
              throw new Error('First upsert should create');
            }

            // Second upsert (update)
            const result2 = await adapter.upsert({
              model: 'users',
              where: [{ field: 'email', operator: 'eq', value: email }],
              create: { name: 'Upsert User', email, age: 30 },
              update: { age: 31 },
              namespace,
            });

            if (!result2 || result2.age !== 31) {
              throw new Error('Second upsert should update');
            }
          },
        });
      }

      return tests;
    },

    /**
     * Test the `json_array_contains_any` operator. Returns no cases unless the
     * adapter reports `capabilities.operations.jsonArrayMembership`.
     */
    testJsonArrayMembership() {
      if (!adapter.capabilities.operations.jsonArrayMembership) {
        return [];
      }

      const model = config.jsonArrayMembership?.model ?? 'json_array_members';
      const encodeJson = config.jsonArrayMembership?.encodeJson ?? ((value: unknown) => value);
      const allIds = JSON_ARRAY_MEMBERSHIP_ROWS.map((row) => row.id);
      const tests: Array<{ name: string; test: () => Promise<void> }> = [];

      const seed = async () => {
        await adapter.deleteMany({
          model,
          where: [{ field: 'id', operator: 'in', value: allIds }],
          namespace,
        });
        for (const row of JSON_ARRAY_MEMBERSHIP_ROWS) {
          const data: Record<string, unknown> = { id: row.id, label: row.label };
          if ('tags' in row) data.tags = row.tags === null ? null : encodeJson(row.tags);
          await adapter.create({ model, data, namespace });
        }
      };

      const expectIds = (operation: string, actual: string[], expected: string[]) => {
        if (!sameIds(actual, expected)) {
          throw new Error(`${operation} returned [${actual.join(', ')}], expected [${expected.join(', ')}]`);
        }
      };

      for (const query of JSON_ARRAY_MEMBERSHIP_QUERIES) {
        tests.push({
          name: `json_array_contains_any ${query.name}`,
          test: async () => {
            await seed();
            const expected = [...query.ids].sort();
            expectIds('findMany', sortedIds(await adapter.findMany({ model, where: query.where, namespace })), expected);
            const count = await adapter.count({ model, where: query.where, namespace });
            if (count !== expected.length) {
              throw new Error(`count returned ${count}, expected ${expected.length}`);
            }
            const one = await adapter.findOne({ model, where: query.where, namespace });
            if (expected.length === 0 ? one !== null : !expected.includes(String(one?.id))) {
              throw new Error(`findOne returned ${one ? String(one.id) : 'null'}, expected one of [${expected.join(', ')}]`);
            }
          },
        });
      }

      tests.push({
        name: 'json_array_contains_any filters updateMany and deleteMany',
        test: async () => {
          await seed();
          const where = [membership(['tag-c', 'tag-d'])];
          const updated = await adapter.updateMany({ model, where, data: { label: 'changed' }, namespace });
          if (updated !== 2) {
            throw new Error(`updateMany changed ${updated} rows, expected 2`);
          }
          expectIds(
            'findMany after updateMany',
            sortedIds(await adapter.findMany({
              model, where: [{ field: 'label', operator: 'eq', value: 'changed' }], namespace,
            })),
            ['jam-c', 'jam-mixed'],
          );
          const deleted = await adapter.deleteMany({ model, where, namespace });
          if (deleted !== 2) {
            throw new Error(`deleteMany removed ${deleted} rows, expected 2`);
          }
          expectIds(
            'findMany after deleteMany',
            sortedIds(await adapter.findMany({ model, where: [], namespace })),
            allIds.filter((id) => id !== 'jam-c' && id !== 'jam-mixed').sort(),
          );
        },
      });

      for (const invalid of JSON_ARRAY_MEMBERSHIP_INVALID_VALUES) {
        tests.push({
          name: `json_array_contains_any rejects ${invalid.name} with SchemaValidationError`,
          test: async () => {
            const where = [membership(invalid.value)];
            const calls: Array<[string, () => Promise<unknown>]> = [
              ['findMany', () => adapter.findMany({ model, where, namespace })],
              ['findOne', () => adapter.findOne({ model, where, namespace })],
              ['count', () => adapter.count({ model, where, namespace })],
              ['updateMany', () => adapter.updateMany({ model, where, data: { label: 'changed' }, namespace })],
              ['deleteMany', () => adapter.deleteMany({ model, where, namespace })],
            ];
            for (const [operation, call] of calls) {
              let error: any;
              try {
                await call();
              } catch (caught) {
                error = caught;
              }
              if (error?.name !== 'SchemaValidationError') {
                throw new Error(`${operation} should reject with SchemaValidationError, received ${error?.name ?? 'no error'}`);
              }
            }
          },
        });
      }

      return tests;
    },

    /**
     * Test lifecycle operations
     */
    testLifecycle() {
      const tests: Array<{ name: string; test: () => Promise<void> }> = [];

      tests.push({
        name: 'should initialize',
        test: async () => {
          await adapter.initialize();
        },
      });

      tests.push({
        name: 'should check health',
        test: async () => {
          const health = await adapter.isHealthy();
          if (typeof health !== 'object' || typeof health.healthy !== 'boolean') {
            throw new Error('isHealthy should return a health status object');
          }
        },
      });

      tests.push({
        name: 'should get/set schema version',
        test: async () => {
          await adapter.setSchemaVersion('test', 1);
          const version = await adapter.getSchemaVersion('test');
          if (version !== 1) {
            throw new Error('Schema version should be set and retrieved correctly');
          }
        },
      });

      return tests;
    },

    /**
     * Run all contract tests
     */
    async runAll() {
      const allTests = [
        ...this.testCRUD(),
        ...this.testBatch(),
        ...this.testAdvanced(),
        ...(config.jsonArrayMembership ? this.testJsonArrayMembership() : []),
        ...this.testLifecycle(),
      ];

      const results = {
        total: allTests.length,
        passed: 0,
        failed: 0,
        errors: [] as Array<{ name: string; error: Error }>,
      };

      for (const test of allTests) {
        try {
          if (config.beforeEach) {
            await config.beforeEach();
          }

          await test.test();
          results.passed++;

          if (config.afterEach) {
            await config.afterEach();
          }
        } catch (error) {
          results.failed++;
          results.errors.push({
            name: test.name,
            error: error as Error,
          });
        }
      }

      return results;
    },
  };
}

/**
 * Helper function to run contract tests with a test framework
 * Pass your test framework's describe, it, beforeEach, afterEach functions
 */
export function describeAdapterContract(
  name: string,
  config: AdapterTestConfig,
  describe: any,
  it: any,
  beforeEach?: any,
  afterEach?: any
) {
  describe(`Adapter Contract: ${name}`, () => {
    const tests = testAdapterContract(config);
    const crudTests = tests.testCRUD();
    const batchTests = tests.testBatch();
    const advancedTests = tests.testAdvanced();
    const lifecycleTests = tests.testLifecycle();
    const jsonArrayMembershipTests = config.jsonArrayMembership ? tests.testJsonArrayMembership() : [];

    describe('CRUD Operations', () => {
      if (beforeEach) {
        beforeEach(async () => {
          if (config.beforeEach) await config.beforeEach();
        });
      }

      if (afterEach) {
        afterEach(async () => {
          if (config.afterEach) await config.afterEach();
        });
      }

      for (const test of crudTests) {
        it(test.name, async () => {
          await test.test();
        });
      }
    });

    if (config.adapter.capabilities.operations.batch) {
      describe('Batch Operations', () => {
        if (beforeEach) {
          beforeEach(async () => {
            if (config.beforeEach) await config.beforeEach();
          });
        }

        if (afterEach) {
          afterEach(async () => {
            if (config.afterEach) await config.afterEach();
          });
        }

        for (const test of batchTests) {
          it(test.name, async () => {
            await test.test();
          });
        }
      });
    }

    describe('Advanced Operations', () => {
      if (beforeEach) {
        beforeEach(async () => {
          if (config.beforeEach) await config.beforeEach();
        });
      }

      if (afterEach) {
        afterEach(async () => {
          if (config.afterEach) await config.afterEach();
        });
      }

      for (const test of advancedTests) {
        it(test.name, async () => {
          await test.test();
        });
      }
    });

    if (jsonArrayMembershipTests.length > 0) {
      describe('JSON Array Membership', () => {
        if (beforeEach) {
          beforeEach(async () => {
            if (config.beforeEach) await config.beforeEach();
          });
        }

        if (afterEach) {
          afterEach(async () => {
            if (config.afterEach) await config.afterEach();
          });
        }

        for (const test of jsonArrayMembershipTests) {
          it(test.name, async () => {
            await test.test();
          });
        }
      });
    }

    describe('Lifecycle', () => {
      for (const test of lifecycleTests) {
        it(test.name, async () => {
          await test.test();
        });
      }
    });
  });
}
