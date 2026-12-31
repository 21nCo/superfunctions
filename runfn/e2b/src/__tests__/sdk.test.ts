import { createRequire } from "node:module";
import { afterEach, expect, it, vi } from "vitest";
import { createSdkSandbox, type SandboxHandle } from "../sdk.js";
import { apiKey, bytes } from "./fixture.js";

const { register, post, get, guestTransport } = vi.hoisted(() => ({
  register: vi.fn(), post: vi.fn(), get: vi.fn(), guestTransport: { real: false },
}));
vi.mock("e2b", async (load) => {
  const sdk = await load<typeof import("e2b")>();
  return {
    ...sdk,
    ApiClient: class {
      api = { use: register, POST: post, GET: get };
      constructor(...args: ConstructorParameters<typeof sdk.ApiClient>) {
        if (guestTransport.real && args[1]?.requireApiKey === false) this.api = new sdk.ApiClient(...args).api as never;
      }
    },
  };
});

const connection = { apiKey, domain: "e2b.example.test", debug: false };
const data = { sandboxID: "test-sandbox", domain: "e2b.example.test", envdVersion: "0.5.0" };

afterEach(() => {
  guestTransport.real = false;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("requires the authenticated control transport to refuse redirects", async () => {
  createSdkSandbox(connection);
  const middleware = register.mock.calls[0]?.[0];
  expect(middleware).toBeDefined();
  const request = new Request("https://api.e2b.example.test/v2/sandboxes", { method: "POST" });
  expect(await middleware.onRequest({ request })).toMatchObject({ redirect: "error", method: "POST" });
});

it("retains the allocated ID and refuses a late guest endpoint override", async () => {
  const sdk = createSdkSandbox(connection);
  post.mockResolvedValue({ data: { ...data, envdAccessToken: ["test", "guest", "key"].join("-") } });
  const established = await sdk.create("base", { timeoutMs: 60_000 });
  const handle = established.guest ?? established as unknown as SandboxHandle;
  expect(handle.getHost(8080)).toBe("8080-test-sandbox.e2b.example.test");

  vi.stubEnv("E2B_SANDBOX_URL", "https://example.invalid");
  const later = await sdk.create("base", { timeoutMs: 60_000 });
  expect(later.sandboxId).toBe("test-sandbox");
  expect(later).not.toHaveProperty("commands");
  expect(later.guest).toBeUndefined();
});

it("refuses a guest command redirect with only the guest credential attached", async () => {
  const sdk = createSdkSandbox(connection);
  const envdAccessToken = ["test", "guest", "key"].join("-");
  post.mockResolvedValue({ data: { ...data, envdAccessToken } });
  const { guest } = await sdk.create("base", { timeoutMs: 60_000 });
  expect(guest).toBeDefined();
  const redirect = Response.redirect("https://redirect.example.test", 307);
  const fetch = vi.fn(async (request: Request) => {
    if (request.redirect === "error") throw new TypeError("test redirect refused");
    return redirect;
  });
  vi.stubGlobal("fetch", fetch);
  await expect(guest!.commands.run("true", { retainOutput: false })).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
  const sent = fetch.mock.calls[0][0];
  expect(new URL(sent.url).hostname).toBe("49983-test-sandbox.e2b.example.test");
  expect(sent.redirect).toBe("error");
  expect(sent.headers.get("X-Access-Token")).toBe(envdAccessToken);
  expect([...sent.headers.values()]).not.toContain(apiKey);
});

it("requires the guest file transport to refuse redirects at the sandbox origin", async () => {
  const sdk = createSdkSandbox(connection);
  post.mockResolvedValue({ data });
  await sdk.create("base", { timeoutMs: 60_000 });
  const middleware = register.mock.calls[1][0];
  const allowed = new Request("https://49983-test-sandbox.e2b.example.test/files");
  expect(await middleware.onRequest({ request: allowed })).toMatchObject({ redirect: "error" });
  const other = new Request("https://redirect.example.test/files");
  expect(() => middleware.onRequest({ request: other })).toThrow();
});

it("refuses redirects on both a guest file read and a streamed file write", async () => {
  // Resolve the same optional Node transport as the pinned SDK.
  const require = createRequire(import.meta.url);
  const { Agent, MockAgent } = createRequire(require.resolve("e2b"))("undici");
  const backingAgent = new Agent();
  const agent = new MockAgent({ agent: backingAgent });
  agent.disableNetConnect();
  const originalDispatch = Agent.prototype.dispatch;
  const requests: { origin: string; path: string; headers: unknown }[] = [];
  const dispatch = vi.spyOn(Agent.prototype, "dispatch").mockImplementation(function (this: unknown, request, handler) {
    if (this === backingAgent) return originalDispatch.call(this, request, handler);
    requests.push(request as typeof requests[number]);
    return agent.dispatch(request, handler);
  });
  try {
    vi.stubGlobal("fetch", () => { throw new Error("unexpected global fetch"); });
    guestTransport.real = true;
    const sdk = createSdkSandbox({ ...connection, retries: 0 });
    const envdAccessToken = ["test", "guest", "key"].join("-");
    post.mockResolvedValue({ data: { ...data, envdVersion: "0.5.7", envdAccessToken } });
    const { guest } = await sdk.create("base", { timeoutMs: 60_000 });
    const origin = "https://49983-test-sandbox.e2b.example.test";
    const path = "/home/user/test-file";
    const pool = agent.get(origin);
    for (const method of ["GET", "POST"]) {
      pool.intercept({ path: "/files", method, query: { path }, headers: { "x-access-token": envdAccessToken } })
        .reply(307, "", { headers: { location: "https://redirect.example.test/files" } });
    }
    pool.intercept({ path: "/health", method: "GET" }).reply(200, {}).persist();
    await expect(guest!.files.read(path, { format: "stream" })).rejects.toThrow();
    await expect(guest!.files.write(path, bytes("fixture"), { useOctetStream: true })).rejects.toThrow();
    expect(agent.pendingInterceptors().filter((interceptor: { path: string }) => interceptor.path !== "/health")).toEqual([]);
    expect(requests.every(request => String(request.origin) === origin)).toBe(true);
    expect(JSON.stringify(requests)).not.toContain(apiKey);
  } finally {
    dispatch.mockRestore();
    await agent.close();
  }
});

it("reads both the running timer and the paused expiry from the provider's reply", async () => {
  const sdk = createSdkSandbox(connection);
  const endAt = "2030-01-01T00:01:00.000Z";
  const expiresAt = "2030-01-01T01:00:00.000Z";
  get.mockResolvedValue({ response: { status: 200 }, data: { ...data, state: "paused", endAt, expiresAt } });
  await expect(sdk.getInfo(data.sandboxID)).resolves.toMatchObject({
    state: "paused", endAt: Date.parse(endAt), pausedExpiresAt: Date.parse(expiresAt), guest: undefined,
  });
});
