import type { StorageAdapter } from '../storage/adapter';
import type { MemoryDatabase } from '../storage/pg/database';
import { AddMemoryInput, AddMemoryResult, ForgetSourceInput, ForgetSourceResult, SearchMemoryInput, SearchMemoryResult, UpsertDocumentInput, UpsertDocumentResult } from './types';

export interface MemoryFnConfig {
  storage: {
    kind: 'pg' | 'qdrant' | 'sqlite' | 'memory' | 'adapter';
    adapter?: StorageAdapter;
    /**
     * For `kind: 'pg'`, instead of `url`: a `@superfunctions/db` database on Postgres
     * (its Drizzle or Kysely adapter). The caller owns the connection, so
     * `memory.close()` leaves it open. Row namespaces of `@superfunctions/db` do not
     * apply; MemoryFn separates tenants by `tenant_id`.
     */
    database?: MemoryDatabase;
    /**
     * For `kind: 'pg'`: a connection that MemoryFn opens with the first storage call
     * and closes with `memory.close()`.
     * @deprecated Pass a `@superfunctions/db` database as `database`. A URL keeps working.
     */
    url?: string;
    path?: string; // for sqlite
    dbAdapter?: 'drizzle' | 'prisma' | 'kysely';
    connection?: any; // generic connection options
    collectionName?: string;
    vectorDims?: number;
    pool?: {
      min?: number;
      max?: number;
      idleTimeoutMillis?: number;
    };
  };
  graph?: {
    kind: 'neo4j';
    url: string;
    username?: string;
    password?: string;
  };
  llm?: {
    provider: 'openai';
    model: string;
    apiKey?: string;
    temperature?: number;
    maxTokens?: number;
  };
  embedder?: {
    provider: 'openai';
    model: string;
    apiKey?: string;
    dims?: number;
    batchSize?: number;
  };
  reranker?: {
    provider: 'cohere' | 'hf';
    model: string;
    apiKey?: string;
  };
  observability?: {
    watchfn?: any; // Replace with actual WatchFn type
    traceAll?: boolean;
    logPrompts?: boolean;
    logResults?: boolean;
    metrics?: {
      enabled: boolean;
      trackCosts?: boolean;
      trackLatency?: boolean;
    };
    costTracking?: {
      llm?: Record<string, { input: number; output: number }>;
      embeddings?: Record<string, number>;
    };
  };
  policies?: {
    /** Redaction is not implemented; explicitly configured values are rejected. */
    redaction?: never;
    maxMemoriesPerContainer?: never;
    maxMemorySizeBytes?: never;
  };
  cache?: {
    enabled: boolean;
    ttl: number;
    maxSize: number;
  };
  retry?: {
    maxRetries: number;
    backoff: 'exponential' | 'linear';
  };
  apiKey?: string; // For client/SDK usage
  baseUrl?: string; // For client/SDK usage
}

export interface IMemoryFn {
  add(input: AddMemoryInput): Promise<AddMemoryResult>;
  search(input: SearchMemoryInput): Promise<SearchMemoryResult>;
  /**
   * Optional so an add/search-only implementation still satisfies IMemoryFn;
   * MemoryFn implements both. Without them the document routes answer 501.
   */
  upsertDocument?(input: UpsertDocumentInput): Promise<UpsertDocumentResult>;
  forgetBySource?(input: ForgetSourceInput): Promise<ForgetSourceResult>;
  // update, delete, getProfile, etc.
}

export function validateMemoryPolicies(config: MemoryFnConfig): void {
  if (config.policies?.redaction !== undefined) {
    throw new Error('MEMORY_REDACTION_UNSUPPORTED');
  }
  if (config.policies?.maxMemoriesPerContainer !== undefined || config.policies?.maxMemorySizeBytes !== undefined) {
    throw new Error('MEMORY_LIMITS_UNSUPPORTED');
  }
}
