import { expect, expectTypeOf, it } from 'vitest';
import * as client from '../index.js';
import {
  DEFAULT_MAX_UPLOAD_ATTEMPTS,
  DEFAULT_OBSERVE_INTERVAL_MS,
  DEFAULT_OFFLINE_QUEUE_LIMITS,
  DEFAULT_TERMINAL_RETENTION_MS,
  type OfflineQueueEntry,
  type OfflineQueueHooks,
  type OfflineQueueOptions,
  type OfflineQueuePublicationOutcome,
  type OfflineQueueStageInput,
  type OfflineQueueStageResult,
  type OfflineQueueUploader,
} from '../offline/queue-contract.js';

it('binds each queue partition to a service and a user or guest', () => {
  type Partition = OfflineQueueOptions['partition'];
  expectTypeOf<{ serviceId: string; principal: { kind: 'user'; principalId: string; tenantId: string } }>()
    .toExtend<Partition>();
  expectTypeOf<{ serviceId: string; principal: { kind: 'guest'; namespace: string } }>()
    .toExtend<Partition>();
  expectTypeOf<{ serviceId: string }>().not.toExtend<Partition>();
  expectTypeOf<{ serviceId: string; principal: { kind: 'guest' } }>().not.toExtend<Partition>();
  expectTypeOf<OfflineQueueOptions>().toExtend<{
    currentPrincipal(signal: AbortSignal): unknown;
  }>();
});

it('carries transport results and preprocessing metadata across a generation', () => {
  expectTypeOf<OfflineQueueUploader['upload']>().returns.toEqualTypeOf<Promise<client.UploadResult>>();
  expectTypeOf<OfflineQueueEntry['upload']>().toEqualTypeOf<client.UploadResult | undefined>();
  expectTypeOf<OfflineQueueStageInput['localSource']>().toEqualTypeOf<client.PendingLocalSourceMetadata | undefined>();
  expectTypeOf<OfflineQueueStageInput['expectedGeneration']>().toEqualTypeOf<number | undefined>();

  type Replay = Parameters<OfflineQueueUploader['upload']>[0];
  expectTypeOf<Replay>().toExtend<{
    idempotencyKey: string;
    signal: AbortSignal;
    assertPrincipal(): Promise<void>;
    checkPrincipal(): Promise<void>;
  }>();

  const hooks = {
    async verify({ generation, operationId, versionId }) {
      expectTypeOf(generation).toEqualTypeOf<number>();
      expectTypeOf(operationId).toEqualTypeOf<string>();
      expectTypeOf(versionId).toEqualTypeOf<client.UploadResult['versionId']>();
      return { verified: false };
    },
    publish: {
      async run({ publicationAttemptId }) {
        expectTypeOf(publicationAttemptId).toEqualTypeOf<string | undefined>();
        return { published: true };
      },
    },
  } satisfies OfflineQueueHooks;
  expectTypeOf(hooks.verify).returns.toEqualTypeOf<Promise<{ verified: false }>>();
  type PublishRun = NonNullable<OfflineQueueHooks['publish']>['run'];
  expectTypeOf<{ published: false; result: null }>().not.toExtend<Awaited<ReturnType<PublishRun>>>();
  expectTypeOf<{ published: false; attemptId: string }>().toExtend<OfflineQueuePublicationOutcome>();
  expectTypeOf<{ published: false }>().not.toExtend<OfflineQueuePublicationOutcome>();
});

it('defines capacity, attempt cap, observation interval, and terminal retention', () => {
  type CapacityRefusal = Extract<OfflineQueueStageResult, { reason: 'capacity' }>;
  expectTypeOf<CapacityRefusal['limit']>().toEqualTypeOf<'entries' | 'bytes' | 'quota'>();
  expectTypeOf<CapacityRefusal['limits']>().toEqualTypeOf<{ maxEntries: number; maxBytes: number }>();

  expect(DEFAULT_OFFLINE_QUEUE_LIMITS).toEqual({ maxEntries: 500, maxBytes: 1_073_741_824 });
  expect(DEFAULT_TERMINAL_RETENTION_MS).toBe(86_400_000);
  expect(DEFAULT_MAX_UPLOAD_ATTEMPTS).toBe(5);
  expect(DEFAULT_OBSERVE_INTERVAL_MS).toBe(1000);
});

it('keeps the queue contract internal to the 0.4 client', () => {
  expectTypeOf<client.FileFnClientConfig['offline']>().toEqualTypeOf<{
    enabled: boolean;
    opfsDir?: string;
  } | undefined>();
  expect(client).not.toHaveProperty('OfflineQueueError');
  expect(client).not.toHaveProperty('DEFAULT_OFFLINE_QUEUE_LIMITS');
});
