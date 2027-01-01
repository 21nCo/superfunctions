// The three first-use repairs of SFNS-653, in a real browser against the built site.
// Run `pnpm --filter @superfunctions/docs run test:browser` after a build. BROWSER selects
// chromium (default), webkit or firefox; the browser itself comes from `playwright install`.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const docsRoot = fileURLToPath(new URL("../../", import.meta.url));
// UIfn's Svelte package declares Playwright; the docs workspace has no dependency of its own on it.
const playwright = createRequire(new URL("../../../uifn/svelte/package.json", import.meta.url))("playwright");
const viteRoot = dirname(createRequire(import.meta.url).resolve("vite/package.json"));
const engine = process.env.BROWSER ?? "chromium";
const port = Number(process.env.DOCS_TEST_PORT ?? 4179);
const origin = `http://127.0.0.1:${port}`;

let server;
let browser;

before(async () => {
  server = spawn(process.execPath, [join(viteRoot, "bin/vite.js"), "preview", "--host", "127.0.0.1", "--port", String(port), "--strictPort"], {
    cwd: docsRoot, stdio: ["ignore", "ignore", "inherit"],
  });
  const deadline = Date.now() + 60_000;
  while (!(await fetch(`${origin}/docs`).catch(() => undefined))?.ok) {
    if (server.exitCode !== null || Date.now() > deadline) throw new Error("The docs preview did not start; build the site first.");
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  browser = await playwright[engine].launch();
}, { timeout: 90_000 });

after(async () => {
  await browser?.close();
  if (server && server.exitCode === null) {
    const exited = once(server, "exit");
    server.kill("SIGTERM");
    await exited;
  }
});

async function withPage(width, run) {
  const context = await browser.newContext({ viewport: { width, height: width < 600 ? 844 : 900 } });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await run(page);
  } finally {
    await context.close();
  }
}

async function openSearch(page, query, path = "/docs") {
  await page.goto(origin + path, { waitUntil: "networkidle" });
  await page.keyboard.press("ControlOrMeta+k");
  const dialog = page.getByRole("dialog");
  const box = dialog.locator("input");
  const results = dialog.locator("li a");
  await box.fill(query);
  await results.first().waitFor();
  return { dialog, box, results };
}

const address = (page) => {
  const { pathname, hash } = new URL(page.url());
  return pathname + hash;
};

/** How far the heading starts below the header; negative while the header covers it. */
const headingGap = (page, id) => page.evaluate((heading) =>
  Math.round(document.getElementById(heading).getBoundingClientRect().top - document.querySelector(".rails-header").getBoundingClientRect().bottom), id);

/** Scrolls on as a reader does, and fails if the page did not move. */
async function scrollOn(page, id, distance) {
  const moved = async () => await headingGap(page, id) < -100;
  await page.mouse.move(200, 500);
  await page.mouse.wheel(0, distance);
  await page.waitForTimeout(500);
  // Playwright's WebKit does not scroll these pages by wheel, also without the scroll repair.
  if (!await moved()) await page.keyboard.press("PageDown");
  await page.waitForTimeout(500);
  assert.ok(await moved(), "the page did not scroll");
}

async function assertHeadingInPlace(page, id, label) {
  // Two equal readings: the page has stopped moving.
  let gap;
  for (let tries = 0; tries < 20; tries += 1) {
    const next = await headingGap(page, id);
    if (next === gap) break;
    gap = next;
    await page.waitForTimeout(150);
  }
  // A heading near the end of a short page cannot reach the header; then the page is at its end.
  const atEnd = await page.evaluate(() => scrollY > 0 && scrollY + innerHeight >= document.documentElement.scrollHeight - 2);
  assert.ok(gap >= 0 && (gap <= 40 || atEnd), `${label}: #${id} starts ${gap}px below the header`);
}

describe("a search result opens the matching section", () => {
  test("toHono shows its section and line, and opens there", () => withPage(1280, async (page) => {
    const { results } = await openSearch(page, "toHono");
    const [title, section, line, ...rest] = (await results.first().innerText()).split("\n").map((text) => text.trim()).filter(Boolean);
    assert.equal(title, "@superfunctions/http-hono");
    assert.deepEqual(rest, []);
    assert.equal(section, "Main exports");
    assert.match(line, /toHono/);
    await results.first().click();
    await page.waitForURL("**/docs/packages/http/http-hono#main-exports");
    await assertHeadingInPlace(page, "main-exports", "opened from search");
  }));

  test("every createRouter result says which section and line matched", () => withPage(390, async (page) => {
    const { results } = await openSearch(page, "createRouter");
    const texts = await results.allInnerTexts();
    assert.equal(texts.length, 10);
    for (const text of texts) assert.match(text.split("\n").slice(1).join("\n"), /createRouter/i, text);
  }));

  test("a result that matches only the title opens the page", () => withPage(1280, async (page) => {
    const { results } = await openSearch(page, "Super Console");
    await results.first().click();
    await page.waitForURL("**/docs/super-console");
    assert.equal(address(page), "/docs/super-console");
  }));
});

describe("the search box works from the keyboard", () => {
  test("Enter opens the first result when none is marked", () => withPage(1280, async (page) => {
    const { dialog, box, results } = await openSearch(page, "toHono");
    const target = await results.first().getAttribute("href");
    await box.press("Enter");
    await dialog.waitFor({ state: "hidden" });
    await page.waitForURL(`**${target}`);
  }));

  test("arrow keys mark a result for screen readers and Enter opens it", () => withPage(1280, async (page) => {
    const { dialog, box, results } = await openSearch(page, "createRouter");
    const marked = async () => {
      const id = await box.getAttribute("aria-activedescendant");
      const selected = await dialog.locator('[role="option"][aria-selected="true"]').evaluateAll((options) => options.map((option) => option.id));
      assert.deepEqual(selected, id ? [id] : []);
      return results.evaluateAll((links, current) => links.findIndex((link) => link.id === current), id);
    };
    assert.equal(await marked(), -1);
    for (const [key, index] of [["ArrowDown", 0], ["ArrowDown", 1], ["ArrowDown", 2], ["ArrowUp", 1]]) {
      await box.press(key);
      assert.equal(await marked(), index, key);
    }
    const target = await results.nth(1).getAttribute("href");
    await box.press("Enter");
    await page.waitForURL(`**${target}`);
  }));

  test("Enter does not outlive the box it was pressed in", () => withPage(1280, async (page) => {
    let releaseSearch;
    const searchReady = new Promise((resolve) => { releaseSearch = resolve; });
    await page.route("**/docs/search.json", async (route) => { await searchReady; await route.continue(); });
    await page.goto(`${origin}/docs`, { waitUntil: "networkidle" });
    for (const key of ["ControlOrMeta+k", ..."toHono", "Enter", "Escape"]) await page.keyboard.press(key);
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    await page.keyboard.press("ControlOrMeta+k");
    await page.getByRole("dialog").waitFor();
    releaseSearch();
    await page.getByRole("dialog").locator("li a").first().waitFor();
    assert.equal(address(page), "/docs");
  }));

  test("one Escape closes the box while it holds a search", () => withPage(1280, async (page) => {
    const { dialog, box } = await openSearch(page, "toHono");
    await box.press("Escape");
    await dialog.waitFor({ state: "hidden", timeout: 2000 });
  }));
});

const sections = [
  ["/docs/functions/searchfn", "server-setup", 0],
  ["/docs/together/going-to-production", "deliver-and-receive-webhooks", 2],
];

/** Holds the diagram library back, so diagrams above the section grow after the page has loaded. */
async function delayDiagrams(page, ready) {
  await page.route("**/_app/immutable/**/*.js", async (route) => {
    const response = await route.fetch();
    if ((await response.text()).includes("mermaidAPI")) await (ready ?? new Promise((resolve) => setTimeout(resolve, 3000)));
    await route.fulfill({ response }).catch(() => {});
  });
}

/** Where the last table, below every diagram, is on the screen. */
const readerLine = (page) => page.evaluate(() => [...document.querySelectorAll("main table")].at(-1).getBoundingClientRect().top);

function assertSameLine(now, before, label) {
  assert.ok(Math.abs(now - before) <= 2, `${label}: the reader's line was at ${before}px and is now at ${now}px`);
}

describe("a section address shows its heading below the header", () => {
  for (const width of [390, 1280]) {
    for (const [path, id, diagrams] of sections) {
      test(`${path}#${id} at ${width}px`, () => withPage(width, async (page) => {
        await delayDiagrams(page);
        const settled = async (label) => {
          if (diagrams) await page.locator(".diagram svg").nth(diagrams - 1).waitFor();
          await assertHeadingInPlace(page, id, label);
        };
        await page.goto(`${origin}${path}#${id}`, { waitUntil: "networkidle" });
        await settled("opened");
        await page.reload({ waitUntil: "networkidle" });
        await settled("reloaded");
        // Away inside the site, and back.
        await page.locator(".rails-header nav a", { hasText: "Packages" }).click();
        await page.waitForURL("**/docs/packages");
        await page.goBack();
        await page.locator(`#${id}`).waitFor();
        await settled("went back");
      }));
    }
  }

  for (const width of [390, 1280]) {
    test(`reload and Back return a reader who had scrolled on to their own place at ${width}px`, () => withPage(width, async (page) => {
      // An early section, so there is room to scroll on.
      const [path, id] = ["/docs/functions/searchfn", "install"];
      await page.goto(`${origin}${path}#${id}`, { waitUntil: "networkidle" });
      await assertHeadingInPlace(page, id, "opened");
      await scrollOn(page, id, 500);
      const place = await headingGap(page, id);
      const assertReaderPlace = async (label) => {
        await page.waitForTimeout(500);
        const gap = await headingGap(page, id);
        assert.ok(Math.abs(gap - place) <= 40, `${label}: #${id} was ${place}px from the header and is now ${gap}px`);
      };
      // Playwright's own reload makes Firefox forget the history entry's state; the page's reload keeps it.
      await Promise.all([page.waitForEvent("load"), page.evaluate(() => location.reload())]);
      await page.waitForLoadState("networkidle");
      await assertReaderPlace("reloaded");
      await page.locator(".rails-header nav a", { hasText: "Packages" }).click();
      await page.waitForURL("**/docs/packages");
      await page.goBack();
      await page.locator(`#${id}`).waitFor();
      await assertReaderPlace("went back");
    }));
  }

  test("a reader who scrolls before the page's scripts start keeps their place", () => withPage(390, async (page) => {
    let start;
    const started = new Promise((resolve) => { start = resolve; });
    await page.route("**/_app/immutable/**/*.js", async (route) => {
      await started;
      await route.continue().catch(() => {});
    });
    await page.goto(`${origin}/docs/functions/searchfn#install`, { waitUntil: "commit" });
    await page.locator("#install").waitFor();
    await page.waitForTimeout(500);
    await scrollOn(page, "install", 500);
    const place = await page.evaluate(() => scrollY);
    start();
    await page.waitForFunction(() => document.documentElement.style.getPropertyValue("--docsfn-sticky-top-offset"));
    await page.waitForTimeout(700);
    const after = await page.evaluate(() => scrollY);
    assert.ok(Math.abs(after - place) <= 40, `scrolled to ${place}, then moved to ${after}`);
  }));

  for (const width of [390, 1280]) {
    test(`a late diagram does not move a reader who has scrolled on at ${width}px`, () => withPage(width, async (page) => {
      const [path, id, diagrams] = sections[1];
      let releaseDiagrams;
      const ready = new Promise((resolve) => { releaseDiagrams = resolve; });
      await delayDiagrams(page, ready);
      await page.goto(`${origin}${path}#${id}`);
      await page.locator("html[data-theme]").waitFor();
      await page.waitForFunction(() => document.documentElement.style.getPropertyValue("--docsfn-sticky-top-offset"));
      await scrollOn(page, id, 2500);
      const before = await readerLine(page);
      assert.equal(await page.locator(".diagram svg").count(), 0, "the diagrams came before the reader scrolled");
      releaseDiagrams();
      await page.locator(".diagram svg").nth(diagrams - 1).waitFor();
      await page.waitForTimeout(300);
      assertSameLine(await readerLine(page), before, "diagrams drawn");
    }));

    for (const [path, diagrams] of [
      ["/docs/together/going-to-production#deliver-and-receive-webhooks", 2],
      ["/docs/together/going-to-production", 2],
      ["/docs/together/database-and-migrations", 1],
    ]) {
      test(`reload and Back keep the place of a reader below a diagram: ${path} at ${width}px`, () => withPage(width, async (page) => {
        // No delayDiagrams here: intercepting requests turns the browser's cache off, and the web fonts
        // then also arrive after the place was restored.
        const drawn = async () => {
          await page.locator(".diagram svg").nth(diagrams - 1).waitFor();
          await page.waitForTimeout(500);
        };
        await page.goto(origin + path, { waitUntil: "networkidle" });
        await drawn();
        // A reader's own input first, then a place below the last diagram.
        await page.mouse.move(200, 500);
        await page.keyboard.press("PageDown");
        await page.waitForTimeout(400);
        await page.locator(".diagram").nth(diagrams - 1).evaluate((diagram) => scrollBy({ top: diagram.getBoundingClientRect().bottom + 100, behavior: "instant" }));
        await page.waitForTimeout(300);
        const place = await readerLine(page);
        for (const label of ["reloaded", "reloaded again"]) {
          await Promise.all([page.waitForEvent("load"), page.evaluate(() => location.reload())]);
          await drawn();
          assertSameLine(await readerLine(page), place, label);
        }
        await page.locator(".rails-header nav a", { hasText: "Packages" }).click();
        await page.waitForURL("**/docs/packages");
        await page.goBack();
        await drawn();
        assertSameLine(await readerLine(page), place, "went back");
      }));
    }
  }
});
