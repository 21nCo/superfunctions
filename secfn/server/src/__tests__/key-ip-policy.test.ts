import { createClientAddressResolver, SecFnValidationError } from "@secfn/core";
import { createMemoryAtomicKVStore } from "@superfunctions/db/adapters";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { KeyIpPolicyService, type KeyIpPolicyLists, type KeyIpPolicyTarget } from "../key-ip-policy.js";

const ADDRESS = "203.0.113.9";
const KEY = { owner: "acme", scope: "key", id: "key_ci" } as const;
const API = { owner: "acme", scope: "api", id: "api_orders" } as const;

const clientAddress = createClientAddressResolver({ trustedProxies: ["10.0.0.0/8"] });
const client = (peerAddress: string) => clientAddress({ peerAddress, headers: {} });

let store: ReturnType<typeof createMemoryAtomicKVStore>;
let policies: KeyIpPolicyService;

beforeEach(() => {
  store = createMemoryAtomicKVStore();
  policies = new KeyIpPolicyService(store);
});

async function decide(lists: { key?: KeyIpPolicyLists; api?: KeyIpPolicyLists }, address = ADDRESS): Promise<string> {
  if (lists.key) await policies.set(KEY, lists.key);
  if (lists.api) await policies.set(API, lists.api);
  return describeDecision(address);
}

async function describeDecision(address = ADDRESS, ids: { owner?: string; keyId?: string; apiId?: string } = {}): Promise<string> {
  const decision = await policies.check({ owner: KEY.owner, keyId: KEY.id, apiId: API.id, client: client(address), ...ids });
  if (decision.allowed) return "allowed";
  return decision.reason === "client-unknown" ? decision.reason : `${decision.reason} by ${decision.scope}`;
}

describe("deny precedence", () => {
  const exact = [ADDRESS];
  const range = ["203.0.113.0/24"];

  it.each<[string, { key?: KeyIpPolicyLists; api?: KeyIpPolicyLists }, string]>([
    ["the same entry in one key policy", { key: { allow: exact, deny: exact } }, "denied by key"],
    ["the same entry in one API policy", { api: { allow: exact, deny: exact } }, "denied by api"],
    ["a wider deny in the same policy", { key: { allow: exact, deny: range } }, "denied by key"],
    ["a narrower deny in the same policy", { key: { allow: range, deny: exact } }, "denied by key"],
    ["a deny on the API over an allow on the key", { key: { allow: exact }, api: { deny: range } }, "denied by api"],
    ["a deny on the key over an allow on the API", { key: { deny: exact }, api: { allow: range } }, "denied by key"],
    ["a deny on the API while the key's allow list excludes the address", { key: { allow: ["192.0.2.1"] }, api: { deny: exact } }, "denied by api"],
  ])("denies %s", async (_name, lists, expected) => {
    expect(await decide(lists)).toBe(expected);
  });
});

describe("combined scopes", () => {
  const inside = { allow: ["203.0.113.0/24"] };
  const outside = { allow: ["192.0.2.0/24"] };
  const otherDeny = { deny: ["192.0.2.0/24"] };

  it.each<[string, { key?: KeyIpPolicyLists; api?: KeyIpPolicyLists }, string]>([
    ["no policy", {}, "allowed"],
    ["deny lists that do not name the address", { key: otherDeny, api: otherDeny }, "allowed"],
    ["only a key allow list with the address", { key: inside }, "allowed"],
    ["only an API allow list with the address", { api: inside }, "allowed"],
    ["both allow lists with the address", { key: { allow: [ADDRESS] }, api: inside }, "allowed"],
    ["an allow list with the address and other denies", { key: { ...inside, deny: ["203.0.113.10"] }, api: otherDeny }, "allowed"],
    ["only a key allow list without the address", { key: outside }, "not-allowed by key"],
    ["only an API allow list without the address", { api: outside }, "not-allowed by api"],
    ["a key allow list that excludes what the API allows", { key: outside, api: inside }, "not-allowed by key"],
    ["an API allow list that excludes what the key allows", { key: inside, api: outside }, "not-allowed by api"],
  ])("with %s", async (_name, lists, expected) => {
    expect(await decide(lists)).toBe(expected);
  });

  it("applies a policy only to its own key or API", async () => {
    await policies.set(KEY, { deny: [ADDRESS] });
    expect(await describeDecision(ADDRESS, { keyId: "key_other" })).toBe("allowed");
    // The same ID in the other scope is another policy.
    expect(await describeDecision(ADDRESS, { keyId: "key_other", apiId: KEY.id })).toBe("allowed");
    await policies.set(API, { deny: [ADDRESS] });
    expect(await describeDecision(ADDRESS, { keyId: "key_other" })).toBe("denied by api");
  });

  it.each([
    ["2001:db8::9", { allow: ["0.0.0.0/0"] }, "not-allowed by key"],
    ["2001:db8::9", { deny: ["0.0.0.0/0"] }, "allowed"],
    ["2001:db8::9", { deny: ["2001:db8::/32"] }, "denied by key"],
    [`::ffff:${ADDRESS}`, { deny: [ADDRESS] }, "denied by key"],
    [ADDRESS, { deny: ["::ffff:203.0.113.0/120"] }, "denied by key"],
  ])("checks the client %s against %j", async (address, key, expected) => {
    expect(await decide({ key }, address)).toBe(expected);
  });

  it.each(["not-an-address", "10.0.0.1"])("denies the unknown client behind the peer %s, with and without a policy", async (peer) => {
    expect(await describeDecision(peer)).toBe("client-unknown");
    expect(await decide({ key: { allow: ["10.0.0.0/8"] } }, peer)).toBe("client-unknown");
  });
});

describe("stored policies", () => {
  it("returns the normalized policy that was set", async () => {
    const stored = { ...KEY, allow: ["10.0.0.0/8", "2001:db8::/32", "192.0.2.1"], deny: ["2001:db8::1"] };
    const allow = ["::ffff:10.0.0.0/104", "10.0.0.0/8", "2001:0DB8:0::/32", "192.0.2.1/32"];
    expect(await policies.set(KEY, { allow, deny: ["2001:db8:0::1/128"] })).toEqual(stored);
    expect(await policies.get(KEY)).toEqual(stored);
  });

  it("replaces and deletes a whole policy, for every instance that shares the store", async () => {
    const other = new KeyIpPolicyService(store);
    await policies.set(KEY, { allow: ["192.0.2.1"], deny: [ADDRESS] });
    await other.set(KEY, { deny: ["192.0.2.2"] });
    expect(await policies.get(KEY)).toEqual({ ...KEY, deny: ["192.0.2.2"] });
    expect(await describeDecision()).toBe("allowed");
    await other.delete(KEY);
    expect(await policies.get(KEY)).toBeUndefined();
  });

  it.each<[string, KeyIpPolicyTarget]>([
    ["another owner", { ...KEY, owner: "globex" }],
    ["an owner that differs in case", { ...KEY, owner: "Acme" }],
    ["another scope", { ...KEY, scope: "api" }],
    ["an owner and ID that join to the same text", { ...KEY, owner: 'acme","key', id: "ci" }],
  ])("keeps a policy from %s", async (_name, target) => {
    vi.spyOn(store, "set");
    await policies.set(KEY, { deny: [ADDRESS] });
    expect(await policies.get(target)).toBeUndefined();
    await policies.delete(target);
    await policies.set(target, { allow: ["192.0.2.1"] });
    const keys = vi.mocked(store.set).mock.calls.map(([{ key }]) => key.toLowerCase());
    expect(new Set(keys).size).toBe(2);
    expect(await policies.get(KEY)).toEqual({ ...KEY, deny: [ADDRESS] });
  });

  it("does not apply one owner's policy to another owner's request for the same IDs", async () => {
    await decide({ key: { deny: [ADDRESS] }, api: { deny: [ADDRESS] } });
    expect(await describeDecision(ADDRESS, { owner: "globex" })).toBe("allowed");
  });

  it.each([
    ["another owner's policy", JSON.stringify({ ...KEY, owner: "globex", deny: ["192.0.2.77"] })],
    ["another scope's policy", JSON.stringify({ ...KEY, scope: "api", deny: ["192.0.2.77"] })],
    ["another key's policy", JSON.stringify({ ...KEY, id: "key_other", deny: ["192.0.2.77"] })],
    ["no deny list", JSON.stringify(KEY)],
    ["no entries", JSON.stringify({ ...KEY, deny: [] })],
    ["an empty allow list", JSON.stringify({ ...KEY, allow: [], deny: ["192.0.2.77"] })],
    ["an allow list of the wrong type", JSON.stringify({ ...KEY, allow: null, deny: [] })],
    ["a malformed range", JSON.stringify({ ...KEY, deny: ["192.0.2.77/99"] })],
    ["text that is not JSON", "192.0.2.77"],
  ])("rejects without naming the content when the store answers with %s", async (_name, value) => {
    vi.spyOn(store, "get").mockResolvedValue(value);
    const unreadable = { code: "SECFN_KEY_IP_POLICY_UNREADABLE", message: "Stored key IP policy is unreadable", details: undefined };
    await expect(policies.get(KEY)).rejects.toMatchObject(unreadable);
    await expect(describeDecision()).rejects.toMatchObject(unreadable);
  });

  it("rejects without the store's own error when the store fails", async () => {
    const offline = new Error(`store offline: ${KEY.id} ${ADDRESS}`);
    for (const method of ["get", "set", "delete"] as const) vi.spyOn(store, method).mockRejectedValue(offline);
    const calls = [() => describeDecision(), () => policies.get(KEY), () => policies.set(KEY, { deny: [ADDRESS] }), () => policies.delete(KEY)];
    for (const call of calls) {
      const error = await call().catch((reason: unknown) => reason);
      expect(error).toMatchObject({ code: "SECFN_KEY_IP_POLICY_STORE_FAILED", message: "Key IP policy store failed", details: undefined });
      expect(error).not.toHaveProperty("cause");
    }
  });

  it.each([
    ["the API to the key", API, KEY],
    ["the key to the API", KEY, API],
  ])("denies throughout while a deny moves from %s", async (_name, from, to) => {
    const read = store.get.bind(store);
    // Before each read of the check in turn, and after the last one.
    for (const [added, removed] of [[0, 0], [0, 1], [1, 1], [0, 2], [1, 2], [2, 2], [2, 3], [3, 3]]) {
      await policies.delete(to);
      await policies.set(from, { deny: [ADDRESS] });
      let reads = 0;
      const step = async () => {
        if (reads === added) await policies.set(to, { deny: [ADDRESS] });
        if (reads === removed) await policies.delete(from);
        reads += 1;
      };
      const spy = vi.spyOn(store, "get").mockImplementation(async (key) => {
        await step();
        return read(key);
      });
      expect(await describeDecision(), `added before read ${added}, removed before read ${removed}`).toMatch(/^denied by/);
      spy.mockRestore();
    }
  });
});

describe("invalid input", () => {
  it.each<[string, unknown, Record<string, unknown>]>([
    ["no lists", {}, { field: "deny" }],
    ["an empty deny list alone", { deny: [] }, { field: "deny" }],
    ["an empty allow list", { allow: [], deny: [ADDRESS] }, { field: "allow" }],
    ["a null allow list", { allow: null, deny: [ADDRESS] }, { field: "allow" }],
    ["a list that is a string", { deny: ADDRESS }, { field: "deny" }],
    ["a host name", { allow: [ADDRESS, "host.example.com"] }, { field: "allow", index: 1 }],
    ["bits after the prefix", { deny: ["203.0.113.9/24"] }, { field: "deny", index: 0 }],
    ["an entry that is not a string", { deny: [ADDRESS, undefined] }, { field: "deny", index: 1 }],
    ["too many entries", { deny: Array.from({ length: 1_001 }, () => ADDRESS) }, { field: "deny" }],
  ])("refuses to store %s and keeps the policy", async (_name, lists, details) => {
    await policies.set(KEY, { allow: ["192.0.2.1"] });
    const error = await policies.set(KEY, lists as KeyIpPolicyLists).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(SecFnValidationError);
    expect(error).toMatchObject({ details });
    expect(await policies.get(KEY)).toEqual({ ...KEY, allow: ["192.0.2.1"], deny: [] });
  });

  it.each([
    [{ owner: "" }, "owner"],
    [{ owner: undefined }, "owner"],
    [{ owner: "*" }, "owner"],
    [{ owner: "a".repeat(257) }, "owner"],
    [{ id: "key ci" }, "id"],
    [{ id: "key\u0000ci" }, "id"],
    [{ scope: "owner" }, "scope"],
  ])("refuses the target %j", async (part, field) => {
    const target = { ...KEY, ...part } as KeyIpPolicyTarget;
    const refusal = { name: "SecFnValidationError", details: { field } };
    await expect(policies.get(target)).rejects.toMatchObject(refusal);
    await expect(policies.set(target, { deny: [ADDRESS] })).rejects.toMatchObject(refusal);
    await expect(policies.delete(target)).rejects.toMatchObject(refusal);
  });

  it.each([{ owner: "" }, { keyId: "" }, { apiId: "" }])("refuses a check with %j, also for an unknown client", async (ids) => {
    await expect(describeDecision(ADDRESS, ids)).rejects.toThrow(SecFnValidationError);
    await expect(describeDecision("unknown", ids)).rejects.toThrow(SecFnValidationError);
  });
});
