import { describe, expect, it, vi } from 'vitest';
import { createRuntimeScope } from '../internal/runtime/scope';
import { createRuntimeService } from '../internal/runtime/service';
import type { RuntimeDefinition, RuntimeScopeOptions } from '../internal/runtime/types';

type CounterEvent = { readonly type: 'ADD'; readonly amount: number };

const counter: RuntimeDefinition<Record<string, never>, { count: number }, 'active', CounterEvent> = {
  id: 'trace-counter',
  initialState: 'active',
  initialContext: { count: 0 },
  transitions: {
    ADD: { reduce: ({ context, event }) => ({ context: { count: context.count + event.amount }, reason: 'added', action: 'add' }) },
  },
};

function run(options: Omit<RuntimeScopeOptions, 'id'>) {
  const sink = vi.fn();
  const service = createRuntimeService(counter, {}, {
    scope: createRuntimeScope({ id: 'trace-production', traceSink: sink, ...options }),
  });
  service.send({ type: 'ADD', amount: 1 });
  const count = service.getSnapshot().context.count;
  service.destroy();
  const trace = service.getTrace();
  return { sink, trace, count };
}

describe('runtime trace in production', () => {
  it.each([
    ['an explicit production scope', { mode: 'production' as const, traceLimit: 50 }],
    ['the default scope mode', {}],
  ])('discards trace records for %s even with a custom sink', (_label, options) => {
    const { sink, trace, count } = run(options);
    expect(count).toBe(1);
    expect(sink).not.toHaveBeenCalled();
    expect(trace).toEqual([]);
  });

  it('records trace records to the same sink outside production', () => {
    const { sink, trace } = run({ mode: 'development' });
    expect(trace.length).toBeGreaterThan(0);
    expect(sink).toHaveBeenCalledTimes(trace.length);
  });
});
