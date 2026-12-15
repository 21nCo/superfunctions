import { expect, expectTypeOf, it } from 'vitest';
import * as client from '../index.js';
import type { OfflineQueue } from '../offline/queue.js';
import type { QueueContext, QueueContextMismatches, QueueState } from '../offline/queue-context.js';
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
  expectTypeOf<OfflineQueueOptions>().toExtend<{ currentPrincipal(signal: AbortSignal): unknown }>();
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

  type Verify = NonNullable<OfflineQueueHooks['verify']>;
  type Publish = NonNullable<OfflineQueueHooks['publish']>;
  type Verification = Awaited<ReturnType<Verify>>;
  type Publication = Awaited<ReturnType<Publish['run']>>;
  type PublicationCheck = Awaited<ReturnType<NonNullable<Publish['reconcile']>>>;
  expectTypeOf<Pick<Parameters<Verify>[0], 'generation' | 'operationId' | 'versionId'>>().toEqualTypeOf<{
    generation: number;
    operationId: string;
    versionId: client.UploadResult['versionId'];
  }>();
  expectTypeOf<Parameters<Publish['run']>[0]['publicationAttemptId']>().toEqualTypeOf<string | undefined>();
  expectTypeOf<{ verified: false } | { verified: false; reason: string }>().toExtend<Verification>();
  expectTypeOf<{ verified: true; reason: string }>().not.toExtend<Verification>();
  expectTypeOf<{ published: true }>().toExtend<Publication>();
  expectTypeOf<{ published: false; result: null }>().not.toExtend<Publication>();
  expectTypeOf<{ published: false; result: string }>().not.toExtend<PublicationCheck>();
  expectTypeOf<{ published: false; result: string; attemptId: string }>().not.toExtend<OfflineQueuePublicationOutcome>();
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

declare class QueueWithRequiredRevisionMark {
  private bumpRevision(markWhenFull: boolean): Promise<void>;
}

declare class NarrowTimerState {
  get observeTimer(): QueueState['observeTimer'];
  set observeTimer(timer: undefined);
}

declare class QueueWithNarrowTimerState {
  private readonly state: Omit<QueueState, 'observeTimer'> & NarrowTimerState;
}

it('checks the forwarding class for missing and incompatible members', () => {
  type QueueWithoutRevisionMark = Omit<QueueContext, 'bumpRevision'>;
  type QueueWithWrongSignature = QueueWithoutRevisionMark & QueueWithRequiredRevisionMark;
  type QueueWithWrongState = Omit<QueueContext, 'state'> & QueueWithNarrowTimerState;

  expectTypeOf<QueueContextMismatches<OfflineQueue>>().toBeNever();
  expectTypeOf<QueueContextMismatches<QueueWithoutRevisionMark>>().toEqualTypeOf<'bumpRevision'>();
  expectTypeOf<QueueContextMismatches<QueueWithWrongSignature>>().toEqualTypeOf<'bumpRevision'>();
  expectTypeOf<QueueContextMismatches<QueueWithWrongState>>().toEqualTypeOf<'state'>();
});

it('exports the queue contract through the client entry point', () => {
  expectTypeOf<NonNullable<client.FileFnClientConfig['offline']>['partition']>().toEqualTypeOf<
    client.OfflineQueuePartition | undefined
  >();
  expect(client.OfflineQueue).toBe(OfflineQueue);
  expect(client.OfflineQueueError).toBeDefined();
  expect(client.DEFAULT_OFFLINE_QUEUE_LIMITS).toBeDefined();
});
