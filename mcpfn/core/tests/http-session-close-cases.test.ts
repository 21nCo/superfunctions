import { afterAll, beforeAll, expect, it } from "vitest";

import { createMcpFnServer } from "../src/index.js";
import { closeCases, failingCloseCases, recordIdleTimers } from "./http-session-close-cases.js";

// Every close settles, no session answers once a close has settled, and before
// the test's own last close each onsessionclosed ran once and each slot is free.
// A close rejects in the "a close that throws" cases only, where it must.
// The full list takes over a minute: MCPFN_CLOSE_CASES=full npm test --workspace @mcpfn/core -- tests/http-session-close-cases.test.ts
const full = process.env.MCPFN_CLOSE_CASES === "full";
const alwaysRun = new Set([
  "hook closes the other", "hooks close in a ring", "other session not idle", "a close that throws", "a wrapper that skips the close",
]);

let restoreTimers: () => void;
beforeAll(() => { restoreTimers = recordIdleTimers(); });
afterAll(() => { restoreTimers(); });

it("closes sessions in every combination without a hang, a lost hook or a lost slot", async () => {
  const all = closeCases();
  expect(all).toHaveLength(17_584);
  const cases = full ? all : all.filter(({ group }, index) => alwaysRun.has(group) || index % 11 === 0);
  expect(await failingCloseCases(createMcpFnServer, cases, 3_000)).toEqual([]);
}, full ? 900_000 : 120_000);
