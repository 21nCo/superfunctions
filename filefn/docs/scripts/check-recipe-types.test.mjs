import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { RECIPES, checkRecipe, extractBlocks } from "./check-recipe-types.mjs";

const ts = createRequire(import.meta.url)("typescript");

const repoRoot = resolve(import.meta.dirname, "../../..");
const [workersRecipe, datafnRecipe] = RECIPES;
const read = (recipe) => readFileSync(resolve(repoRoot, recipe.file), "utf8");

/**
 * Imports a recipe block as a module, with the page's blocks it imports. A package
 * resolves from the docs package unless `fakes` maps its name to module source.
 */
async function importBlock(markdown, path, fakes = {}) {
  const blocks = extractBlocks(markdown);
  assert.ok(blocks.some((b) => b.path === path), `no ${path} block`);
  const dir = mkdtempSync(join(tmpdir(), "filefn-recipe-"));
  const moduleFile = (blockPath) => join(dir, blockPath.replace(/\.ts$/, ".mjs"));
  const fakeUrls = {};
  for (const [index, [name, source]] of Object.entries(fakes).entries()) {
    writeFileSync(join(dir, `fake-${index}.mjs`), source);
    fakeUrls[name] = pathToFileURL(join(dir, `fake-${index}.mjs`)).href;
  }
  const resolveSpecifier = (specifier) => {
    if (specifier.startsWith(".")) return `${specifier}.mjs`;
    if (fakeUrls[specifier]) return fakeUrls[specifier];
    try {
      return import.meta.resolve(specifier);
    } catch {
      return specifier; // Only blocks that are imported must resolve.
    }
  };
  try {
    for (const block of blocks) {
      const { outputText } = ts.transpileModule(block.code, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      });
      mkdirSync(dirname(moduleFile(block.path)), { recursive: true });
      writeFileSync(moduleFile(block.path), outputText.replace(/(from\s+)"([^"]+)"/g, (_, from, specifier) => `${from}"${resolveSpecifier(specifier)}"`));
    }
    return await import(pathToFileURL(moduleFile(path)).href);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Runs `run` with the given globals defined, then restores the previous ones. */
async function withGlobals(globals, run) {
  const previous = Object.fromEntries(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  try {
    return await run();
  } finally {
    for (const [name, descriptor] of Object.entries(previous)) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
}

/** `@filefn/client` whose `createFileFnClient` returns `globalThis.fakeFiles`. */
const fakeFileFnClient = "export const createFileFnClient = (options) => Object.assign(globalThis.fakeFiles, { options });";
const fakeDatafnClient = "export const createDatafnClient = (options) => ({ options });";

function memoryStorage() {
  const items = new Map();
  return { getItem: (key) => items.get(key) ?? null, setItem: (key, value) => items.set(key, String(value)) };
}

for (const recipe of RECIPES) {
  test(`${recipe.file}: every TypeScript block typechecks`, () => {
    const { blocks, diagnostics } = checkRecipe(recipe);
    assert.ok(blocks.length > 0);
    assert.deepEqual(diagnostics, []);
  });
}

test("the DataFn recipe uses @filefn/client's real API", () => {
  const markdown = read(datafnRecipe);
  assert.match(markdown, /createFileFnClient\(/);
  assert.doesNotMatch(markdown, /filefnClient/);
  // A call the client does not have, as the recipe had before, is a type error.
  const broken = markdown.replace("files.uploadFile({", "files.upload({");
  assert.notEqual(broken, markdown);
  const { diagnostics } = checkRecipe(datafnRecipe, broken);
  assert.ok(diagnostics.some((d) => d.includes("TS2339") && d.includes("'upload'")), diagnostics.join("\n"));
});

test("the Workers recipe's browser block is checked with DOM types and its Worker blocks with workers types", () => {
  const markdown = read(workersRecipe);
  const blocks = extractBlocks(markdown);
  assert.deepEqual(blocks.filter((b) => b.browser).map((b) => b.path), ["src/files-client.ts"]);
  assert.ok(blocks.some((b) => !b.browser && b.path === "src/worker.ts"));
  // A Worker handler that does not match ExportedHandler<Env> is a type error.
  const broken = markdown.replace("async queue(batch, env) {", "async queue(batch: string, env) {");
  assert.notEqual(broken, markdown);
  assert.ok(checkRecipe(workersRecipe, broken).diagnostics.length > 0);
});

test("the Workers recipe gives an API key only the FileFn access its scopes grant", async () => {
  const { resolveFileFnPrincipal } = await importBlock(read(workersRecipe), "src/auth.ts");
  const authWith = (session) => ({ provider: { authenticate: async () => session }, authorizeMutation: async () => session });
  const user = { type: "session", actorId: "user-1", tenantId: "tenant-1", scopes: ["*"] };
  const key = (scopes) => ({ type: "api-key", credential: { type: "api-key", id: "key-1" }, actorId: "user-1", tenantId: "tenant-1", scopes });
  const call = (session, method) => resolveFileFnPrincipal(authWith(session), new Request("https://app.example/files/f", { method }));
  const forbidden = { name: "FileFnError", code: "FILEFN_FORBIDDEN", status: 403 };

  const principal = { principalId: "user-1", tenantId: "tenant-1" };
  assert.deepEqual(await call(user, "GET"), principal);
  assert.deepEqual(await call(user, "POST"), principal);
  assert.equal(await call(null, "GET"), null);
  // A key created without scopes grants nothing, not its owner's access.
  await assert.rejects(call(key([]), "GET"), forbidden);
  await assert.rejects(call(key([]), "DELETE"), forbidden);
  assert.deepEqual(await call(key(["files:read"]), "HEAD"), principal);
  await assert.rejects(call(key(["files:read"]), "POST"), forbidden);
  await assert.rejects(call(key(["other:write"]), "PUT"), forbidden);
  assert.deepEqual(await call(key(["files:*"]), "DELETE"), principal);
});

test("block paths come from a leading path comment; duplicate paths are reported", () => {
  const markdown = [
    "```ts", "// src/a.ts (browser)", "export const a = 1;", "```",
    "```typescript", "const b: number = 2;", "```",
    "```tsx", "<div />", "```",
  ].join("\n");
  assert.deepEqual(
    extractBlocks(markdown).map(({ path, browser, line }) => ({ path, browser, line })),
    [{ path: "src/a.ts", browser: true, line: 2 }, { path: "block-line-6.ts", browser: false, line: 6 }],
  );
  const duplicate = "```ts\n// src/a.ts\nexport const a = 1;\n```\n```ts\n// src/a.ts\nexport const b = 2;\n```\n";
  const { diagnostics } = checkRecipe({ ...workersRecipe, file: "virtual.md", stubs: {} }, duplicate);
  assert.ok(diagnostics.some((d) => d.includes("is also the path of the block at line 2")), diagnostics.join("\n"));
});

test("the Workers recipe's AuthFn accepts a real API key only within its scopes", async () => {
  const { createAuth, scopes, resolveFileFnPrincipal } = await importBlock(read(workersRecipe), "src/auth.ts");
  const { memoryAdapter } = await import("@superfunctions/db/adapters/memory");
  const { createApiKey } = await import("authfn/core/api-keys");
  const database = memoryAdapter({ debug: false });
  const auth = createAuth(database);
  assert.ok(auth.getSchema().schemas.some((schema) => schema.modelName === "api_keys"), "the api-keys plugin is installed");
  const create = (keyScopes) => createApiKey({ database, namespace: "authfn", scopes }, { userId: null, name: "test-key", scopes: keyScopes });
  const call = (secret, method) => resolveFileFnPrincipal(auth, new Request("https://app.example/files/f", { method, headers: { authorization: `Bearer ${secret}` } }));
  const forbidden = { code: "FILEFN_FORBIDDEN", status: 403 };

  const reader = await create(["files:read"]);
  assert.deepEqual(await call(reader.secret, "GET"), { principalId: reader.keyId, tenantId: undefined });
  await assert.rejects(call(reader.secret, "POST"), forbidden);
  const writer = await create(["files:*"]);
  assert.equal((await call(writer.secret, "DELETE"))?.principalId, writer.keyId);
  await assert.rejects(call((await create(undefined)).secret, "GET"), forbidden);
  await assert.rejects(create(["other:read"]), /scope/i);
});

test("the Workers recipe checks a device thumbnail's type before uploading the photo", async () => {
  const calls = [];
  const fakeFiles = {
    uploadFile: (input) => (calls.push(["uploadFile", input.policy]), { done: async () => ({ fileId: "file-1", versionId: "version-1" }) }),
    uploadArtifact: async (input) => {
      calls.push(["uploadArtifact", input.mimeType]);
      throw new Error("artifact upload failed");
    },
  };
  const globals = { fakeFiles, location: { origin: "https://app.example" }, document: { cookie: "authfn.csrf=test-csrf" } };
  await withGlobals(globals, async () => {
    const { files, uploadPhoto } = await importBlock(read(workersRecipe), "src/files-client.ts", { "@filefn/client": fakeFileFnClient });
    assert.deepEqual(await files.options.getAuthHeaders(), { "x-authfn-csrf": "test-csrf" });
    const photo = new File(["photo"], "photo.jpg", { type: "image/jpeg" });
    await assert.rejects(uploadPhoto(photo, new Blob(["thumb"])), TypeError);
    assert.deepEqual(calls, [], "nothing is uploaded for an untyped thumbnail");
    const warn = console.warn;
    console.warn = () => {};
    try {
      // A failed thumbnail upload still returns the stored photo.
      assert.equal(await uploadPhoto(photo, new Blob(["thumb"], { type: "image/webp" })), "file-1");
    } finally {
      console.warn = warn;
    }
    assert.deepEqual(calls, [["uploadFile", "photos"], ["uploadArtifact", "image/webp"]]);
  });
});

test("the DataFn recipe keeps one client ID per installation and sends the CSRF header", async () => {
  const fakes = { "@filefn/client": fakeFileFnClient, "@datafn/client": fakeDatafnClient };
  const storage = memoryStorage();
  const load = (localStorage) => withGlobals({ fakeFiles: {}, localStorage, document: { cookie: "a=1; authfn.csrf=test-csrf" } }, () => importBlock(read(datafnRecipe), "clients.ts", fakes));
  const first = await load(storage);
  const reloaded = await load(storage);
  const other = await load(memoryStorage());
  assert.match(first.client.options.clientId, /^web-[\w-]{36}$/);
  assert.equal(reloaded.client.options.clientId, first.client.options.clientId);
  assert.notEqual(other.client.options.clientId, first.client.options.clientId);
  await withGlobals({ document: { cookie: "a=1; authfn.csrf=test-csrf" } }, async () => {
    assert.deepEqual(await first.files.options.getAuthHeaders(), { "x-authfn-csrf": "test-csrf" });
  });
});

test("the DataFn recipe authenticates bearer-only downloads with the token, and never sends it to storage", async () => {
  let storedUrl = "/proxy/files/file-1/download";
  const requests = [];
  const globals = {
    localStorage: memoryStorage(),
    document: { cookie: "" }, // No session cookie.
    fetch: async (url, init = {}) => {
      requests.push([String(url), new Headers(init.headers).get("authorization"), init.credentials]);
      if (String(url).endsWith("/files/file-1/download")) return Response.json({ ok: true, data: { url: storedUrl } });
      return new Response("bytes");
    },
    URL: Object.assign(class extends URL {}, { createObjectURL: () => "blob:test-object", revokeObjectURL: (url) => requests.push(["revoked", url]) }),
  };
  await withGlobals(globals, async () => {
    // The real @filefn/client transport, over the fetch above.
    const { showAttachmentWithToken } = await importBlock(read(datafnRecipe), "display.ts", { "@datafn/client": fakeDatafnClient });
    const img = { decode: async () => {} };
    await showAttachmentWithToken(img, { fileId: "file-1", filename: "a.png" }, "test-token");
    assert.equal(img.src, "blob:test-object");
    assert.deepEqual(requests, [
      ["/files/file-1/download", "Bearer test-token", "omit"],
      ["/files/proxy/files/file-1/download", "Bearer test-token", "omit"],
      ["revoked", "blob:test-object"],
    ]);
    storedUrl = "https://storage.example/signed";
    requests.length = 0;
    await showAttachmentWithToken(img, { fileId: "file-1", filename: "a.png" }, "test-token");
    assert.equal(img.src, "https://storage.example/signed");
    assert.deepEqual(requests, [["/files/file-1/download", "Bearer test-token", "omit"]], "a signed storage URL never receives the token");
  });
});

test("the DataFn recipe's CORS wrapper answers preflights for allowed origins only", async () => {
  const { withCors } = await importBlock(read(datafnRecipe), "cors.ts");
  const handled = [];
  const handle = withCors(async (request) => (handled.push(request.method), new Response("ok", { headers: { "x-filefn": "1" } })));
  const request = (origin, method = "GET", headers = {}) => new Request("https://files.example/files/f", { method, headers: { origin, ...headers } });
  const preflight = await handle(request("https://app.example.com", "OPTIONS", { "access-control-request-method": "PUT", "access-control-request-headers": "authorization" }));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "https://app.example.com");
  assert.match(preflight.headers.get("access-control-allow-headers"), /authorization/);
  // Keyed uploads and offline replays send it: without it the browser blocks them at preflight.
  assert.match(preflight.headers.get("access-control-allow-headers"), /x-idempotency-key/);
  // Every offline replay sends it on upload/init.
  assert.match(preflight.headers.get("access-control-allow-headers"), /x-filefn-replay-scope/);
  assert.match(preflight.headers.get("access-control-allow-methods"), /PUT/);
  assert.equal((await handle(request("https://evil.example", "OPTIONS", { "access-control-request-method": "PUT" }))).status, 403);
  const response = await handle(request("https://app.example.com"));
  assert.equal(await response.text(), "ok");
  assert.equal(response.headers.get("x-filefn"), "1");
  assert.equal(response.headers.get("access-control-allow-origin"), "https://app.example.com");
  assert.equal((await handle(request("https://evil.example"))).headers.get("access-control-allow-origin"), null);
  assert.deepEqual(handled, ["GET", "GET"], "preflights never reach FileFn");
});

/** Free names the offline guides' fragments use, typed from the public client API. */
const offlineGuideAmbient = `
type Client = typeof import("@filefn/client");
type Principal = import("@filefn/client").OfflineQueuePrincipal;
type Hooks = import("@filefn/client").OfflineQueueHooks;
declare const createFileFnClient: Client["createFileFnClient"];
declare const client: ReturnType<Client["createFileFnClient"]>;
declare const session: { userId: string };
declare const file: File;
declare const fileId: string;
declare const id: string;
declare const imgElement: HTMLImageElement;
declare const partition: import("@filefn/client").OfflineQueuePartition;
declare const verify: Hooks["verify"];
declare const publish: Hooks["publish"];
declare const inMemoryDirectory: import("@filefn/client").OfflineQueueDirectoryHandle;
declare const inMemoryLocks: NonNullable<ConstructorParameters<Client["OfflineQueue"]>[0]["coordinator"]>;
declare const myBackend: {
  check(fileId: string, versionId: string): Promise<boolean>;
  link(operationId: string, fileId: string, versionId: string): Promise<string>;
  linked(operationId: string): Promise<boolean>;
};
declare function currentPrincipal(): Principal | null;
declare function getAuthHeaders(): Promise<Record<string, string>>;
declare function headersIssuedFor(principal: Principal): Record<string, string> | null;
declare function readHeadersFor(principal: Principal): Record<string, string> | null;
declare function readLocalSessionPrincipal(): Principal | null;
declare function readStoredAccessToken(principalId: string): string | null;
declare function report(error: unknown, entryId?: string): void;
`;

/** Each block as its own module, so fragments may use top-level await and repeat a name. */
function asModules(markdown) {
  return markdown.replace(/^(```(?:ts|typescript)[ \t]*\r?\n[\s\S]*?)^```/gm, (_, body) => `${body}export {};\n\`\`\``);
}

for (const file of [
  "filefn/docs/content/docs/core-concepts/offline.md",
  "filefn/docs/content/docs/features/offline.md",
  "filefn/docs/content/docs/recipes/opfs-offline.md",
]) {
  test(`${file}: the offline examples typecheck against the public client types`, () => {
    const recipe = { file, environment: { lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"], types: [] }, stubs: { "ambient.d.ts": offlineGuideAmbient } };
    const { blocks, diagnostics } = checkRecipe(recipe, asModules(read(recipe)));
    assert.ok(blocks.length > 0);
    assert.deepEqual(diagnostics, []);
  });
}

const sveltekitQuickstart = { file: "filefn/docs/content/docs/quickstart/sveltekit.md", environment: { lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"], types: [] }, stubs: {} };

test("the SvelteKit quickstart's offline client typechecks against the public client types", () => {
  const block = extractBlocks(read(sveltekitQuickstart)).find((b) => b.path === "src/lib/filefn.ts");
  assert.ok(block, "no src/lib/filefn.ts block");
  const { diagnostics } = checkRecipe(sveltekitQuickstart, `\`\`\`ts\n${block.code}\`\`\`\n`);
  assert.deepEqual(diagnostics, []);
});

test("the SvelteKit quickstart's offline client follows the live session, sends only that user's token and starts replay", async () => {
  const { createFilefnClient } = await importBlock(read(sveltekitQuickstart), "src/lib/filefn.ts", { "@filefn/client": fakeFileFnClient });
  let started = 0;
  const signedIn = { userId: "user-a", tenantId: "tenant-1", accessToken: "test-token-a" };
  let session = signedIn;
  const { options } = await withGlobals(
    { fakeFiles: { createOfflineSync: () => ({ start: () => { started += 1; } }) } },
    () => createFilefnClient(signedIn, () => session),
  );
  assert.equal(started, 1, "replays work queued before a reload");
  const { offline } = options;
  const userA = { kind: "user", principalId: "user-a", tenantId: "tenant-1" };
  assert.equal(offline.enabled, true);
  // The tenant the server resolves is part of the replay scope.
  assert.deepEqual(offline.partition, { serviceId: "app", principal: userA });
  assert.deepEqual(offline.currentPrincipal(), userA);
  assert.deepEqual(offline.getAuthHeaders(userA), { Authorization: "Bearer test-token-a" });
  // Online requests send this user's bearer token and no cookies.
  assert.equal(options.credentials, "omit");
  assert.deepEqual(options.getAuthHeaders(), { Authorization: "Bearer test-token-a" });

  // Same user in another tenant: not this partition's principal, so no token.
  session = { userId: "user-a", tenantId: "tenant-2", accessToken: "test-token-a2" };
  assert.deepEqual(offline.currentPrincipal(), { kind: "user", principalId: "user-a", tenantId: "tenant-2" });
  assert.equal(offline.getAuthHeaders(userA), null);
  assert.throws(() => options.getAuthHeaders(), /account changed/);

  // Another tab switched accounts: the queue sees the switch and user A's work gets no token.
  session = { userId: "user-b", tenantId: "tenant-1", accessToken: "test-token-b" };
  assert.deepEqual(offline.currentPrincipal(), { kind: "user", principalId: "user-b", tenantId: "tenant-1" });
  assert.equal(offline.getAuthHeaders(userA), null);
  assert.equal(offline.getAuthHeaders({ kind: "guest", namespace: "guest-test" }), null);

  assert.throws(() => options.getAuthHeaders(), /account changed/);

  // An app that updates its session object in place: still not this client's account.
  session = signedIn;
  Object.assign(signedIn, { userId: "user-c", tenantId: "tenant-3", accessToken: "test-token-c" });
  assert.throws(() => options.getAuthHeaders(), /account changed/);
  assert.deepEqual(offline.partition, { serviceId: "app", principal: userA });
  assert.equal(offline.getAuthHeaders(userA), null);

  session = null;
  assert.equal(offline.currentPrincipal(), null);
  assert.throws(() => options.getAuthHeaders(), /account changed/);
  assert.equal(offline.getAuthHeaders(userA), null);
});

test("the SvelteKit quickstart's server accepts the bearer token offline replays send", () => {
  const server = extractBlocks(read(sveltekitQuickstart)).find((b) => b.code.includes("resolveSession"));
  assert.ok(server, "no resolveSession block");
  assert.match(server.code, /authorization/i);
  assert.match(server.code, /Bearer/);
  assert.match(server.code, /tenantId/);
});

test("the documented and example CORS allowlists carry every header an upload or offline replay sends", () => {
  for (const file of [
    "filefn/docs/content/docs/quickstart/hono.md",
    "filefn/docs/content/docs/frameworks/hono.md",
    "filefn/docs/content/docs/frameworks/fastapi.md",
    "filefn/examples/production/server/src/index.ts",
  ]) {
    const source = readFileSync(resolve(repoRoot, file), "utf8");
    const list = /allow_?headers\s*[:=]\s*\[([^\]]*)\]/i.exec(source);
    assert.ok(list, `${file}: no allowed-headers list`);
    for (const header of ["authorization", "content-type", "x-idempotency-key", "x-filefn-replay-scope", "x-upload-session-token"]) {
      assert.match(list[1].toLowerCase(), new RegExp(`"${header}"`), `${file}: ${header}`);
    }
  }
});

const sveltekitFramework = { file: "filefn/docs/content/docs/frameworks/sveltekit.md" };
const clientReference = { file: "filefn/docs/content/docs/sdk/client.md" };
const browserEnvironment = { lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"], types: [] };

for (const [page, paths, stubs] of [
  [
    sveltekitFramework,
    ["src/lib/server/filefn.ts", "src/lib/client/filefn.ts"],
    `type LocalSession = { userId: string; tenantId?: string; accessToken: string };
declare module "$app/environment" { export const browser: boolean; }
declare module "$lib/client/session" { export const localSession: import("svelte/store").Readable<LocalSession | null>; }
declare module "$lib/server/auth" {
  export const authFn: { getSession(request: Request): Promise<LocalSession | null> };
}
declare module "$lib/server/infrastructure" {
  export const db: import("@superfunctions/db").Adapter;
  export const storage: import("@filefn/server").FileFnConfig["storage"];
}`,
  ],
  [
    clientReference,
    ["offline-client.ts"],
    `type LocalSession = { userId: string; tenantId?: string; accessToken: string };
declare const session: LocalSession;
declare function readLocalSession(): LocalSession | null;`,
  ],
]) {
  test(`${page.file}: offline setup typechecks against the public FileFn types`, () => {
    const blocks = extractBlocks(read(page)).filter((block) => paths.includes(block.path));
    assert.deepEqual(blocks.map((block) => block.path), paths);
    const examples = blocks.map(({ code }) => `\`\`\`ts\n${code}\`\`\`\n`).join("\n");
    const recipe = { ...page, environment: browserEnvironment, stubs: { "ambient.d.ts": stubs } };
    assert.deepEqual(checkRecipe(recipe, examples).diagnostics, []);
  });
}

test("the SvelteKit framework starts one account sync and authorizes only mounted proxy previews", async () => {
  const sessions = { current: { userId: "user-a", tenantId: "tenant-1", accessToken: "test-token-a" } };
  const calls = [];
  const fakes = {
    "$app/environment": "export const browser = true;",
    "$lib/client/session": "export const localSession = globalThis.sessions;",
    "svelte/store": "export const get = (store) => store.current;",
    "@filefn/client": "export const createFileFnClient = (options) => globalThis.makeClient(options);",
  };
  const globals = {
    sessions,
    durable: true,
    location: { origin: "https://app.example" },
    document: { baseURI: "https://other.example/" }, // a <base href> must not receive the bearer token
    makeClient: (options) => ({
      options,
      getOfflineQueue: () => ({ capabilities: () => ({ durable: globalThis.durable }) }),
      createOfflineSync: () => ({ start: () => calls.push("started") }),
      dispose: () => calls.push("disposed"),
    }),
    fetch: async (url, options) => {
      calls.push([new URL(url, document.baseURI).href, options]); // resolved as the browser does
      return new Response("image");
    },
  };

  await withGlobals(globals, async () => {
    const { getFilefnClient, disposeFilefnClient, loadPreviewSource } = await importBlock(
      read(sveltekitFramework), "src/lib/client/filefn.ts", fakes,
    );
    const first = getFilefnClient(sessions.current);
    assert.equal(getFilefnClient(sessions.current), first);
    assert.deepEqual(calls, ["started"]);
    assert.equal(first.options.offline.implicitReplay, false);
    assert.equal(first.options.credentials, "omit");
    assert.equal(first.options.baseUrl, "https://app.example/filefn");
    assert.deepEqual(first.options.getAuthHeaders(), { Authorization: "Bearer test-token-a" });

    const signal = new AbortController().signal;
    const proxyUrl = "/proxy/files/file-1/download";
    for (const url of ["blob:local-image", "https://storage.example/signed"]) {
      assert.equal(await loadPreviewSource(url, sessions.current, signal), url);
    }
    assert.deepEqual(calls, ["started"]);
    const preview = await loadPreviewSource(proxyUrl, sessions.current, signal);
    assert.equal(await preview.text(), "image");
    assert.deepEqual(calls.pop(), [
      `https://app.example/filefn${proxyUrl}`,
      { credentials: "omit", headers: { Authorization: "Bearer test-token-a" }, redirect: "error", signal },
    ]);
    // A signed URL that needs headers is fetched with them, never with the bearer token.
    const signedHeaders = { "x-test-signed": "test-value" };
    const signed = await loadPreviewSource("https://storage.example/signed", sessions.current, signal, signedHeaders);
    assert.equal(await signed.text(), "image");
    assert.deepEqual(calls.pop(), [
      "https://storage.example/signed",
      { credentials: "omit", headers: signedHeaders, redirect: "error", signal },
    ]);

    const previous = sessions.current;
    sessions.current = { ...previous, tenantId: "tenant-2", accessToken: "test-token-b" };
    assert.throws(() => first.options.getAuthHeaders(), /account changed/);
    assert.equal(first.options.offline.getAuthHeaders(first.options.offline.partition.principal), null);
    await assert.rejects(loadPreviewSource(proxyUrl, previous, signal), /account changed/);
    assert.notEqual(getFilefnClient(sessions.current), first);
    assert.deepEqual(calls, ["started", "disposed", "started"]);
    sessions.current = null;
    assert.equal(getFilefnClient(sessions.current), null);
    disposeFilefnClient();
    assert.deepEqual(calls, ["started", "disposed", "started", "disposed"]);

    // Without durable storage the client is still returned for online uploads, and no sync starts.
    globalThis.durable = false;
    sessions.current = previous;
    assert.ok(getFilefnClient(sessions.current));
    disposeFilefnClient();
    assert.deepEqual(calls, ["started", "disposed", "started", "disposed", "disposed"]);
  });
});

for (const [file, start] of [
  ["core-concepts/offline.md", ({ setupFileFn }, { session, readSession }) => setupFileFn(session, readSession, () => session.accessToken)],
  ["features/offline.md", ({ setupFileFn }, { session, readSession }) => setupFileFn(session, readSession, () => ({ Authorization: `Bearer ${session.accessToken}` }), {})],
  ["recipes/opfs-offline.md", ({ startOfflineUploads }, { session, readSession }) => startOfflineUploads(session, readSession)],
  ["sdk/client.md", () => {}], // creates its client when imported
  ["quickstart/sveltekit.md", ({ createFilefnClient }, { session, readSession }) => createFilefnClient(session, readSession)],
]) {
  test(`${file}: a <base href> cannot send the offline client's bearer token to another origin`, async () => {
    const markdown = read({ file: `filefn/docs/content/docs/${file}` });
    const clients = extractBlocks(markdown).filter(({ code }) => /createFileFnClient\([\s\S]*getAuthHeaders:/.test(code));
    assert.equal(clients.length, 1, "one client with account credentials");
    const session = { userId: "user-a", tenantId: "tenant-1", accessToken: "test-token-a" };
    const readSession = () => session;
    const globals = {
      session,
      readLocalSession: readSession,
      location: { origin: "https://app.example", href: "https://app.example/notes" },
      document: { baseURI: "https://other.example/" },
      fakeFiles: {
        getOfflineQueue: () => ({ capabilities: () => ({ durable: true }) }),
        createOfflineSync: () => ({ start() {} }),
      },
    };
    await withGlobals(globals, async () => {
      start(await importBlock(markdown, clients[0].path, { "@filefn/client": fakeFileFnClient }), { session, readSession });
      const { options } = globalThis.fakeFiles;
      assert.deepEqual(options.getAuthHeaders(), { Authorization: "Bearer test-token-a" });
      // Resolved as the browser does, against the document base.
      assert.equal(new URL(options.baseUrl, document.baseURI).href, "https://app.example/filefn");
    });
  });
}

/** Imports the page's Svelte snippets, compiled for the browser, over the page's own client helper. */
async function importSvelteSnippets(markdown, markers, fakes) {
  const { compile } = await import("svelte/compiler");
  // Node resolves "svelte" to its server build, which cannot mount a component.
  const browserSvelte = (path) => new URL(path, import.meta.resolve("svelte")).href;
  const snippets = [...markdown.matchAll(/^```svelte[ \t]*\r?\n([\s\S]*?)^```/gm)].map((match) => match[1]);
  const names = Object.keys(markers);
  const modules = names.map((name) => {
    const matches = snippets.filter((code) => code.includes(markers[name]));
    assert.equal(matches.length, 1, `one Svelte snippet with ${markers[name]}`);
    const { js } = compile(matches[0], { filename: `${name}.svelte`, generate: "client", discloseVersion: false });
    const code = js.code
      .replace(/^import '([^']+)'/gm, (_, specifier) => `import "${browserSvelte(`${specifier.replace("svelte/", "./")}.js`)}"`)
      .replace(/(from\s+)'([^']+)'/g, '$1"$2"')
      .replaceAll('"$lib/client/filefn"', '"../lib/client/filefn"');
    return `\`\`\`ts\n// src/snippets/${name}.ts\n${code}\n\`\`\``;
  });
  const entry = [...names.map((name) => `export { default as ${name} } from "./${name}";`), 'export { mount, unmount, flushSync, createRawSnippet } from "svelte";'];
  modules.push(`\`\`\`ts\n// src/snippets/entry.ts\n${entry.join("\n")}\n\`\`\``);
  return importBlock([markdown, ...modules].join("\n\n"), "src/snippets/entry.ts", { ...fakes, svelte: `export * from "${browserSvelte("./index-client.js")}";` });
}

test("the SvelteKit root layout and preview component follow the live session", async () => {
  const { JSDOM } = await import("jsdom");
  const { writable } = await import("svelte/store");
  const { window } = new JSDOM("<!doctype html><body></body>", { url: "https://app.example/" });
  const localSession = writable({ userId: "user-a", tenantId: "tenant-1", accessToken: "test-token-a" });
  const calls = [];
  const renders = [];
  const globals = {
    window,
    ...Object.fromEntries(["document", "navigator", "location", "Node", "Element", "HTMLElement", "Text", "Comment"].map((name) => [name, window[name]])),
    localSession,
    makeClient: ({ offline }) => {
      const { principalId, tenantId } = offline.partition.principal;
      const account = `${principalId}/${tenantId}`;
      return {
        getOfflineQueue: () => ({ capabilities: () => ({ durable: true }) }),
        createOfflineSync: () => ({ start: () => calls.push(`started ${account}`) }),
        dispose: () => calls.push(`disposed ${account}`),
        resolveRenderable: ({ fileId }) => new Promise((done) => {
          renders.push({ account, fileId, ready: (url) => done({ state: "ready", source: { mode: "original", url } }) });
        }),
      };
    },
  };
  const fakes = {
    "$app/environment": "export const browser = true;",
    "$lib/client/session": "export const localSession = globalThis.localSession;",
    "@filefn/client": "export const createFileFnClient = (options) => globalThis.makeClient(options);",
  };

  try {
    await withGlobals(globals, async () => {
      const { Layout, Preview, mount, unmount, flushSync, createRawSnippet } = await importSvelteSnippets(
        read(sveltekitFramework),
        { Layout: "<!-- src/routes/+layout.svelte -->", Preview: "client.resolveRenderable(" },
        fakes,
      );
      const target = window.document.body;
      const settle = async () => {
        await new Promise((done) => setTimeout(done));
        flushSync();
      };
      const imageSource = () => target.querySelector("img")?.getAttribute("src") ?? null;

      const mounted = new Set();
      const show = (component, props) => {
        const instance = mount(component, { target, props });
        mounted.add(instance);
        return instance;
      };
      const remove = async (instance) => {
        mounted.delete(instance);
        await unmount(instance);
      };

      try {
        // The layout alone starts replay on load, and follows every session change.
        const layout = show(Layout, { children: createRawSnippet(() => ({ render: () => "<main></main>" })) });
        flushSync();
        assert.ok(target.querySelector("main"));
        assert.deepEqual(calls.splice(0), ["started user-a/tenant-1"]);
        localSession.update((session) => ({ ...session, accessToken: "test-token-a2" }));
        assert.deepEqual(calls.splice(0), [], "a token refresh keeps the client");
        localSession.set({ userId: "user-a", tenantId: "tenant-2", accessToken: "test-token-b" });
        assert.deepEqual(calls.splice(0), ["disposed user-a/tenant-1", "started user-a/tenant-2"]);
        localSession.set(null);
        assert.deepEqual(calls.splice(0), ["disposed user-a/tenant-2"]);
        localSession.set({ userId: "user-a", tenantId: "tenant-1", accessToken: "test-token-a" });
        assert.deepEqual(calls.splice(0), ["started user-a/tenant-1"]);

        const preview = show(Preview, { fileId: "file-1" });
        flushSync();
        renders[0].ready("blob:preview-a");
        await settle();
        assert.equal(imageSource(), "blob:preview-a");

        // An account switch clears the previous account's preview before the next one resolves.
        localSession.set({ userId: "user-b", tenantId: "tenant-1", accessToken: "test-token-b" });
        flushSync();
        assert.equal(imageSource(), null);
        // A result for user B that arrives after sign-out is not shown.
        localSession.set(null);
        flushSync();
        renders[1].ready("blob:preview-b");
        await settle();
        assert.equal(imageSource(), null);
        assert.deepEqual(renders.map(({ account, fileId }) => [account, fileId]), [["user-a/tenant-1", "file-1"], ["user-b/tenant-1", "file-1"]]);
        await remove(preview);

        // Leaving the layout stops the sync and the session subscription.
        localSession.set({ userId: "user-a", tenantId: "tenant-1", accessToken: "test-token-a" });
        calls.length = 0;
        await remove(layout);
        localSession.set({ userId: "user-b", tenantId: "tenant-1", accessToken: "test-token-b" });
        assert.deepEqual(calls, ["disposed user-a/tenant-1"]);
      } finally {
        // A failed assertion leaves components mounted; unmount them while the globals are still set.
        for (const instance of [...mounted].reverse()) await remove(instance);
      }
    });
  } finally {
    window.close();
  }
});
