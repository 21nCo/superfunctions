import { applyTransportOps, chunkOps, encodeGraph, snapshotGraph, type PendingArrayEdits } from "../src/runner/response-transport.js";

it.each([
  ["without an append", [], [1, 2]],
  ["with one appended entry", [5], [1, 2, 5]],
  ["with multiple appended entries", [5, 6], [1, 2, 5, 6]],
])("replays a shortening %s", (_name, appended, expected) => {
  const worker = [1, 2, 3, 4];
  const live = [...worker];
  const collect = snapshotGraph([worker]);
  worker.length = 2;
  live.push(...appended);

  const { edits, skipped } = collect();
  expect(skipped).toBe(0);
  expect(applyTransportOps([live], edits)).toBe(0);
  expect(live).toStrictEqual(expected);
});

it("refuses a second shortening without a revision map even after a fresh snapshot", () => {
  const live = [1, 2, 3, 4];
  for (const refused of [0, 1]) {
    const worker = [...live];
    const collect = snapshotGraph([worker]);
    worker.pop();

    expect(applyTransportOps([live], collect().edits)).toBe(refused);
    expect(live).toStrictEqual([1, 2, 3]);
  }
});

it("preserves a hole and an own accessor in the appended suffix without invoking the accessor", () => {
  const worker = [1, 2, 3, 4];
  const live = [...worker];
  const collect = snapshotGraph([worker]);
  const get = vi.fn(() => 6);
  Object.defineProperty(live, 5, { get, configurable: true });
  const original = Object.getOwnPropertyDescriptor(live, 5);
  worker.length = 2;

  expect(applyTransportOps([live], collect().edits)).toBe(0);
  expect(live).toHaveLength(4);
  expect(Object.hasOwn(live, 2)).toBe(false);
  expect(Object.getOwnPropertyDescriptor(live, 3)).toEqual(original);
  expect(get).not.toHaveBeenCalled();
});

it.each(["property", "index"] as const)("skips a %s made hidden or replaced with an accessor", (kind) => {
  const make = () => kind === "index" ? ["hidden", "accessor", "same"] : { a: "hidden", b: "accessor", c: "same" };
  const [hidden, accessor, same] = kind === "index" ? ["0", "1", "2"] : ["a", "b", "c"];
  const worker = make();
  const live = make();
  const collect = snapshotGraph([worker]);
  const get = vi.fn(() => "getter value");
  Object.defineProperty(worker, hidden, { enumerable: false, value: "changed" });
  Object.defineProperty(worker, same, { enumerable: false });
  Object.defineProperty(worker, accessor, { get });

  const { edits, skipped } = collect();
  expect(skipped).toBe(3);
  expect(applyTransportOps([live], edits)).toBe(0);
  expect(Object.getOwnPropertyDescriptors(live)).toEqual(Object.getOwnPropertyDescriptors(make()));
  expect(get).not.toHaveBeenCalled();
});

it.each([
  ["shortening", 2, [10, 20, 6]],
  ["growth", 4, [10, 20, 3, 4]],
] as const)("preserves live values across descriptor edits and array %s", (resize, count, expected) => {
  const worker = [1, 2, 3, 4];
  const live = [10, 20, 3, 4];
  const collect = snapshotGraph([worker]);
  const get = vi.fn(() => 200);
  Object.defineProperty(worker, 0, { enumerable: false });
  if (resize === "shortening") {
    Object.defineProperty(worker, 1, { enumerable: false });
    worker.length = 2;
    live.push(6);
  } else {
    Object.defineProperty(worker, 1, { get });
    worker.push(5);
  }

  const { edits, skipped } = collect();
  expect(skipped).toBe(count);
  expect(applyTransportOps([live], edits)).toBe(0);
  expect(live).toStrictEqual(expected);
  expect(get).not.toHaveBeenCalled();
});

async function captureArray(live: number[]) {
  const copies: object[] = [];
  const graph = await encodeGraph([live], (ops) => { applyTransportOps(copies, ops); }, async () => {});
  return { graph, worker: copies[0] as number[], collect: snapshotGraph(copies) };
}

it.each([
  ["shift", "hidden", 4],
  ["shift", "accessor", 4],
  ["unshift", "hidden", 6],
  ["unshift", "accessor", 6],
] as const)("skips the whole resize when %s moves an entry before a %s descriptor edit", (operation, descriptor, count) => {
  const live = [1, 2, 3, 4];
  const worker = [...live];
  const collect = snapshotGraph([worker]);
  const get = vi.fn(() => 100);
  if (operation === "shift") worker.shift();
  else worker.unshift(0);
  Object.defineProperty(worker, 0, descriptor === "hidden" ? { enumerable: false } : { get });

  const { edits, skipped } = collect();
  expect(edits).toEqual([]);
  expect(skipped).toBe(count);
  expect(applyTransportOps([live], edits)).toBe(0);
  expect(live).toStrictEqual([1, 2, 3, 4]);
  expect(get).not.toHaveBeenCalled();
});

it.each([
  { entries: [1, 2], index: 0, insert: false, count: 2 },
  { entries: [1, 2, 3, 4], index: 2, insert: false, count: 2 },
  { entries: [1, 2, 3], index: 2, insert: true, count: 3 },
])("keeps $entries when a getter conceals a splice at $index", ({ entries, index, insert, count }) => {
  const worker = [...entries];
  const live = [...entries];
  const collect = snapshotGraph([worker]);
  if (insert) worker.splice(index, 0, 9);
  else worker.splice(index, 1);
  const moved = worker[index];
  const get = vi.fn(() => moved);
  Object.defineProperty(worker, index, { get });

  const { edits, skipped } = collect();
  expect(skipped).toBe(count);
  expect(applyTransportOps([live], edits)).toBe(0);
  expect(live).toStrictEqual(entries);
  expect(get).not.toHaveBeenCalled();
});

it.each(["grow", "reorder"] as const)("refuses a %s interrupted by a shortening between edit frames", async (operation) => {
  const original = Array.from({ length: 6000 }, (_, index) => index + 1);
  const live = [...original];
  const first = await captureArray(live);
  const second = await captureArray(live);
  if (operation === "grow") first.worker.unshift(0);
  else first.worker.reverse();
  second.worker.pop();

  const { edits, skipped } = first.collect();
  const frames = [...chunkOps(edits)];
  expect(skipped).toBe(0);
  expect(frames.length).toBeGreaterThan(1);

  const pending: PendingArrayEdits = new Map();
  const refused = vi.fn();
  const apply = (frame: typeof edits) => applyTransportOps(first.graph.live, frame, [], refused, pending,
    first.graph.arrayShrinkRevisions);
  expect(apply(frames[0])).toBe(0);
  expect(live).toStrictEqual(original);

  expect(applyTransportOps(second.graph.live, second.collect().edits, [], undefined, undefined,
    second.graph.arrayShrinkRevisions)).toBe(0);
  const count = frames.slice(1).reduce((total, frame) => total + apply(frame), 0);
  expect(count).toBe(edits.length);
  expect(refused).toHaveBeenCalledTimes(count);
  expect(pending.size).toBe(0);
  expect(live).toStrictEqual(original.slice(0, -1));

  const uninterrupted = [...original];
  for (const frame of frames) expect(applyTransportOps([uninterrupted], frame, [], undefined, pending)).toBe(0);
  expect(pending.size).toBe(0);
  expect(uninterrupted).toStrictEqual(first.worker);
});

it.each(["grow", "reorder", "shorten"] as const)("replays a framed %s without an explicit pending map", (operation) => {
  const live = Array.from({ length: 6000 }, (_, index) => index + 1);
  const worker = [...live];
  const collect = snapshotGraph([worker]);
  if (operation === "grow") worker.unshift(0);
  if (operation === "reorder") worker.reverse();
  if (operation === "shorten") worker.shift();

  const frames = [...chunkOps(collect().edits)];
  expect(frames.length).toBeGreaterThan(1);
  const objects = [live];
  const texts: string[][] = [];
  for (const frame of frames) expect(applyTransportOps(objects, frame, texts)).toBe(0);
  expect(live).toStrictEqual(worker);
});

it("keeps staged edits separate for streams that share an object table", () => {
  const live = [1, 2, 3];
  const objects = [live];
  const firstTexts: string[][] = [];
  const secondTexts: string[][] = [];
  expect(applyTransportOps(objects, [["P", 0, 0, 10]], firstTexts)).toBe(0);
  expect(applyTransportOps(objects, [["p", 0, 1, 20]], secondTexts)).toBe(0);
  expect(live).toStrictEqual([1, 20, 3]);

  expect(applyTransportOps(objects, [["p", 0, 2, 30]], firstTexts)).toBe(0);
  expect(live).toStrictEqual([10, 20, 30]);
});

it("throws if a call without a texts table or pending map leaves edits staged", () => {
  const live = [1, 2];
  expect(() => applyTransportOps([live], [["P", 0, 0, 10]])).toThrow("Incomplete array changes in script edits");
  expect(live).toStrictEqual([1, 2]);
});

it.each(["write", "delete", "resize"] as const)("refuses a stale indexed %s after shortening relocates an append", async (edit) => {
  const live = [1, 2, 3, 4];
  const first = await captureArray(live);
  const second = await captureArray(live);
  first.worker.length = 2;
  if (edit === "delete") delete second.worker[2];
  else if (edit === "resize") second.worker.push(6);
  else second.worker[2] = 30;
  live.push(5);

  expect(applyTransportOps(first.graph.live, first.collect().edits, [], undefined, undefined,
    first.graph.arrayShrinkRevisions)).toBe(0);
  expect(live).toStrictEqual([1, 2, 5]);

  const { edits, skipped } = second.collect();
  expect(skipped).toBe(0);
  expect(edits).toHaveLength(edit === "resize" ? 2 : 1);
  const refused = vi.fn();
  expect(applyTransportOps(second.graph.live, edits, [], refused, undefined,
    second.graph.arrayShrinkRevisions)).toBe(edits.length);
  expect(refused).toHaveBeenCalledTimes(edits.length);
  expect(live).toStrictEqual([1, 2, 5]);
});

it.each([
  { operation: "truncate", append: [5], expected: [1, 2, 5] },
  { operation: "shift", append: [5, 6], expected: [2, 3, 4, 5, 6] },
] as const)("keeps appended entries when two scripts $operation the same snapshot", async ({ operation, append, expected }) => {
  const live = [1, 2, 3, 4];
  const first = await captureArray(live);
  const second = await captureArray(live);
  live.push(...append);

  for (const { worker } of [first, second]) {
    if (operation === "shift") worker.shift();
    else worker.length = 2;
  }
  expect(applyTransportOps(first.graph.live, first.collect().edits, [], undefined, undefined,
    first.graph.arrayShrinkRevisions)).toBe(0);
  expect(live).toStrictEqual(expected);

  const refused = vi.fn();
  const shrinks: PendingArrayEdits = new Map();
  let count = 0;
  for (const op of second.collect().edits) {
    count += applyTransportOps(second.graph.live, [op], [], refused, shrinks, second.graph.arrayShrinkRevisions);
  }
  expect(count).toBe(1);
  expect(shrinks.size).toBe(0);
  expect(refused).toHaveBeenCalledExactlyOnceWith(live, expect.any(Array));
  expect(live).toStrictEqual(expected);

  const fresh = await captureArray(live);
  fresh.worker.length = 2;
  expect(applyTransportOps(fresh.graph.live, fresh.collect().edits, [], undefined, undefined,
    fresh.graph.arrayShrinkRevisions)).toBe(0);
  expect(live).toStrictEqual(expected.slice(0, 2));
});

it("replays growth, a property deletion, and edits to distinct indices", () => {
  const live = [1, 2];
  const first = [1, 2];
  const second = [1, 2];
  const workerProps = { drop: true } as { drop?: boolean };
  const liveProps = { ...workerProps, keep: true };
  const collectFirst = snapshotGraph([first, workerProps]);
  const collectSecond = snapshotGraph([second]);
  first[0] = 10;
  first[4] = 5;
  delete workerProps.drop;
  second[1] = 20;

  expect(applyTransportOps([live, liveProps], collectFirst().edits)).toBe(0);
  expect(applyTransportOps([live], collectSecond().edits)).toBe(0);
  expect(live).toStrictEqual([10, 20, , , 5]);
  expect(liveProps).toEqual({ keep: true });
});

it.each([
  ["sealed", (array: number[]) => Object.seal(array)],
  ["fixed length", (array: number[]) => Object.defineProperty(array, "length", { writable: false })],
])("keeps all index values when a %s array refuses shortening across frames", (_name, lock) => {
  const worker = [1, 2, 3, 4];
  const live = lock([...worker]);
  const liveProps = { changed: false };
  const workerProps = { ...liveProps };
  const collect = snapshotGraph([worker, workerProps]);
  worker.shift();
  workerProps.changed = true;
  const { edits, skipped } = collect();
  expect(skipped).toBe(0);
  expect(edits.length).toBeGreaterThan(2);

  const objects = [live, liveProps];
  const shrinks: PendingArrayEdits = new Map();
  const refused = vi.fn();
  let count = 0;
  // A frame boundary can appear between any two operations.
  for (const op of edits) count += applyTransportOps(objects, structuredClone([op]), [], refused, shrinks);
  expect(shrinks.size).toBe(0);
  expect(count).toBe(1);
  expect(refused).toHaveBeenCalledExactlyOnceWith(live, expect.any(Array));
  expect(live).toStrictEqual([1, 2, 3, 4]);
  expect(liveProps.changed).toBe(true);
});

it("applies the moved indices and preserves appends when the shortened array accepts the edits", () => {
  const worker = [1, 2, 3, 4];
  const live = [...worker];
  const collect = snapshotGraph([worker]);
  worker.shift();
  delete worker[1];

  const { edits, skipped } = collect();
  expect(skipped).toBe(0);
  const objects = [live];
  const shrinks: PendingArrayEdits = new Map();
  expect(applyTransportOps(objects, edits.slice(0, 1), [], undefined, shrinks)).toBe(0);
  expect(live).toStrictEqual([1, 2, 3, 4]);
  live.push(5);
  expect(applyTransportOps(objects, edits.slice(1), [], undefined, shrinks)).toBe(0);
  expect(live).toStrictEqual([2, , 4, 5]);
});
