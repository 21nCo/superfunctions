import { expect } from "vitest";

export const onCI = !["", "false", "0"].includes((process.env.CI ?? "").trim().toLowerCase());

function measure<T>(run: () => T) {
  const started = performance.now();
  const result = run();
  return { elapsed: performance.now() - started, result };
}

/** Interleave three samples at each size and use the fastest to limit the effect of runner contention. */
export function expectLinearTiming<T>(runSmall: () => T, runLarge: () => T, limitMs: number): T {
  let small = measure(runSmall);
  let large = measure(runLarge);
  for (let trial = 1; trial < 3; trial += 1) {
    const nextSmall = measure(runSmall);
    const nextLarge = measure(runLarge);
    if (nextSmall.elapsed < small.elapsed) small = nextSmall;
    if (nextLarge.elapsed < large.elapsed) large = nextLarge;
  }

  expect(large.elapsed).toBeLessThan(limitMs);
  // Doubling a linear workload takes about 2x as long, while quadratic work takes about 4x.
  expect(large.elapsed, `Full size: ${large.elapsed.toFixed(1)} ms, half size: ${small.elapsed.toFixed(1)} ms`).toBeLessThan(3 * small.elapsed);
  return large.result;
}
