import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildLlmsTxtArtifacts, buildManifest, buildSearchIndex } from "@docsfn/core";
import { createDocsSearchRuntime } from "@docsfn/core/search-runtime";
import { FsContentProvider } from "@docsfn/provider-fs";
import { docsProducts, repoRoot } from "../../scripts/cloudflare-docs/config.mjs";
import docsConfig from "../docsfn.config.mjs";
import { docsSearchAdapter } from "../src/lib/docs-search.ts";
import { withSearchIdentifiers } from "../src/lib/server/search-identifiers.ts";
import {
  buildFunctionIndex, publicFunctionSites, readDocsContent, readPublicOwners, readPublicReleases, readStatuses,
  registryRelease, renderDocsContent,
} from "../scripts/content.mjs";

const readme = await readFile(join(repoRoot, "README.md"), "utf8");
const source = await readDocsContent(fileURLToPath(new URL("../content/docs/", import.meta.url)));
const owners = await readPublicOwners();
const releases = await readPublicReleases(owners);
const sites = publicFunctionSites(docsProducts, owners.paths);

// Every page of the site renders, so a new page needs no edit here. The registry is a stand-in, and each
// package.json is ahead of it.
function render(statuses = readStatuses(readme), files = source, lookups = []) {
  return renderDocsContent(files, {
    functions: buildFunctionIndex(statuses, sites),
    releases,
    publicPython: owners.python,
    readManifest: async (path) => ({
      ...JSON.parse(await readFile(join(repoRoot, path, "package.json"), "utf8")), version: "99.0.0",
    }),
    fetchRegistry: (url) => {
      lookups.push(url);
      return Response.json({ version: "1.2.3", info: { version: "1.2.3" } });
    },
  });
}

async function build(t, content) {
  const cwd = await mkdtemp(join(tmpdir(), "superfunctions-docs-test-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await Promise.all(Object.entries(content).map(async ([name, text]) => {
    const file = join(cwd, "content/docs", name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  }));
  const siteContent = { root: cwd, docsDir: docsConfig.content.docsDir };
  return buildManifest(new FsContentProvider(siteContent), { ...docsConfig, content: siteContent });
}

test("central search keeps lexical matches and a small typo, and rejects partial noise", async (t) => {
  const manifest = await build(t, await render());
  const artifact = withSearchIdentifiers(await buildSearchIndex(manifest, { search: docsConfig.search }), manifest);
  const runtime = createDocsSearchRuntime({ artifact, searchAdapters: [docsSearchAdapter] });

  for (const [query, expected] of [
    ["queue", "@superfunctions/queue"],
    ["quue", "@superfunctions/queue"],
    ["file upload", "@superfunctions/files"],
    ["rate limit", "@superfunctions/middleware"],
    ["@superfunctions/db", "@superfunctions/db"],
    ["oauth", "Requests, sign-in and errors"],
    ["error", "Requests, sign-in and errors"],
    ["log", "LogFn"],
    ["errors createErrorRegistry", "@superfunctions/errors"],
    ["how do I verify a webhook", "@superfunctions/webhooks"],
    ["how do we verify a webhook", "@superfunctions/webhooks"],
    ["when should I use queue", "@superfunctions/queue"],
    ["FLOWFN_QUEUE_TABLE_MISSING", "@superfunctions/queue"],
    ["delete_many", "superfunctions-sqlalchemy"],
    ["create_router", "superfunctions-fastapi"],
    ["createS3StorageAdapter", "@superfunctions/storage-s3"],
    ["toSvelteKitHandlers", "@superfunctions/http-sveltekit"],
    ["zzzz-no-such-package", undefined],
    ["zzzz storage", undefined],
  ]) {
    const [first] = await runtime.query({ query, limit: 10 });
    assert.equal(first?.title, expected, query);
  }
  for (const query of ["connect my database", "how does authfn work", "oauth redirects", "why does my webhook fail", "tell me about queues"]) {
    assert.ok((await runtime.query({ query, limit: 10 })).length > 0, query);
  }
  for (const [query, title] of [
    ["filefn createServer", "FileFn"],
    ["FileFn app.createServer", "FileFn"],
    ["queue.migrate()", "@superfunctions/queue"],
    ["exchangeToken", "@superfunctions/oauth-http"],
  ]) {
    const hits = await runtime.query({ query, limit: 10 });
    assert.ok(hits.some((hit) => hit.title === title), query);
  }

  await t.test("authorize ranks documented names before prose matches", async () => {
    const hits = await runtime.query({ query: "authorize", limit: 10 });
    const exactIds = new Set(artifact.documents.filter(({ tags }) => tags.includes("authorize")).map(({ id }) => id));
    const firstProse = hits.findIndex(({ id }) => !exactIds.has(id));
    assert.ok(firstProse >= 0, "prose hits should still be present");
    for (const title of ["DataFn", "SecFn"]) {
      assert.ok(hits.slice(0, firstProse).some((hit) => hit.title === title), `${title} should precede prose hits`);
    }
  });

  for (const [query, titles] of [
    ["server.router.handle()", ["FileFn", "DataFn"]],
    ["server.router.handle (options)", ["FileFn", "DataFn"]],
    ["handle", ["FileFn", "DataFn"]],
    ["await auth.router.handler(request)", ["Getting started"]],
    ["handle catalog", ["BillFn"]],
    ["authorize(request) storage", ["@superfunctions/storage-azure"]],
  ]) {
    await t.test(`${query} finds the pages that document it`, async () => {
      const hits = await runtime.query({ query, limit: 10 });
      for (const title of titles) assert.ok(hits.some((hit) => hit.title === title), title);
    });
  }

  await t.test("database ranks the topic title first", async () => {
    const [first] = await runtime.query({ query: "database", limit: 10 });
    assert.equal(first?.title, "Database and migrations");
  });

  await t.test("parenthesized prose still narrows the search", async () => {
    for (const [query, title] of [
      ["database (postgres)", "Database and migrations"],
      ["AuthFn (OAuth)", "AuthFn"],
    ]) {
      const [first] = await runtime.query({ query, limit: 10 });
      assert.equal(first?.title, title, query);
    }
  });

  await t.test("AuthFn ranks its own page before pages that use its name in code", async () => {
    const [first] = await runtime.query({ query: "AuthFn", limit: 10 });
    assert.equal(first?.path, "/docs/functions/authfn");
  });

  await t.test("every product name ranks its own page first", async () => {
    const products = artifact.documents.filter(({ path }) =>
      path === "/docs" || path === "/docs/super-console" || /^\/docs\/functions\/[^/]+$/.test(path));
    for (const { title, path } of products) {
      const [first] = await runtime.query({ query: title, limit: 10 });
      assert.equal(first?.path, path, title);
    }
  });

  await t.test("a prose hit does not prevent correcting a word alongside a product name", async () => {
    for (const [query, title] of [
      ["DataFn examples", "DataFn"],
      ["AuthFn errors", "AuthFn"],
      ["DataFn migrations", "DataFn"],
      ["ApiFn examples", "ApiFn"],
    ]) {
      const [first] = await runtime.query({ query, limit: 10 });
      assert.equal(first?.title, title, query);
    }
  });

  await t.test("pasted call arguments are optional search terms", async () => {
    const names = await runtime.query({ query: "createServer()", limit: 10 });
    assert.ok(names.some(({ title }) => title === "FileFn"));
    for (const query of ["createServer(options)", "createServer (options)", 'createServer(getOptions("x)"))']) {
      const hits = await runtime.query({ query, limit: 10 });
      assert.deepEqual(new Set(hits.map(({ id }) => id)), new Set(names.map(({ id }) => id)), query);
    }
  });

  await t.test("matching pasted arguments rank the page with that call first", async () => {
    for (const [query, title] of [
      ["console.log(sms.id, sms.status);", "SendFn"],
      ["app.createServer({ database, storage, ... })", "FileFn"],
    ]) {
      const [first] = await runtime.query({ query, limit: 10 });
      assert.equal(first?.title, title, query);
    }
  });

  await t.test("a result names the section and line that match", async () => {
    for (const [query, title, slug, line] of [
      ["toHono", "@superfunctions/http-hono", "main-exports", /toHono/],
      ["FLOWFN_QUEUE_TABLE_MISSING", "@superfunctions/queue", undefined, /FLOWFN_QUEUE_TABLE_MISSING/],
      ["quue", "@superfunctions/queue", undefined, /queue/i],
    ]) {
      const [first] = await runtime.query({ query, limit: 10 });
      assert.equal(first?.title, title, query);
      if (slug) assert.equal(first.section?.slug, slug, query);
      assert.match(first.line ?? "", line, query);
    }
  });

  await t.test("a result shows no line when only the heading matches", async () => {
    const found = await runtime.query({ query: "provision", limit: 10 });
    assert.ok(found.some(({ section, line }) => /provision/i.test(section?.title) && !line));
    for (const { line } of found) assert.match(line ?? "provision", /provision/i);
  });

  await t.test("every section a result opens is a heading of its page", async () => {
    for (const query of ["createRouter", "webhook", "how do I verify a webhook", "database"]) {
      for (const { path, section } of await runtime.query({ query, limit: 10 })) {
        if (!section) continue;
        const page = Object.values(manifest.pages).find((entry) => entry.path === path);
        assert.ok(page.headings.some(({ slug }) => slug === section.slug), `${query}: ${path}#${section.slug}`);
      }
    }
  });

  await t.test("a query that matches only the page title opens the page itself", async () => {
    const [first] = await runtime.query({ query: "Super Console", limit: 10 });
    assert.equal(first?.path, "/docs/super-console");
    assert.equal(first.section, undefined);
  });
});

test("the README covers each required live docs site and is the source of the published states", async () => {
  const statuses = readStatuses(readme);
  const index = buildFunctionIndex(statuses, sites);
  const required = sites.filter(([, product]) => product.directoryVisibility !== "while-listed").map(([slug]) => slug);
  assert.deepEqual(required.filter((slug) => !statuses.has(slug)), []);
  assert.deepEqual(new Set(index.map(({ slug }) => slug)), new Set(sites.map(([slug]) => slug).filter((slug) => statuses.has(slug))));
  assert.equal(docsProducts.superfunctions.hosts.live, "superfunctions.com");
  assert.ok(!index.some(({ slug }) => slug === "superfunctions"));

  const rendered = (await render(statuses))["functions/index.md"];
  assert.ok(rendered.includes(`Browse ${index.length} functions`));
  for (const { name, slug, href } of index) {
    assert.ok(rendered.includes(`| ${name}<br><small>${statuses.get(slug).status}</small> |`));
    assert.ok(rendered.includes(`[Docs](${href})`));
  }
  const entry = index.find(({ slug }) => slug === "authfn");
  const changedStatus = entry.status === "stable" ? "beta" : "stable";
  const statusReadme = `## Test functions
| Function | Status | Description |
| --- | --- | --- |
| AuthFn | ${entry.status} | Test description. |
`;
  const changedReadme = statusReadme.replace(`| ${entry.status} |`, `| ${changedStatus} |`);
  assert.notEqual(changedReadme, statusReadme);
  assert.ok((await render(readStatuses(changedReadme)))["functions/index.md"].includes(`| AuthFn<br><small>${changedStatus}</small> |`));
  const internal = new Map(statuses).set("authfn", { ...statuses.get("authfn"), description: "See SFNS-1." });
  await assert.rejects(render(internal), /internal text from README\.md: "SFNS-1"/);
});

test("a new section is found automatically and removing a function also removes its primer and discovery entries", async (t) => {
  const listed = sites.filter(([slug]) => readStatuses(readme).has(slug));
  const [departing] = listed.find(([, product]) => product.directoryVisibility === "while-listed") ?? listed[0];
  const primer = `functions/${departing}.md`;
  const content = {
    ...source,
    [primer]: `---\ntitle: ${departing} primer\n---\n\nPrimer for ${departing}.\n`,
    "runtime/index.md": "---\ntitle: Runtime\n---\n\nNew section.\n",
  };
  const before = await render(readStatuses(readme), content);
  assert.ok(before["functions/index.md"].includes(`[Primer](/docs/functions/${departing})`));

  const removedReadme = readme.split("\n").filter((line) => !new RegExp(`^\\| (?:\\[)?${departing}(?:\\]| )`, "i").test(line)).join("\n");
  assert.notEqual(removedReadme, readme);
  const after = await render(readStatuses(removedReadme), content);
  assert.ok(!Object.hasOwn(after, primer));

  // The same for a function whose pages are in a folder.
  const { [primer]: page, ...others } = content;
  const folder = { ...others, [`functions/${departing}/index.md`]: page, [`functions/${departing}/meta.json`]: "{}" };
  assert.ok((await render(readStatuses(readme), folder))["functions/index.md"].includes(`[Primer](/docs/functions/${departing})`));
  assert.deepEqual(Object.keys(await render(readStatuses(removedReadme), folder)).filter((path) => path.includes(departing)), []);
  const manifest = await build(t, after);
  const index = Object.values(manifest.pages).find(({ path }) => path === "/docs/functions");
  // Exercise DocsFn's document selection without requiring a prior SearchFn workspace build.
  const searchAdapter = {
    name: "test-index",
    async createIndexEngine() {
      const entries = [];
      return { add: (entry) => entries.push(entry), exportSnapshot: () => ({ entries }) };
    },
  };
  const search = await buildSearchIndex(manifest, { search: docsConfig.search, searchAdapter });
  assert.ok(search.documents.some(({ path }) => path === "/docs/functions"));
  const llms = buildLlmsTxtArtifacts(manifest, { canonicalUrl: `https://${docsProducts.superfunctions.hosts.dev}` });

  assert.ok(Object.values(manifest.pages).some(({ path }) => path === "/docs/runtime"));
  assert.match(JSON.stringify(manifest.sidebars), /\/docs\/runtime/);
  for (const artifact of [index.body, manifest, search, llms]) {
    assert.ok(!JSON.stringify(artifact).toLowerCase().includes(departing));
  }
});

test("package facts use only the registry release and the local manifest exports", async () => {
  const lookups = [];
  const page = (await render(undefined, undefined, lookups))["packages/http/index.md"];
  assert.ok(lookups.includes("https://registry.npmjs.org/%40superfunctions%2Fhttp/latest"));
  assert.match(page, /title: '@superfunctions\/http'/);
  assert.match(page, /Published version: \[1\.2\.3\]\(https:\/\/www\.npmjs\.com\/package\/@superfunctions\/http\)/);
  assert.match(page, /`@superfunctions\/http\/middleware`/);
  assert.doesNotMatch(page, /99\.0\.0/);
});

const noPause = async () => {};

test("registry lookups distinguish missing releases from errors and handle PyPI", async () => {
  const mock = (status) => () => new Response(null, { status });
  const name = "test-package";
  assert.equal((await registryRelease("npm", name, mock(404))).version, null);
  await assert.rejects(registryRelease("npm", name, mock(503), noPause), /HTTP 503/);
  const release = await registryRelease("pypi", name, (url) => {
    assert.equal(url, "https://pypi.org/pypi/test-package/json");
    return Response.json({ info: { version: "1.2.0rc1" } });
  });
  assert.deepEqual(release, { url: "https://pypi.org/project/test-package/", version: "1.2.0rc1" });
});

// Each step is one request: an Error is a request that fails, a number is the status of an empty answer.
function registry(...steps) {
  const asked = [];
  const pauses = [];
  const fetchRegistry = async (url) => {
    const step = steps[asked.push(url) - 1] ?? 200;
    if (step instanceof Error) throw step;
    return step === 200 ? Response.json({ info: { version: "1.2.3" } }) : new Response(null, { status: step });
  };
  const lookup = () => registryRelease("pypi", "test-package", fetchRegistry, async (attempt) => pauses.push(attempt));
  return { asked, pauses, lookup };
}

const networkFault = new TypeError("fetch failed");
const timeLimit = new DOMException("The operation was aborted due to timeout", "TimeoutError");

test("a registry lookup asks again after a short fault", async (t) => {
  for (const [label, fault] of [["network fault", networkFault], ["time limit", timeLimit], ["429", 429], ["503", 503]]) {
    await t.test(label, async () => {
      const { asked, pauses, lookup } = registry(fault);
      assert.equal((await lookup()).version, "1.2.3");
      assert.equal(asked.length, 2);
      assert.deepEqual(pauses, [1]);
    });
  }

  await t.test("a connection lost while the answer is read", async () => {
    let asked = 0;
    const release = await registryRelease("pypi", "test-package", () => {
      asked += 1;
      if (asked > 1) return Response.json({ info: { version: "1.2.3" } });
      return new Response(new ReadableStream({ start: (stream) => stream.error(new TypeError("terminated")) }));
    }, noPause);
    assert.equal(release.version, "1.2.3");
    assert.equal(asked, 2);
  });
});

test("a registry lookup fails after three faults and names the package and the address", async (t) => {
  for (const [label, fault, reason] of [["network fault", networkFault, "fetch failed"], ["503", 503, "HTTP 503"]]) {
    await t.test(label, async () => {
      const { asked, pauses, lookup } = registry(fault, fault, fault);
      await assert.rejects(lookup(), {
        message: `Cannot read pypi metadata for test-package (${reason}) at https://pypi.org/pypi/test-package/json`,
      });
      assert.equal(asked.length, 3);
      assert.deepEqual(pauses, [1, 2]);
    });
  }
});

test("a registry lookup asks only once when the registry has answered", async () => {
  const missing = registry(404);
  assert.equal((await missing.lookup()).version, null);
  assert.equal(missing.asked.length, 1);

  const refused = registry(403);
  await assert.rejects(refused.lookup(), /HTTP 403/);
  assert.equal(refused.asked.length, 1);

  let asked = 0;
  await assert.rejects(registryRelease("pypi", "test-package", () => {
    asked += 1;
    return new Response("not JSON");
  }, noPause), /Cannot read pypi metadata for test-package/);
  assert.equal(asked, 1);
});
