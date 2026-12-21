import { describe, expect, it, vi } from "vitest";
import { DefaultHttpTransport } from "./http.js";

describe("outbox HTTP deadline", () => {
  const ok = () => Response.json({ ok: true, result: { ok: true } });

  it.each(["initial auth", "auth retry"] as const)("checks the age at fetch after %s", async (stage) => {
    let expired = false;
    const send = vi.fn(async () => ok());
    const transport = new DefaultHttpTransport("https://example.test", {
      fetch: send,
      auth: {
        getRequestHeaders: async () => {
          if (stage === "initial auth") expired = true;
          return {};
        },
        onUnauthorized: async () => {
          expired = true;
          return "retry" as const;
        },
      },
    });
    if (stage === "auth retry") send.mockResolvedValueOnce(Response.json({}, { status: 401 }));
    const beforeSend = () => {
      if (expired) throw new Error("Test deadline reached");
    };
    await expect(transport.pushOutbox({ mutations: [] }, beforeSend)).rejects.toThrow("Test deadline reached");
    expect(send).toHaveBeenCalledTimes(stage === "initial auth" ? 0 : 1);
  });

  it("disables automatic Fetch redirects for an outbox POST", async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => ok());
    const transport = new DefaultHttpTransport("https://example.test", { fetch });
    await transport.pushOutbox({ mutations: [] }, () => {});
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "https://example.test/push", expect.objectContaining({ method: "POST", redirect: "error" }),
    );
  });
});
