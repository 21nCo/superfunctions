import { serialize } from "node:v8";
import { assertionFrames } from "../src/runner/assertion-transport.js";
import {
  applyTransportOps,
  encodeGraph,
  resolveTransportValue,
  snapshotGraph,
  TRANSPORT_CHUNK_BYTES,
} from "../src/runner/response-transport.js";

it("streams a shared caller object in bounded frames and omits an unsupported root", async () => {
  const caller = { text: "sample".repeat(90_000) };
  const objects: object[] = [];
  const texts: string[][] = [];
  let frames = 0;

  const { roots, live } = await encodeGraph(
    [caller, new Uint8Array([0, 1]), { shared: caller }],
    (ops) => {
      expect(serialize({ kind: "ops", ops }).byteLength).toBeLessThanOrEqual(TRANSPORT_CHUNK_BYTES);
      applyTransportOps(objects, ops, texts);
      frames += 1;
    },
    async () => {},
  );

  const [copy, unsupported, holder] = roots.map((root) => resolveTransportValue(objects, root, texts));
  expect(frames).toBeGreaterThan(1);
  expect(copy).toEqual(caller);
  expect(unsupported).toBeUndefined();
  expect((holder as { shared: object }).shared).toBe(copy);
  expect(live.filter((value) => value === caller)).toHaveLength(1);
});

it("keeps a failed assertion reportable when its diagnostic exceeds the frame budget", () => {
  const frames = [...assertionFrames([{ name: "sample", passed: false, actual: new Uint8Array(200_000) }])];

  expect(frames.flat()).toMatchObject([{
    name: "sample", passed: false, actual: "[value too large or cannot be reported]",
  }]);
  for (const assertions of frames) {
    expect(serialize({ kind: "assertions", assertions }).byteLength).toBeLessThanOrEqual(TRANSPORT_CHUNK_BYTES);
  }
});

it("applies collection reinsertion as an indivisible edit", () => {
  const original = new Map([["first", 1], ["last", 2]]);
  const worker = new Map(original);
  const collect = snapshotGraph([worker]);
  worker.set("added", 3);
  worker.delete("last");
  worker.set("last", 4);
  const { edits, skipped } = collect();

  expect(skipped).toBe(0);
  for (const op of edits) {
    applyTransportOps([original], [op]);
    expect(original.has("last")).toBe(true);
  }
  expect([...original]).toEqual([["first", 1], ["added", 3], ["last", 4]]);
});

it("copies and edits Date and URL data through their native accessors", async () => {
  const href = Object.getOwnPropertyDescriptor(URL.prototype, "href")!;
  const date = new Date(100);
  const url = new URL("https://example.test/start");
  for (const [object, key] of [[date, "getTime"], [date, "setTime"], [url, "href"]] as const) {
    Object.defineProperty(object, key, {
      get() { throw new Error("custom getter"); },
      set() { throw new Error("custom setter"); },
    });
  }
  const objects: object[] = [];
  await encodeGraph([date, url], (ops) => { applyTransportOps(objects, ops); }, async () => {});
  const collect = snapshotGraph(objects);

  Date.prototype.setTime.call(objects[0], 200);
  href.set!.call(objects[1], "https://example.test/finish");
  const { edits, skipped } = collect();

  expect(skipped).toBe(0);
  expect(applyTransportOps([date, url], edits)).toBe(0);
  expect(Date.prototype.getTime.call(date)).toBe(200);
  expect(href.get!.call(url)).toBe("https://example.test/finish");
});
