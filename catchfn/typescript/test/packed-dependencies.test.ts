import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const { assertPackedDependencies } = createRequire(import.meta.url)("../scripts/assert-packed-dependencies.cjs");
const allowed = {
  peerDependencies: { "@watchfn/browser": "0.0.4" },
  peerDependenciesMeta: { "@watchfn/browser": { optional: true } },
};

describe("packed CatchFn dependencies", () => {
  it("accepts only the optional WatchFn browser peer at 0.0.4", () => {
    expect(() => assertPackedDependencies({ ...allowed, dependencies: {}, optionalDependencies: {} })).not.toThrow();
  });

  it.each([
    { name: "no peer", fields: { peerDependencies: undefined }, error: "sole peer dependency" },
    { name: "another peer", fields: { peerDependencies: { "example-addon": "1.0.0" } }, error: "sole peer dependency" },
    { name: "another version", fields: { peerDependencies: { "@watchfn/browser": "0.0.5" } }, error: "exactly 0.0.4" },
    { name: "a required peer", fields: { peerDependenciesMeta: { "@watchfn/browser": { optional: false } } }, error: "mark @watchfn/browser as optional" },
    { name: "missing peer metadata", fields: { peerDependenciesMeta: undefined }, error: "mark @watchfn/browser as optional" },
    { name: "an extra peer", fields: { peerDependencies: { ...allowed.peerDependencies, "example-addon": "1.0.0" } }, error: "sole peer dependency" },
    { name: "extra peer metadata", fields: { peerDependenciesMeta: { ...allowed.peerDependenciesMeta, "example-addon": { optional: true } } }, error: "no other peer metadata" },
    { name: "a dependency", fields: { dependencies: allowed.peerDependencies }, error: "catchfn declares dependencies" },
    { name: "an optional dependency", fields: { optionalDependencies: allowed.peerDependencies }, error: "catchfn declares optionalDependencies" },
  ])("rejects $name", ({ fields, error }) => {
    expect(() => assertPackedDependencies({ ...allowed, ...fields })).toThrow(error);
  });
});
