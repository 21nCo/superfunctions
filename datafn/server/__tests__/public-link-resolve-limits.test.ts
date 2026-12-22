/**
 * DFN-22: public-link resolve keeps token access and bounds the body.
 * A stream with no Content-Length is rejected before the handler runs.
 */
import { afterEach, describe, expect, it } from "vitest";
import { ConflictError } from "@superfunctions/http";
import {
  createMemoryIndexedDirectoryStore,
  memoryAdapter,
} from "@superfunctions/db/adapters";
import {
  createDatafnPublicLinksPlugin,
  createDatafnServer,
  createMemoryDatafnPlacementDirectory,
  datafnMultiRegionPlugin,
  type DatafnServer,
} from "../src/index.js";
import type { DatafnSchema } from "../src/core-types.js";
import type { DatafnComposableRoute } from "../src/server.js";

const schema: DatafnSchema = {
  resources: [
    {
      name: "linkTag",
      version: 1,
      idPrefix: "tag",
      capabilities: [
        "timestamps",
        "audit",
        {
          shareable: {
            levels: ["viewer", "editor", "owner"],
            default: "private",
            supportsScopeGrants: true,
          },
        },
      ] as DatafnSchema["resources"][number]["capabilities"],
      fields: [
        { name: "id", type: "string", required: true },
        { name: "label", type: "string", required: false },
      ],
    },
  ],
  relations: [],
};

type Server = DatafnServer<unknown>;

function publicLinks(directory = createMemoryIndexedDirectoryStore()) {
  return createDatafnPublicLinksPlugin<{ actorId: string }>({
    authenticateOwner: (request) => {
      const actorId = request.headers.get("x-owner-actor");
      return actorId ? { actorId } : null;
    },
    getOwnerActorId: (session) => session.actorId,
    getOwnerNamespace: (actorId) => `user:${actorId}`,
    directory,
    resourceRegion: "region:public-links",
  });
}

describe("public link resolve limits", () => {
  const servers: Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()?.close();
    }
  });

  async function start(extra: Record<string, unknown> = {}) {
    const db = memoryAdapter();
    await db.initialize?.();
    const server = await createDatafnServer({
      schema,
      database: db,
      allowUnknownResources: true,
      publicLinks: publicLinks(),
      limits: { maxPayloadBytes: 1_048_576 },
      ...extra,
    });
    servers.push(server);
    return server;
  }

  async function read(response: Response) {
    const raw = await response.text();
    return {
      status: response.status,
      raw,
      body: raw ? JSON.parse(raw) : null,
      allowOrigin: response.headers.get("access-control-allow-origin"),
    };
  }

  function streamRequest(bytes: number): Request {
    const payload = new Uint8Array(bytes).fill(0x78);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(payload);
        controller.close();
      },
    });
    return new Request("http://localhost/datafn/public-links/resolve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit);
  }

  async function createToken(server: Server): Promise<string> {
    const response = await server.router.handle(
      new Request("http://localhost/datafn/public-links", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-owner-actor": "owner",
        },
        body: JSON.stringify({ resource: "linkTag", scope: "resource", level: "viewer" }),
      }),
      {},
    );
    const created = await read(response);
    expect(created.status).toBe(200);
    const token = created.body?.result?.token;
    expect(typeof token).toBe("string");
    return token as string;
  }

  async function resolve(server: Server, token: string, keepalive = false) {
    return read(await server.router.handle(
      new Request("http://localhost/datafn/public-links/resolve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
        keepalive,
      }),
      {},
    ));
  }

  it.each(["context factory", "middleware"])("bounds a stream first read by the %s", async (firstReader) => {
    let parsedBody = false;
    const server = await start({
      limits: { maxPayloadBytes: 32 },
      context: firstReader === "context factory" ? async (request: Request) => {
        await request.json();
        parsedBody = true;
        return {};
      } : undefined,
    });
    server.router.use(async (_request, _context, next) => {
      const response = await next();
      response.headers.set("access-control-allow-origin", "https://example.test");
      return response;
    });
    if (firstReader === "middleware") {
      server.router.use(async (_request, context, next) => {
        await context.json();
        parsedBody = true;
        return next();
      });
    }
    const request = streamRequest(128);
    expect(request.headers.get("content-length")).toBeNull();
    const result = await read(await server.router.handle(request, {}));
    expect(result.status).toBe(413);
    expect(result.allowOrigin).toBe(firstReader === "middleware" ? "https://example.test" : null);
    expect(result.body.error.code).toBe("LIMIT_EXCEEDED");
    expect(result.raw).not.toContain("Public link is invalid or revoked");
    expect(parsedBody).toBe(false);
  });

  it("resolves a valid token after middleware parses the bounded body", async () => {
    const server = await start();
    const token = await createToken(server);
    server.router.use(async (request, context, next) => {
      if (request.body) expect(await context.json()).toEqual({ token });
      return next();
    });
    const result = await resolve(server, token);
    expect(result.status).toBe(200);
    expect(result.body.ok).toBe(true);
    expect(result.body.result.resource).toBe("linkTag");
    const retained = await resolve(server, token, true);
    expect(retained.status).toBe(200);
    expect(retained.body.result.resource).toBe("linkTag");
    const headerOnly = await read(await server.router.handle(new Request("http://localhost/datafn/public-links/resolve", {
      method: "POST",
      headers: { "x-datafn-public-link-token": token },
    })));
    expect(headerOnly.status).toBe(200);
    expect(headerOnly.body.result.resource).toBe("linkTag");
  });

  describe("with a configured limit above 1 MiB", () => {
    const limit = 2 * 1_048_576;
    const cases = [
      { framing: "declared", firstReader: "handler" },
      { framing: "declared", firstReader: "middleware" },
      { framing: "streamed", firstReader: "handler" },
      { framing: "streamed", firstReader: "middleware" },
    ];

    async function resolvePadded(firstReader: string, framing: string, bytes: number) {
      const server = await start({ limits: { maxPayloadBytes: limit } });
      const token = await createToken(server);
      let parsed: unknown;
      if (firstReader === "middleware") {
        server.router.use(async (_request, context, next) => {
          parsed = await context.json();
          return next();
        });
      }
      const unpadded = JSON.stringify({ token, padding: "" }).length;
      const payload = new TextEncoder().encode(
        JSON.stringify({ token, padding: "x".repeat(bytes - unpadded) }),
      );
      expect(payload.byteLength).toBe(bytes);
      let offset = 0;
      const init: RequestInit & { duplex: "half" } = {
        method: "POST",
        headers: framing === "declared" ? { "content-length": String(bytes) } : {},
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            if (offset === bytes) return controller.close();
            const chunk = payload.slice(offset, offset + 65_536);
            offset += chunk.byteLength;
            controller.enqueue(chunk);
          },
        }),
        duplex: "half",
      };
      const response = await server.router.handle(
        new Request("http://localhost/datafn/public-links/resolve", init),
      );
      return { result: await read(response), token, parsed };
    }

    it.each(cases)("resolves a $framing body at the limit read first by the $firstReader", async ({ framing, firstReader }) => {
      const { result, token, parsed } = await resolvePadded(firstReader, framing, limit);
      expect(result.status).toBe(200);
      expect(result.body.result.resource).toBe("linkTag");
      if (firstReader === "middleware") expect(parsed).toMatchObject({ token });
    });

    it.each(cases)("rejects a $framing body over the limit read first by the $firstReader", async ({ framing, firstReader }) => {
      const { result, parsed } = await resolvePadded(firstReader, framing, limit + 1);
      expect(result.status).toBe(413);
      expect(result.body.error).toMatchObject({ code: "LIMIT_EXCEEDED", details: { path: "$", max: limit } });
      expect(parsed).toBeUndefined();
    });
  });

  it.each([
    { parser: "json", body: "{}" },
    { parser: "text", body: "{}" },
    { parser: "formData", body: "{}" },
    { parser: "json", body: null },
    { parser: "text", body: null },
    { parser: "formData", body: null },
  ] as const)("keeps the limit error when middleware calls $parser on a huge declared length with body $body", async ({ parser, body }) => {
    const server = await start({ limits: { maxPayloadBytes: 32 } });
    server.router.use(async (_request, context, next) => {
      await context[parser]();
      return next();
    });
    const result = await read(await server.router.handle(new Request("http://localhost/datafn/public-links/resolve", {
      method: "POST",
      headers: { "content-length": "9007199254740993" },
      body,
    })));
    expect(result.status).toBe(413);
    expect(result.body.error).toMatchObject({ code: "LIMIT_EXCEEDED", details: { path: "$", max: 32 } });
  });

  it.each(["context factory", "middleware"])("rejects a body partly read by the %s", async (firstReader) => {
    const readPrefix = async (request: Request) => {
      if (!request.url.endsWith("/resolve")) return;
      const reader = request.body!.getReader();
      expect((await reader.read()).done).toBe(false);
      reader.releaseLock();
    };
    const server = await start({
      context: async (request: Request) => {
        if (firstReader === "context factory") await readPrefix(request);
        return {};
      },
    });
    const token = await createToken(server);
    if (firstReader === "middleware") {
      server.router.use(async (request, _context, next) => {
        await readPrefix(request);
        return next();
      });
    }
    const chunks = ["ignored prefix", JSON.stringify({ token })];
    const init: RequestInit & { duplex: "half" } = {
      method: "POST",
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          const chunk = chunks.shift();
          if (chunk === undefined) return controller.close();
          controller.enqueue(new TextEncoder().encode(chunk));
        },
      }),
      duplex: "half",
    };
    const result = await read(await server.router.handle(new Request("http://localhost/datafn/public-links/resolve", init)));
    expect(result.status).toBe(400);
    expect(result.body.error.code).toBe("DFQL_INVALID");
  });

  it("shares one body read between text and json parsers", async () => {
    const server = await start();
    const token = await createToken(server);
    server.router.use(async (_request, context, next) => {
      expect(await context.text()).toBe(JSON.stringify({ token }));
      expect(await context.json()).toBe(await context.json());
      return next();
    });
    const result = await resolve(server, token);
    expect(result.status).toBe(200);
    expect(result.body.result.resource).toBe("linkTag");
  });

  it.each([
    ["formData", "text"],
    ["text", "formData"],
  ] as const)("shares one body read when middleware calls %s then %s", async (...parsers) => {
    const server = await start();
    const token = await createToken(server);
    const fileBytes = new Uint8Array([0, 255, 128, 10]);
    const form = new FormData();
    form.set("label", "example");
    form.set("file", new Blob([fileBytes]), "example.bin");
    const parsed: { text?: string; formData?: FormData } = {};
    server.router.use(async (_request, context, next) => {
      for (const parser of parsers) Object.assign(parsed, { [parser]: await context[parser]() });
      return next();
    });
    const result = await read(await server.router.handle(new Request("http://localhost/datafn/public-links/resolve", {
      method: "POST",
      headers: { "x-datafn-public-link-token": token },
      body: form,
    })));
    expect(result.status).toBe(200);
    expect(result.body.result.resource).toBe("linkTag");
    expect(parsed.text).toContain("example.bin");
    expect(parsed.formData?.get("label")).toBe("example");
    const file = parsed.formData?.get("file") as File;
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(fileBytes);
  });

  it("forwards cancellation when middleware discards a body without reading it", async () => {
    const server = await start();
    let canceled = false;
    server.router.use(async (request) => {
      await request.body?.cancel();
      return new Response(null, { status: 204 });
    });
    const body = new ReadableStream<Uint8Array>({
      cancel() { canceled = true; },
    });
    const init: RequestInit & { duplex: "half" } = { method: "POST", body, duplex: "half" };
    const response = await server.router.handle(new Request("http://localhost/datafn/public-links/resolve", init));
    expect(response.status).toBe(204);
    expect(canceled).toBe(true);
  });

  it("preserves the body cache shared by global middleware and a plugin handler", async () => {
    const route: DatafnComposableRoute<{ actor: string; rateKey: string }> = {
      method: "POST",
      path: "/datafn/example/:id",
      middleware: [async (_request, context, next) => {
        context.rateKey = context.actor;
        return next();
      }],
      handler: async (_request, context) => Response.json({
        id: context.params.id,
        actor: context.actor,
        body: await context.json(),
      }),
    };
    const server = await start({
      context: { actor: "test-actor" },
      rateLimit: {
        enabled: true,
        keyExtractor: (context: { rateKey?: string }) => {
          if (context.rateKey === undefined) throw new Error("Missing caller key");
          return context.rateKey;
        },
      },
      plugins: [{ name: "test-route", runsOn: ["server"], routes: () => [route] }],
    });
    server.router.use(async (_request, context, next) => {
      await context.json();
      return next();
    });
    const result = await read(await server.router.handle(new Request("http://localhost/datafn/example/test-id", {
      method: "POST",
      body: JSON.stringify({ name: "Ada" }),
    })));
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ id: "test-id", actor: "test-actor", body: { name: "Ada" } });
  });

  it("runs plugin response middleware on a handler error with rate limiting disabled", async () => {
    const route: DatafnComposableRoute = {
      method: "GET",
      path: "/datafn/example",
      middleware: [async (_request, _context, next) => {
        const response = await next();
        response.headers.set("x-plugin-response", "decorated");
        return response;
      }],
      handler: () => { throw new ConflictError("Example conflict"); },
    };
    const server = await start({
      plugins: [{ name: "test-route", runsOn: ["server"], routes: () => [route] }],
    });
    const response = await server.router.handle(new Request("http://localhost/datafn/example"));
    expect(response.status).toBe(409);
    expect(response.headers.get("x-plugin-response")).toBe("decorated");
  });

  it("resolves a valid token with placement and rate limits without a namespace lookup", async () => {
    const db = memoryAdapter();
    await db.initialize?.();
    const directory = createMemoryIndexedDirectoryStore();
    const placement = createMemoryDatafnPlacementDirectory();
    await placement.putIfAbsent({
      namespace: "user:owner",
      regionId: "region:public-links",
      epoch: 1,
      state: "active",
      updatedAt: new Date().toISOString(),
    });
    const server = await createDatafnServer({
      schema,
      database: db,
      allowUnknownResources: true,
      publicLinks: publicLinks(directory),
      limits: { maxPayloadBytes: 1_048_576 },
      rateLimit: { enabled: true, maxRequests: 1, windowSeconds: 60 },
      plugins: [
        datafnMultiRegionPlugin({
          regionId: "region:public-links",
          directory,
          placement: { directory: placement },
        }),
      ],
    });
    servers.push(server);
    const token = await createToken(server);
    const result = await resolve(server, token);
    expect(result.status).toBe(200);
    expect(result.body.ok).toBe(true);
    expect(result.body.result.resource).toBe("linkTag");
    const exhausted = await resolve(server, "test-invalid-link");
    expect(exhausted.status).toBe(429);
  });

  it("rate limits resolve without blocking the first token use", async () => {
    let resolveContextCalls = 0;
    const limited = await start({
      context: (request: Request) => {
        if (new URL(request.url).pathname.endsWith("/resolve")) resolveContextCalls++;
        return {};
      },
      rateLimit: {
        enabled: true,
        maxRequests: 1,
        windowSeconds: 60,
        keyExtractor: (context: { rateKey: string }) => context.rateKey,
      },
    });
    limited.router.use(async (_request, context, next) => {
      Object.assign(context, { rateKey: "test-client" });
      const response = await next();
      response.headers.set("access-control-allow-origin", "https://example.test");
      return response;
    });
    const token = await createToken(limited);
    const first = await resolve(limited, token);
    expect(first.status).toBe(200);
    expect(first.body.ok).toBe(true);
    const exhausted = streamRequest(128);
    const second = await read(await limited.router.handle(exhausted));
    expect(second.status).toBe(429);
    expect(second.body.error.code).toBe("RATE_LIMITED");
    expect(second.allowOrigin).toBe("https://example.test");
    expect(exhausted.bodyUsed).toBe(false);
    expect(resolveContextCalls).toBe(2);

    const open = await start({ rateLimit: { enabled: false } });
    const openToken = await createToken(open);
    const again = await resolve(open, openToken);
    const third = await resolve(open, openToken);
    expect(again.status).toBe(200);
    expect(third.status).toBe(200);
  });
});
