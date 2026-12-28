import { expect } from "vitest";

/**
 * Times fn at n and at 4n (best of three runs each, after a warm-up). Linear
 * work grows about 4x and quadratic about 16x, so the ratio must stay below 8.
 * A small run under 50 ms counts as 50 ms so timer noise cannot fail a fast
 * run, and the large run has a generous absolute bound.
 */
export function expectLinear(n: number, fn: (size: number) => void): void {
  fn(Math.max(1, Math.floor(n / 4)));
  const time = (size: number) => {
    let best = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 3; run += 1) {
      const started = performance.now();
      fn(size);
      best = Math.min(best, performance.now() - started);
    }
    return best;
  };
  const small = time(n);
  const large = time(4 * n);
  expect(large).toBeLessThan(8 * Math.max(small, 50));
  expect(large).toBeLessThan(5_000);
}
