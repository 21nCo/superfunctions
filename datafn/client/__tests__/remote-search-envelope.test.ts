import { createDatafnServer } from "@datafn/server";
import type { DatafnSchema } from "@datafn/core";
import { memoryAdapter } from "@superfunctions/db/adapters";
import { afterEach, describe, expect, it } from "vitest";
import {
  createDatafnClient,
  type DatafnSearchParams,
  type DatafnSyncConfig,
} from "../src/index.js";

const schema: DatafnSchema = {
  resources: [
    {
      name: "tasks",
      version: 1,
      fields: [{ name: "title", type: "string", required: true }],
      permissions: { read: { fields: ["title"] } },
    },
  ],
};
const row = { id: "tasks:report", title: "Report draft" };
const params = { query: "Report", source: "remote", select: ["id", "title"] } satisfies DatafnSearchParams;
const result = { results: [{ id: row.id, resource: "tasks", score: 1, data: row }] };

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function connect(sync: DatafnSyncConfig) {
  const client = createDatafnClient({ schema, clientId: "test-client", sync });
  cleanup.push(() => client.destroy());
  return client;
}

function connectHttp(fetch: typeof globalThis.fetch, headers?: HeadersInit) {
  return connect({ remote: "http://datafn.test/datafn", http: { fetch, headers } });
}

describe("remote search response envelope", () => {
  it("returns the hits from the HTTP success envelope", async () => {
    const client = connectHttp(async () => Response.json({ ok: true, result }));

    await expect(client.search(params)).resolves.toEqual(result);
  });

  it.each([
    [200, "FORBIDDEN", "Search access denied"],
    [401, "DATAFN_ROUTE_TICKET_EXPIRED", "Search session expired"],
    [403, "FORBIDDEN", undefined],
    [403, "FORBIDDEN", null],
  ])("throws the server error from HTTP %i", async (status, code, message) => {
    const client = connectHttp(async () => Response.json({ ok: false, error: { code, message } }, { status }));

    await expect(client.search({ ...params, source: "auto" })).rejects.toEqual({
      code,
      message: message ?? "Unknown error",
      details: { path: "$" },
    });
  });

  it.each([
    ["a non-object body", "unexpected"],
    ["a query result", { data: [], nextCursor: null }],
    ["a non-array results field", { results: {} }],
    ["a null success payload", { ok: true, result: null }],
    ["a query result inside a success envelope", { ok: true, result: { data: [], nextCursor: null } }],
    ["a null error payload", { ok: false, error: null }],
    ["an error payload without a code", { ok: false, error: { message: "Search failed" } }],
    ["an error payload with an empty code", { ok: false, error: { code: "", message: "Search failed" } }],
    ["an invalid envelope with top-level hits", { ok: true, ...result }],
  ])("reports a transport error for %s", async (_name, body) => {
    const client = connectHttp(async () => Response.json(body));

    await expect(client.search(params)).rejects.toMatchObject({ code: "TRANSPORT_ERROR" });
  });

  it("accepts bare search results from a custom adapter", async () => {
    const unused = async () => { throw new Error("Unexpected adapter call"); };
    const client = connect({
      remoteAdapter: {
        search: async () => result,
        query: unused,
        mutation: unused,
        transact: unused,
        seed: unused,
        clone: unused,
        pull: unused,
        push: unused,
        reconcile: unused,
      },
    });

    await expect(client.search(params)).resolves.toEqual(result);
  });

  it("returns a stored hit or the authorization error from the real server", async () => {
    const database = memoryAdapter();
    // Enable the server's DB search path, which reads the memory adapter with contains filters.
    database.capabilities.operations.fulltext = true;
    const server = await createDatafnServer({
      schema,
      database,
      context: (request: Request) => ({
        signedIn: request.headers.get("authorization") === "Bearer test-session",
      }),
      authorize: ({ signedIn }) => signedIn,
    });
    cleanup.push(() => server.close());
    const fetch: typeof globalThis.fetch = async (input, init) =>
      server.router.handle(new Request(input, init));

    await database.create({ model: "tasks", namespace: "datafn", data: row });
    const signedIn = connectHttp(fetch, { authorization: "Bearer test-session" });
    await expect(signedIn.search(params)).resolves.toEqual(result);
    await expect(connectHttp(fetch).search(params)).rejects.toEqual({
      code: "FORBIDDEN",
      message: "Authorization denied",
      details: { path: "$" },
    });
  });
});
