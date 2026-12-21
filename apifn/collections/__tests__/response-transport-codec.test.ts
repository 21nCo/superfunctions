import { serialize } from "node:v8";
import { assertionFrames } from "../src/runner/assertion-transport.js";
import {
  applyTransportOps,
  encodeGraph,
  resolveTransportValue,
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
