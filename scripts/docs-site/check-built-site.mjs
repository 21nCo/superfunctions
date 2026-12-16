import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Admit only declared local endpoints before importing or initializing the server.
const searchPath = process.argv[2] ?? "/docs/search.json";
if (!["/docs/search.json", "/search.json"].includes(searchPath)) {
  throw new Error("Expected /docs/search.json or /search.json");
}

// Run from a consuming workspace after its production build. Exercise the
// actual generated SvelteKit server; a successful build alone is not SSR proof.
const expectedEnvironment = process.env.DOCS_SITE_ENVIRONMENT;
const output = path.resolve(".svelte-kit/output/server");
const { Server } = await import(pathToFileURL(path.join(output, "index.js")));
const { manifest } = await import(pathToFileURL(path.join(output, "manifest.js")));
const server = new Server(manifest);
await server.init({ env: {} });
const results = [];
for (const [route, status] of [["/", 200], ["/docs", 200], ["/docs/__missing_docs_contract__", 404]]) {
  const response = await server.respond(new Request(`http://localhost${route}`), { getClientAddress: () => "127.0.0.1" });
  const html = await response.text();
  // A site may send the bare root to its docs home (every Rails site does).
  if (route === "/" && isDocsRedirect(response)) {
    results.push({ route, status: response.status, location: "/docs" });
    continue;
  }
  assert.equal(response.status, status, route);
  // Rails sites bake the indexing policy into the build; make sure it is this environment's.
  // (BotFn and ReviewFn have not moved to Rails and carry no policy yet.)
  if (route === "/docs" && expectedEnvironment && html.includes('class="rails-docs')) {
    assert.equal(
      response.headers.get("x-robots-tag"),
      expectedEnvironment === "live" ? null : "noindex, nofollow",
      `/docs indexing policy does not match a ${expectedEnvironment} build`,
    );
  }
  const titles = [...html.matchAll(/<title[^>]*>([\s\S]*?)<\/title>/g)].map((match) => match[1].trim());
  assert.equal(titles.length, 1, `${route} must have exactly one title`);
  assert(titles[0], `${route} title must not be empty`);
  if (route === "/") assert.equal([...html.matchAll(/<meta[^>]*name="description"[^>]*>/g)].length, 1);
  results.push({ route, status, titles });
}
function isDocsRedirect(response) {
  return [301, 302, 307, 308].includes(response.status) && response.headers.get("location") === "/docs";
}

// All consumers mount search at /docs; an explicit path can check a legacy alias.
const search = await server.respond(new Request(`http://localhost${searchPath}`), { getClientAddress: () => "127.0.0.1" });
assert.equal(search.status, 200);
const artifact = await search.json();
assert(Array.isArray(artifact.documents));
const child = artifact.documents.find((document) => document.path?.startsWith("/docs/") && document.title);
assert(child, "The built artifact must contain a titled child route");
const childResponse = await server.respond(new Request(`http://localhost${child.path}`), { getClientAddress: () => "127.0.0.1" });
assert.equal(childResponse.status, 200);
const childHtml = await childResponse.text();
const childTitles = [...childHtml.matchAll(/<title[^>]*>([\s\S]*?)<\/title>/g)].map((match) => match[1].trim());
assert.equal(childTitles.length, 1);
const decodeHtml = (value) => value.replace(/&(amp|lt|gt|quot|#39|#x27);/g, (_, entity) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", "#x27": "'" })[entity]);
// Rails pages append the site name: "<page title>: <Name> docs".
const childTitle = decodeHtml(childTitles[0]);
assert(
  childTitle === child.title || (childTitle.startsWith(`${child.title}: `) && childTitle.endsWith(" docs")),
  `Child title must override the layout fallback (got ${JSON.stringify(childTitle)})`,
);
console.log(JSON.stringify({ routes: results, child: { path: child.path, title: childTitles[0] }, searchPath, searchDocuments: artifact.documents.length }));
