import { afterEach, expect, it, vi } from "vitest";
import { createSdkSandbox, type SandboxHandle } from "../sdk.js";
import { apiKey } from "./fixture.js";

const { register, post } = vi.hoisted(() => ({ register: vi.fn(), post: vi.fn() }));
vi.mock("e2b", async (load) => ({
  ...await load<typeof import("e2b")>(),
  ApiClient: class {
    api = { use: register, POST: post };
  },
}));

const connection = { apiKey, domain: "e2b.example.test", debug: false };
const data = { sandboxID: "test-sandbox", domain: "e2b.example.test", envdVersion: "0.5.0" };

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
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
