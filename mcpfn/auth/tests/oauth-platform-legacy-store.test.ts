import { describe, expect, it, vi } from "vitest";

import { MemoryMcpFnOAuthSessionStore, createMcpFnOAuthClientProvider } from "../src/index.js";

/**
 * Reruns the existing OAuth platform suite with the default session store
 * replaced by one that implements only the pre-MCP-18 contract: no
 * pending-authorization records and no versioning (last-writer-wins).
 */
vi.mock("../src/oauth-session-store.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/oauth-session-store.js")>();
  type Scope = Parameters<InstanceType<typeof original.MemoryMcpFnOAuthSessionStore>["clear"]>[0];

  class LegacyMemoryStore {
    readonly security = "memory" as const;
    private client?: unknown;
    private tokenSet?: unknown;
    private verifier?: string;
    private pendingState?: string;

    async getClientInformation() { return this.client ? structuredClone(this.client) : undefined; }
    async setClientInformation(value: unknown) { this.client = structuredClone(value); }
    async getTokens() { return this.tokenSet ? structuredClone(this.tokenSet) : undefined; }
    async setTokens(value: unknown) { this.tokenSet = structuredClone(value); }
    async getCodeVerifier() { return this.verifier; }
    async setCodeVerifier(value: string) { this.verifier = value; }
    async getState() { return this.pendingState; }
    async setState(value: string) { this.pendingState = value; }
    async clear(scope: Scope) {
      if (scope === "all" || scope === "client") this.client = undefined;
      if (scope === "all" || scope === "tokens") this.tokenSet = undefined;
      if (scope === "all" || scope === "verifier") this.verifier = undefined;
      if (scope === "all" || scope === "state") this.pendingState = undefined;
    }
  }

  return { ...original, MemoryMcpFnOAuthSessionStore: LegacyMemoryStore };
});

await import("./oauth-platform.test.js");

describe("legacy session store substitution", () => {
  it("runs the suite over a store without per-flow records or versioning", async () => {
    const store = new MemoryMcpFnOAuthSessionStore() as unknown as Record<string, unknown>;
    expect(store.savePendingAuthorization).toBeUndefined();
    expect(store.compareAndSetTokens).toBeUndefined();
    expect(store.consistency).toBeUndefined();
    const provider = createMcpFnOAuthClientProvider({
      redirectUrl: "https://app.example.com/callback",
      clientMetadata: { redirect_uris: ["https://app.example.com/callback"] },
      openAuthorization: () => undefined,
    });
    const state = await provider.state();
    await expect(provider.validateAuthorizationState(state)).resolves.toBeUndefined();
  });
});
