import { describe, expect, it, vi } from "vitest";

import { LangFn } from "../src/client.js";
import { TraceNotFoundError, ValidationError } from "../src/core/errors.js";
import { tokenUsage } from "../src/core/types.js";
import { MockChatModel } from "../src/models/mock.js";
import { CostMeter } from "../src/observability/cost-meter.js";
import { TraceStorage } from "../src/observability/storage.js";
import { normalizeStream } from "../src/streaming/sse.js";
import { Tracer } from "../src/observability/tracer.js";

class InMemoryAdapter {
  traces: Record<string, unknown>[] = [];
  spans: Record<string, unknown>[] = [];
  feedback: Record<string, unknown>[] = [];

  async create(params: { model: string; data: Record<string, unknown> }) {
    this.table(params.model).push(params.data);
    return params.data;
  }

  async findOne(params: { model: string; where: Array<{ field: string; value: unknown }> }) {
    return this.table(params.model).find((row) =>
      params.where.every((clause) => row[clause.field] === clause.value)
    ) ?? null;
  }

  async upsert(params: {
    model: string;
    where: Array<{ field: string; value: unknown }>;
    create: Record<string, unknown>;
  }) {
    return (await this.findOne(params)) ?? this.create({ model: params.model, data: params.create });
  }

  async findMany(params: {
    model: string;
    where?: Array<{ field: string; value: unknown }>;
    orderBy?: Array<{ field: string; direction: "asc" | "desc" }>;
  }) {
    const rows = this.table(params.model).filter((row) =>
      (params.where ?? []).every((clause) => row[clause.field] === clause.value)
    );
    if (params.orderBy?.[0]) {
      const [{ field, direction }] = params.orderBy;
      rows.sort((left, right) => {
        const leftValue = Number(left[field] ?? 0);
        const rightValue = Number(right[field] ?? 0);
        return direction === "desc" ? rightValue - leftValue : leftValue - rightValue;
      });
    }
    return rows;
  }

  private table(name: string) {
    if (name === "langfn_traces") return this.traces;
    if (name === "langfn_trace_spans") return this.spans;
    if (name === "langfn_trace_feedback") return this.feedback;
    throw new Error(`Unknown table ${name}`);
  }
}

describe("streaming and observability", () => {
  it("preserves the provider error when recording the failed span also fails", async () => {
    const providerError = new Error("provider unavailable");
    const tracer = new Tracer({
      storage: {
        saveSpan: async () => { throw new Error("telemetry unavailable"); }
      } as never
    });

    const result = await tracer.trace("provider.call", {}, async () => {
      throw providerError;
    }).catch((error: unknown) => error);

    expect(result).toBe(providerError);
  });

  it("keeps generated spans best-effort around successful operations", async () => {
    const invoked: string[] = [];
    const startFailure = new Tracer({
      exporter: {
        export: async (_name, payload) => {
          if (payload.phase === "start") throw new Error("start unavailable");
        }
      }
    });
    await expect(startFailure.trace("provider.call", {}, async () => {
      invoked.push("start");
      return "ok";
    })).resolves.toBe("ok");

    const finishFailure = new Tracer({
      storage: { saveSpan: async () => { throw new Error("finish unavailable"); } } as never
    });
    await expect(finishFailure.trace("provider.call", {}, async () => {
      invoked.push("finish");
      return "ok";
    })).resolves.toBe("ok");

    const noSpanStorage = new Tracer({ storage: {} as never });
    await expect(noSpanStorage.trace("provider.call", {}, async () => {
      invoked.push("optional");
      return "ok";
    })).resolves.toBe("ok");
    expect(invoked).toEqual(["start", "finish", "optional"]);
  });

  it("serializes falsy span failures and redacts stored span records", async () => {
    const spans: Array<Record<string, unknown>> = [];
    const tracer = new Tracer({
      storage: { saveSpan: async (span: Record<string, unknown>) => { spans.push(span); } } as never,
      redactionKeys: ["message"]
    });

    for (const error of [null, 0, false]) {
      await tracer.trace("provider.call", {}, async () => { throw error; }).catch(() => undefined);
    }

    expect(spans).toHaveLength(3);
    expect(spans.map((span) => span.status)).toEqual(["error", "error", "error"]);
    expect(spans.map((span) => span.error)).toEqual([
      { message: "***REDACTED***" },
      { message: "***REDACTED***" },
      { message: "***REDACTED***" }
    ]);
  });

  it("keeps generated stream span failures from replacing provider events", async () => {
    for (const phase of ["start", "end"]) {
      const client = new LangFn({
        model: new MockChatModel({
          streams: [[
            { type: "content", content: "ok", delta: "ok" },
            { type: "end", finish_reason: "stop" }
          ]]
        }),
        observability: {
          enabled: true,
          exporter: {
            export: async (_name, payload) => {
              if (payload.phase === phase) throw new Error(`${phase} unavailable`);
            }
          }
        }
      });

      await expect(collect(client.stream("hello"))).resolves.toEqual([
        expect.objectContaining({ type: "content", content: "ok" }),
        expect.objectContaining({ type: "end" })
      ]);
    }
  });

  it("normalizes the canonical stream taxonomy and enforces terminal events", async () => {
    const client = new LangFn({
      model: new MockChatModel({
        streams: [[
          { type: "content", delta: "Hel", content: "Hel" },
          { type: "content", delta: "lo", content: "lo" },
          { type: "tool_call", id: "call_1", toolName: "lookup_weather", args: { city: "Paris" } },
          { type: "tool_result", toolCallId: "call_1", result: { temperatureC: 18 } },
          { type: "reasoning", step: "1", thinking: "Need weather data" },
          { type: "trace_event", span: "langfn.provider.stream", metadata: { phase: "mid" } },
          { type: "token_usage", prompt_tokens: 3, completion_tokens: 2 },
          { type: "end", finish_reason: "stop" }
        ]]
      })
    });

    const events = await collect(client.stream("hello"));
    expect(events.map((event) => event.type)).toEqual([
      "content",
      "content",
      "tool_call",
      "tool_result",
      "reasoning",
      "trace_event",
      "token_usage",
      "end"
    ]);
    expect(new Set(events.map((event) => event.traceId ?? event.trace_id)).size).toBe(1);
    expect(events.at(-1)?.type).toBe("end");

    await expect(
      (async () => {
        const broken = normalizeStream(
          (async function* () {
            yield { type: "end", finish_reason: "stop" };
            yield { type: "content", content: "oops", delta: "oops" };
          })(),
          "trace-test"
        );
        for await (const _event of broken) {
          // exhaust the generator
        }
      })()
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("terminates cancelled and timed out streams with canonical error events", async () => {
    const timeoutClient = new LangFn({
      model: new MockChatModel({
        streams: [[
          {
            type: "content",
            content: "late",
            delta: "late"
          }
        ]],
        complete: async () => ({ content: "unused" })
      })
    }).withModel("custom", {
      stream: async function* () {
        await new Promise((resolve) => setTimeout(resolve, 25));
        yield { type: "content", content: "late", delta: "late" };
      }
    });

    const timeoutEvents = await collect(timeoutClient.stream("slow", { timeout: 5 }));
    expect(timeoutEvents).toHaveLength(1);
    expect(timeoutEvents[0]).toMatchObject({ type: "error", error: { code: "PROVIDER_TIMEOUT" } });
  });

  it("emits one terminal error when trace persistence fails after provider completion", async () => {
    const client = new LangFn({
      model: new MockChatModel({ responses: ["done"] }),
      observability: {
        enabled: true,
        traceStorage: {
          saveTrace: async () => { throw new Error("trace unavailable"); },
          findMany: async () => [],
        },
      },
    });

    const events = await collect(client.stream("hello"));
    expect(events.filter((event) => event.type === "end" || event.type === "error"))
      .toEqual([expect.objectContaining({ type: "error" })]);
    expect(events.some((event) => event.type === "end")).toBe(false);
  });

  it("preserves a provider terminal error when trace persistence also fails", async () => {
    const providerError = { code: "PROVIDER_FAILED", message: "model unavailable" };
    const client = new LangFn({
      model: new MockChatModel({
        streams: [[{ type: "error", error: providerError }]],
      }),
      observability: {
        enabled: true,
        traceStorage: {
          saveTrace: async () => { throw new Error("trace unavailable"); },
          findMany: async () => [],
        },
      },
    });

    const events = await collect(client.stream("hello"));
    expect(events.filter((event) => event.type === "end" || event.type === "error"))
      .toEqual([expect.objectContaining({ type: "error", error: providerError })]);
  });

  it("persists structured provider terminal errors on the stream span", async () => {
    const adapter = new InMemoryAdapter();
    const providerError = { code: "PROVIDER_FAILED", message: "model unavailable" };
    const client = new LangFn({
      model: new MockChatModel({
        streams: [[{ type: "error", error: providerError }]],
      }),
      observability: {
        enabled: true,
        traceStorage: new TraceStorage(adapter as never),
      },
    });

    await collect(client.stream("hello"));

    expect(adapter.spans).toContainEqual(expect.objectContaining({
      status: "error",
      error: providerError,
    }));
  });

  it("persists fresh traces and idempotent feedback through shared storage", async () => {
    const adapter = new InMemoryAdapter();
    const storage = new TraceStorage(adapter as never);
    const client = new LangFn({
      model: new MockChatModel({ responses: ["one", "two"] }),
      observability: {
        enabled: true,
        traceStorage: storage
      }
    });

    const first = await client.complete("first");
    const second = await client.complete("second");
    expect(first.traceId).not.toBe(second.traceId);

    const traces = await client.getTraces();
    expect(traces).toHaveLength(2);

    await client.feedback({ traceId: second.traceId, clientKey: "web-1", rating: 5 });
    await client.feedback({ traceId: second.traceId, clientKey: "web-1", rating: 5 });
    expect(await storage.listFeedback(second.traceId!)).toHaveLength(1);

    await expect(client.feedback({ traceId: "missing", rating: 1 })).rejects.toBeInstanceOf(TraceNotFoundError);
  });

  it("orders trace pages by createdAt with a storage id tie-breaker", async () => {
    const findMany = vi.fn(async () => []);
    await new TraceStorage({ findMany } as never).findMany({ tenantId: "tenant", limit: 2, offset: 4 });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      limit: 2,
      offset: 4,
      orderBy: [{ field: "createdAt", direction: "desc" }, { field: "id", direction: "desc" }]
    }));
  });

  it("continues trace pages after a keyset boundary with bounded queries", async () => {
    const tie = { id: "b", traceId: "b", createdAt: 3 };
    const older = { id: "z", traceId: "z", createdAt: 2 };
    const findMany = vi.fn(async (params: { where: Array<{ field: string }> }) =>
      params.where.some((clause) => clause.field === "id") ? [tie] : [older]
    );
    const storage = new TraceStorage({ findMany } as never);
    const before = { createdAt: 3, id: "c" };
    expect(await storage.findMany({ tenantId: "tenant", limit: 2, before })).toEqual([tie, older]);
    expect(findMany).toHaveBeenNthCalledWith(1, expect.objectContaining({
      limit: 2,
      where: [
        { field: "tenantId", operator: "eq", value: "tenant" },
        { field: "createdAt", operator: "eq", value: 3 },
        { field: "id", operator: "lt", value: "c" }
      ],
      orderBy: [{ field: "id", direction: "desc" }]
    }));
    expect(findMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
      limit: 1,
      where: [{ field: "tenantId", operator: "eq", value: "tenant" }, { field: "createdAt", operator: "lt", value: 3 }],
      orderBy: [{ field: "createdAt", direction: "desc" }, { field: "id", direction: "desc" }]
    }));
    // A page filled by ties never runs the second query.
    findMany.mockClear();
    expect(await storage.findMany({ tenantId: "tenant", limit: 1, before })).toEqual([tie]);
    expect(findMany).toHaveBeenCalledTimes(1);
    await expect(storage.findMany({ limit: 1, offset: 2, before })).rejects.toBeInstanceOf(TypeError);
    for (const invalid of [{ createdAt: Number.NaN, id: "c" }, { createdAt: Number.POSITIVE_INFINITY, id: "c" }, { createdAt: Number.MAX_SAFE_INTEGER + 1, id: "c" }, { createdAt: 1e18 + 128, id: "c" }, { createdAt: "3", id: "c" }, { createdAt: BigInt(3), id: "c" }, { createdAt: 3, id: 7 }]) {
      await expect(storage.findMany({ limit: 1, before: invalid as never })).rejects.toBeInstanceOf(TypeError);
    }
  });

  it("redacts stored and exported observability payloads and enforces budgets", async () => {
    const adapter = new InMemoryAdapter();
    const storage = new TraceStorage(adapter as never);
    const watchEvents: Array<Record<string, unknown>> = [];
    const exporterEvents: Array<Record<string, unknown>> = [];
    const otlpEvents: Array<Record<string, unknown>> = [];
    const client = new LangFn({
      model: new MockChatModel({
        responses: ["ok"],
        usage: { prompt_tokens: 1000, completion_tokens: 0 }
      }),
      observability: {
        enabled: true,
        traceStorage: storage,
        costMeter: new CostMeter({ prices: { mock: { "mock-1": { prompt: 1.0, completion: 0.0 } } } }),
        budgets: { perRequestUsd: 0.5 },
        watchfn: {
          track(_name, payload) {
            watchEvents.push(payload);
          }
        },
        exporter: {
          async export(_name, payload) {
            exporterEvents.push(payload);
          }
        },
        otlpExporter: {
          async export(payload) {
            otlpEvents.push(payload);
          }
        },
        redactionKeys: ["apiKey", "email"]
      }
    });

    await expect(
      client.complete("secret", {
        metadata: {
          apiKey: "secret",
          email: "user@example.com"
        }
      })
    ).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });

    const budgetOkClient = new LangFn({
      model: new MockChatModel({
        responses: ["ok"],
        usage: tokenUsage(1, 1)
      }),
      observability: {
        enabled: true,
        traceStorage: storage,
        costMeter: new CostMeter({ prices: { mock: { "mock-1": { prompt: 0.1, completion: 0.1 } } } }),
        budgets: { perRequestUsd: 1.0 },
        watchfn: {
          track(_name, payload) {
            watchEvents.push(payload);
          }
        },
        exporter: {
          async export(_name, payload) {
            exporterEvents.push(payload);
          }
        },
        otlpExporter: {
          async export(payload) {
            otlpEvents.push(payload);
          }
        },
        redactionKeys: ["apiKey", "email"]
      }
    });

    await budgetOkClient.complete("secret", {
      metadata: {
        apiKey: "secret",
        email: "user@example.com"
      }
    });

    const traceRow = adapter.traces.at(-1) as Record<string, unknown>;
    expect(JSON.stringify(traceRow.metadata)).not.toContain("user@example.com");
    expect(JSON.stringify(traceRow.metadata)).toContain("***REDACTED***");
    expect(String(traceRow.input)).not.toContain("user@example.com");
    expect(String(traceRow.input)).toContain("***REDACTED***");
    expect(JSON.stringify(watchEvents)).toContain("***REDACTED***");
    expect(JSON.stringify(exporterEvents)).toContain("***REDACTED***");
    expect(JSON.stringify(otlpEvents)).toContain("***REDACTED***");
  });
});

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of iterable) {
    values.push(value);
  }
  return values;
}

it('rejects streaming usage above the per-request budget before end', async () => {
  const model = { provider: 'mock', model: 'mock-1', async *stream() { yield { type: 'token_usage', prompt_tokens: 1000, completion_tokens: 0 }; yield { type: 'end', finish_reason: 'stop' }; } } as any;
  const client = new LangFn({ model, observability: { costMeter: new CostMeter({ prices: { mock: { 'mock-1': { prompt: 1, completion: 0 } } } }), budgets: { perRequestUsd: 0.5 } } });
  const events = []; for await (const event of client.stream('hello')) events.push(event);
  expect(events.some(event => event.type === 'error' && event.error.code === 'BUDGET_EXCEEDED')).toBe(true);
  expect(events.some(event => event.type === 'end')).toBe(false);
  expect(events.at(-1)?.type).toBe('error');
});
