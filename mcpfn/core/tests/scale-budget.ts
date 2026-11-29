// Wall-clock ceilings for the 2,000-operation scale tests. These tests guard
// against complexity regressions (quadratic work at this size runs for tens of
// seconds), not against small constant-factor changes.
//
// Locally every bound is 2 s. Shared CI runners are noisy and about 4x slower
// than a development machine: the two registration tests (compiling 2,000-4,000
// schemas) ran 2.08-2.34 s there and failed the hard 2 s bound. Only those two
// use `ciBudgetMs`, which on CI (CI set to anything but "", "0" or "false") is
// 4 s: about 1.7x headroom over the slowest observed run, still far below a
// non-linear regression. The other cases take well under 1 s even on CI, so
// they keep the strict `strictBudgetMs` and still catch a modest blow-up.
// SCALE_BUDGET_MS overrides `ciBudgetMs` only.
const ci = process.env.CI;
const onCi = Boolean(ci) && ci !== "0" && ci!.toLowerCase() !== "false";
const override = Number(process.env.SCALE_BUDGET_MS);
export const strictBudgetMs = 2000;
export const ciBudgetMs: number = Number.isFinite(override) && override > 0 ? override : onCi ? 4000 : strictBudgetMs;
// A test may time up to five sections; give vitest's per-test timeout room for
// all of them so its 5 s default never cuts a test off before a bound applies.
export const scaleTestTimeoutMs = Math.max(ciBudgetMs, strictBudgetMs) * 5 + 10_000;
