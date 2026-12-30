import { expect, it } from "vitest";
import { failure, request, setup } from "./fixture.js";
import { guardLiveInstabox, MAX_LIFE_MS } from "./live-guard.js";

const run = "test-run";

it("admits one overlapping start with Vault off and verifies only its labelled machine is gone", async () => {
  const { adapter, calls } = setup();
  const live = guardLiveInstabox(adapter, run);
  await expect(live.adapter.create({ ...request, maxLifeMs: MAX_LIFE_MS + 1 }))
    .rejects.toMatchObject({ code: "INVALID_INPUT" });
  const results = await Promise.allSettled([
    live.adapter.create(request), live.adapter.create({ ...request, idempotencyKey: "test-second" }),
  ]);
  expect(results.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
  const posts = calls.filter(({ method }) => method === "POST");
  expect(posts).toHaveLength(1);
  const input = JSON.parse(String(posts[0].init.body));
  expect(input).toMatchObject({ vault: false, metadata: { runfnLive: run } });
  expect(input.deleteAfterSeconds).toBeLessThanOrEqual(300);
  const unrelated = await adapter.list({ team: "other" });
  await live.adapter.stop(unrelated[0].id);
  await live.cleanup();
  expect(calls.at(-1)?.url.pathname).toBe("/v1/machines");
  expect(calls.filter(({ method }) => method === "DELETE")).toHaveLength(1);
  expect(await adapter.list({ team: "other" })).toEqual(unrelated);
});

it("does not place the second queued request after a provider refusal", async () => {
  const { adapter, calls } = setup(({ method }, next) => method === "POST" ? failure(503, "no_capacity") : next());
  const live = guardLiveInstabox(adapter, run);
  const results = await Promise.allSettled([
    live.adapter.create(request), live.adapter.create({ ...request, idempotencyKey: "test-second" }),
  ]);
  expect(results.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
  expect(calls.filter(({ method }) => method === "POST")).toHaveLength(1);
  await live.cleanup();
});
