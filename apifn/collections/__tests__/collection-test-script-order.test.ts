import { executeCollectionPreRequestScript, executeCollectionTestScript } from "../src/runner/collection-script.js";
import { createCookieJar } from "../src/runner/http-client.js";
import * as workerUrl from "../src/runner/script-worker-url.js";
import type { AssertionResult } from "../src/types.js";

function run(code: string, body: unknown, onCookieRead?: () => void) {
  const cookies = createCookieJar();
  if (onCookieRead) cookies.get = () => { onCookieRead(); return undefined; };
  const assertionResults: AssertionResult[] = [];
  const result = executeCollectionTestScript({
    code, assertionResults, cookies, env: {},
    req: { method: "GET", url: "https://example.test/", headers: {} },
    res: { status: 200, headers: {}, body, responseTime: 0 },
  });
  return { result, assertionResults };
}

function collections() {
  return {
    map: new Map([["first", 1], ["middle", 2], ["last", 3]]),
    set: new Set(["first", "middle", "last"]),
  };
}

it.each([
  { name: "the last entry", remove: `map.delete("last"); set.delete("last");`, reinsert: ["last"] },
  {
    name: "the last entry through the VM prototypes",
    remove: `Map.prototype.delete.call(map, "last"); Set.prototype.delete.call(set, "last");`,
    reinsert: ["last"],
  },
  {
    name: "the last entry through reflected VM and worker methods",
    remove: `
      const mapDelete = Object.getOwnPropertyDescriptor(Map.prototype, "delete");
      if (mapDelete.value !== Map.prototype.delete || !mapDelete.writable) throw new Error("unexpected VM descriptor");
      mapDelete.value.call(map, "last");
      const workerSet = set.constructor.prototype;
      Object.freeze(workerSet);
      const setDelete = Reflect.getOwnPropertyDescriptor(workerSet, "delete");
      if (setDelete.value !== workerSet.delete || setDelete.writable) throw new Error("unexpected frozen worker descriptor");
      setDelete.value.call(set, "last");
    `,
    reinsert: ["last"],
  },
  {
    name: "an earlier entry through the VM prototypes",
    remove: `Map.prototype.delete.call(map, "first"); Set.prototype.delete.call(set, "first");`,
    reinsert: ["first"],
  },
  { name: "all entries after clear", remove: "map.clear(); set.clear();", reinsert: ["first", "middle", "last"] },
  {
    name: "all entries after clear through the VM prototypes",
    remove: "Map.prototype.clear.call(map); Set.prototype.clear.call(set);",
    reinsert: ["last", "middle", "first"],
  },
  {
    name: "all entries after clear through reflected VM and worker methods",
    remove: `
      Object.getOwnPropertyDescriptors(map.constructor.prototype).clear.value.call(map);
      Reflect.getOwnPropertyDescriptor(Set.prototype, "clear").value.call(set);
    `,
    reinsert: ["last", "middle", "first"],
  },
])("replays the order when the worker reinserts $name", async ({ remove, reinsert }) => {
  const body = collections();
  const original = [...body.map.keys()];
  const { result, assertionResults } = run(`
    const { map, set } = res.json();
    const entries = new Map(map);
    ${remove}
    for (const key of ${JSON.stringify(reinsert)}) {
      map.set(key, entries.get(key));
      set.add(key);
    }
    cookies.get("test-caller-change");
  `, body, () => {
    // The worker has its copy by the time it calls the host's cookie jar.
    body.map.set("live", 4);
    body.map.set("middle", 20);
    body.set.add("live");
  });

  await expect(result).resolves.toEqual({});
  expect(assertionResults).toEqual([]);
  const order = [...original.filter((key) => !reinsert.includes(key)), "live", ...reinsert];
  expect([...body.map.keys()]).toEqual(order);
  expect([...body.set]).toEqual(order);
  expect(body.map.get("first")).toBe(1);
  expect(body.map.get("middle")).toBe(20);
  expect(body.map.get("last")).toBe(3);
});

it("leaves the order and live identities of object keys, values and members intact on a read", async () => {
  const keys = [{ label: "first" }, { label: "second" }];
  const values = [{ count: 1 }, { count: 2 }];
  const map = new Map(keys.map((key, index) => [key, values[index]] as const));
  const set = new Set(values);
  const { result, assertionResults } = run(`
    const { map, set, keys, values } = res.json();
    expect(map.get(keys[1]) === values[1] && set.has(values[0])).to.equal(true);
  `, { map, set, keys, values });

  await expect(result).resolves.toEqual({});
  expect(assertionResults).toEqual([{ name: "assertion 1", passed: true }]);
  expect(map.size).toBe(2);
  expect(set.size).toBe(2);
  const entries = [...map];
  const members = [...set];
  for (const [index, [key, value]] of entries.entries()) {
    expect(key).toBe(keys[index]);
    expect(value).toBe(values[index]);
    expect(members[index]).toBe(value);
  }
});

it("replays shared edits once and respects live removals before replay", async () => {
  const shared = { count: 0 };
  const gone = { count: 10 };
  const map = new Map([["gone", gone], ["replaced", gone], ["kept", gone], ["shared", shared]]);
  const set = new Set([gone, shared]);
  const write = vi.spyOn(Reflect, "set");
  try {
    const { result, assertionResults } = run(`
      const { map, set, shared, gone } = res.json();
      const entry = map.get("shared");
      entry.count++;
      for (const [key, value] of [["shared", entry], ["gone", gone], ["replaced", { count: 20 }], ["kept", { count: 30 }]]) {
        map.delete(key);
        map.set(key, value);
      }
      set.delete(shared); set.add(shared);
      set.delete(gone); set.add(gone);
      cookies.get("test-caller-change");
    `, { map, set, shared, gone }, () => {
      map.delete("gone");
      map.delete("replaced");
      set.delete(gone);
    });

    await expect(result).resolves.toEqual({});
    expect(assertionResults).toEqual([]);
    expect([...map.keys()]).toEqual(["shared", "kept"]);
    expect(map.get("shared")).toBe(shared);
    expect(map.get("kept")).toEqual({ count: 30 });
    expect(set.size).toBe(1);
    expect([...set][0]).toBe(shared);
    expect(shared.count).toBe(1);
    expect(write.mock.calls.filter(([target, key]) => target === shared && key === "count")).toHaveLength(1);
  } finally {
    write.mockRestore();
  }
});

it("replaces a Map value in place only if its entry still exists", async () => {
  const body = collections();
  const { result, assertionResults } = run(`
    const { map } = res.json();
    map.set("first", 10);
    map.set("middle", 20);
    map.set("new", 50);
    cookies.get("test-caller-change");
  `, body, () => {
    body.map.delete("first");
    body.map.set("live", 4);
  });

  await expect(result).resolves.toEqual({});
  expect(assertionResults).toEqual([]);
  expect([...body.map]).toEqual([["middle", 20], ["last", 3], ["live", 4], ["new", 50]]);
});

it.each([
  { change: "none", code: "", throws: true },
  {
    change: "read-only VM methods",
    code: `
      Object.defineProperty(Set.prototype, "delete", { writable: false });
      Object.defineProperty(Set.prototype, "clear", { writable: false });
    `,
    throws: true,
  },
  { change: "a frozen VM prototype", code: "Object.freeze(Set.prototype);", throws: false },
  {
    change: "frozen worker and VM prototypes in a throwing script",
    freeze: `
      Object.freeze(Map.prototype);
      Object.freeze(Set.prototype);
      Object.freeze(map.constructor.prototype);
      Object.freeze(set.constructor.prototype);
    `,
    code: "",
    throws: true,
  },
  {
    change: "replaced and frozen methods in both realms",
    freeze: `
      for (const prototype of [Map.prototype, Set.prototype, map.constructor.prototype, set.constructor.prototype]) {
        for (const method of ["delete", "clear"]) {
          const original = prototype[method];
          const replacement = function (...args) { return original.apply(this, args); };
          prototype[method] = replacement;
          if (prototype[method] !== replacement) throw new Error("method replacement failed");
        }
        Object.freeze(prototype);
      }
      for (const instance of [map, set, new Map(), new Set()]) {
        for (const method of ["delete", "clear"]) {
          try {
            instance[method] = () => {};
            throw new Error("assignment succeeded on a frozen prototype");
          } catch (error) {
            if (!(error instanceof TypeError)) throw error;
          }
          if (Reflect.set(instance, method, () => {})) throw new Error("Reflect.set succeeded on a frozen prototype");
        }
      }
    `,
    code: "",
    throws: true,
  },
])("cleans up collection instrumentation after $change", async ({ freeze, code, throws }) => {
  const entry = await workerUrl.getScriptWorkerUrl();
  const wrapper = `
    import assert from "node:assert/strict";
    import vm from "node:vm";
    const prototypes = [];
    const methods = ["delete", "clear"];
    const descriptors = (prototype) => methods.map(
      (method) => Object.getOwnPropertyDescriptor(prototype, method),
    );
    const remember = (prototype) => prototypes.push([prototype, descriptors(prototype)]);
    remember(Map.prototype);
    remember(Set.prototype);
    const createContext = vm.createContext;
    vm.createContext = (...args) => {
      const context = createContext(...args);
      const [map, set] = vm.runInContext("[Map.prototype, Set.prototype]", context);
      remember(map);
      remember(set);
      return context;
    };
    process.once("beforeExit", () => {
      assert.equal(prototypes.length, 4);
      for (const [prototype, original] of prototypes) {
        if (Object.isFrozen(prototype)) {
          for (const [index, method] of methods.entries()) {
            assert.equal(prototype[method], original[index].value);
          }
        } else {
          assert.deepEqual(descriptors(prototype), original);
        }
      }
    });
    await import(${JSON.stringify(entry)});
  `;
  const url = vi.spyOn(workerUrl, "getScriptWorkerUrl").mockResolvedValueOnce(
    `data:text/javascript;base64,${Buffer.from(wrapper).toString("base64")}`,
  );
  try {
    const body = collections();
    const { result, assertionResults } = run(`
      const { map, set } = res.json();
      ${freeze ?? ""}
      const last = map.get("last");
      map.delete("last");
      map.set("last", last);
      Set.prototype.clear.call(set);
      set.add("last");
      cookies.get("test-caller-change");
      ${code}
      ${throws ? `throw new Error("test script failure");` : "expect(set.size).to.equal(1);"}
    `, body, () => {
      body.map.set("live", 4);
      body.set.add("live");
    });
    await expect(result).resolves.toEqual(throws ? { error: { message: "Test script failed: Error: test script failure" } } : {});
    expect(assertionResults).toHaveLength(1);
    expect(assertionResults[0]?.passed).toBe(!throws);
    expect([...body.map.keys()]).toEqual(["first", "middle", "live", "last"]);
    expect([...body.set]).toEqual(["live", "last"]);
    expect(url).toHaveBeenCalledOnce();
  } finally {
    url.mockRestore();
  }
});

it("leaves native method descriptors alone when the caller supplies no collections", async () => {
  const { result, assertionResults } = run(`
    const map = new Map([["test", 1]]);
    const descriptor = Object.getOwnPropertyDescriptor(Map.prototype, "delete");
    if (!descriptor.value.call(map, "test")) throw new Error("native delete failed");
    Object.freeze(Map.prototype);
    if (Reflect.set(map, "delete", () => {})) throw new Error("Reflect.set succeeded on a frozen prototype");
  `, {});
  await expect(result).resolves.toEqual({});
  expect(assertionResults).toEqual([]);
});

it("runs a pre-request script with the original collection methods", async () => {
  const req = { method: "GET", url: "https://example.test/", headers: {} };
  await expect(executeCollectionPreRequestScript({
    req, env: {}, code: `
      const map = new Map([["test", 1]]);
      const set = new Set(["test"]);
      for (const fn of [map.clear, map.delete, set.clear, set.delete]) {
        if (!String(fn).includes("[native code]")) throw new Error("unexpected prototype method");
      }
      req.headers["x-test"] = String(map.delete("test") && set.delete("test"));
    `,
  })).resolves.toEqual({});
  expect(req.headers).toEqual({ "x-test": "true" });
});
