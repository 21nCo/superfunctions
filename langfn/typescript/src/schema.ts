import type { FieldSchema, TableSchema } from "@superfunctions/db";

function epoch(): FieldSchema {
  return {
    type: "datetime",
    required: true,
    dateValueType: "epoch-ms",
    dateStorageType: "epoch-ms-bigint"
  };
}

const storageSchemas = {
  traces: (): TableSchema[] => [
    {
      modelName: "langfn_traces",
      fields: {
        id: { type: "string", required: true },
        traceId: { type: "string", required: true, unique: true },
        tenantId: { type: "string" },
        userId: { type: "string" },
        kind: { type: "string" },
        provider: { type: "string" },
        model: { type: "string" },
        input: { type: "string" },
        output: { type: "string" },
        usage: { type: "json" },
        cost: { type: "json" },
        metadata: { type: "json" },
        status: { type: "string" },
        error: { type: "json" },
        createdAt: epoch()
      }
    },
    {
      modelName: "langfn_trace_spans",
      fields: {
        traceId: { type: "string", required: true },
        spanId: { type: "string", required: true },
        parentSpanId: { type: "string" },
        name: { type: "string", required: true },
        metadata: { type: "json" },
        status: { type: "string", required: true },
        startedAt: epoch(),
        endedAt: epoch(),
        error: { type: "json" }
      },
      indexes: [
        { name: "langfn_trace_spans_trace_span", fields: ["traceId", "spanId"], unique: true }
      ]
    },
    {
      modelName: "langfn_trace_feedback",
      fields: {
        id: { type: "string", required: true },
        traceId: { type: "string", required: true },
        clientKey: { type: "string" },
        tenantId: { type: "string" },
        userId: { type: "string" },
        scope: { type: "json" },
        rating: { type: "number", required: true },
        comment: { type: "string" },
        metadata: { type: "json" },
        createdAt: epoch()
      }
    }
  ],
  prompts: (): TableSchema[] => [
    {
      modelName: "langfn_prompts",
      fields: {
        id: { type: "string", required: true },
        name: { type: "string", required: true },
        version: { type: "string", required: true },
        template: { type: "string", required: true },
        variables: { type: "json", required: true },
        description: { type: "string" },
        tags: { type: "json", required: true },
        metadata: { type: "json", required: true },
        createdAt: epoch(),
        updatedAt: epoch()
      }
    }
  ],
  cache: (): TableSchema[] => [
    {
      modelName: "langfn_cache",
      fields: {
        key: { type: "string", required: true, unique: true },
        value: { type: "json" },
        namespace: { type: "string" },
        // ResponseCache stores seconds. The epoch codec preserves the supplied number.
        expiresAt: epoch(),
        createdAt: epoch()
      },
      indexes: [
        { name: "langfn_cache_key_namespace", fields: ["key", "namespace"], unique: true }
      ]
    }
  ],
  documents: (): TableSchema[] => [
    {
      modelName: "langfn_documents",
      fields: {
        id: { type: "string", required: true },
        content: { type: "string", required: true },
        embedding: { type: "json", required: true },
        metadata: { type: "json", required: true },
        namespace: { type: "string", required: true },
        createdAt: epoch()
      }
    }
  ]
};

export type LangFnSchemaPart = keyof typeof storageSchemas;

export interface LangFnSchemaOptions {
  include?: readonly LangFnSchemaPart[];
}

/** Describe the tables for the optional storage classes without opening a database. */
export function getSchema({ include }: LangFnSchemaOptions = {}): { version: 1; schemas: TableSchema[] } {
  const builders = include === undefined
    ? Object.values(storageSchemas)
    : [...new Set(include)].map((part) => storageSchemas[part]);
  return { version: 1, schemas: builders.flatMap((build) => build()) };
}
