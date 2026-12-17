import assert from "node:assert/strict";
import test from "node:test";
import { RingBuffer } from "../src/utils/ring-buffer.ts";

function expectStats(buffer, window, count, exact) {
  assert.deepEqual(buffer.queryWithStats(window), { events: [], evictions: { count, exact } });
}

test("reports an overwrite at the inclusive window start while retaining the same 500 rows", () => {
  const window = { since: 100, until: 200 };
  const retained = Array.from({ length: 500 }, (_, index) => ({ timestamp: 150, index }));
  for (const [timestamp, count] of [[100, 1], [99, 0]]) {
    const buffer = new RingBuffer(500, { trackEvictions: true });
    buffer.push({ timestamp, index: -1 });
    for (const row of retained) buffer.push(row);
    assert.deepEqual(buffer.queryWithStats(window), { events: retained, evictions: { count, exact: true } });
  }
});

test("distinguishes older ranges that are disjoint, contained or only partly covered, then resets", () => {
  const buffer = new RingBuffer(1, { trackEvictions: true });
  for (const timestamp of [200, 100, 150, ...Array(511).fill(300), 400]) buffer.push({ timestamp });

  const partial = { since: 150, until: 200 };
  const wrappedWindows = [
    [{ until: 99 }, 0, true],
    [{ since: 100, until: 200 }, 3, true],
    [partial, 1, false],
  ];
  for (const [window, count, exact] of wrappedWindows) expectStats(buffer, window, count, exact);

  buffer.clear();
  expectStats(buffer, partial, 0, true);
  buffer.push({ timestamp: 150 });
  buffer.push({ timestamp: 400 });
  expectStats(buffer, partial, 1, true);
});
