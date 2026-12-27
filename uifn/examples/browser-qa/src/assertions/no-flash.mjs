import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PNG } from "pngjs";

const loadedSelector = '[data-uifn-workbench="svelte"][data-uifn-loaded="true"]';
// Slow enough that a page which waits for its JavaScript or CSS paints unstyled frames first.
const throttle = { offline: false, latency: 700, downloadThroughput: 1_000_000, uploadThroughput: 1_000_000 };
const evidenceDirectory = path.resolve("uifn/.conduct/evidence/browser-qa/no-flash");

/** The share of the frame's pixels that are bright, and those that are the expected canvas colour. */
export function measureFrame(buffer, canvas) {
  const { data, width, height } = PNG.sync.read(buffer);
  let bright = 0;
  let onCanvas = 0;
  for (let offset = 0; offset < data.length; offset += 4) {
    const rgb = [data[offset], data[offset + 1], data[offset + 2]];
    if ((rgb[0] * 299 + rgb[1] * 587 + rgb[2] * 114) / 1000 > 127) bright += 1;
    if (rgb.every((value, channel) => Math.abs(value - canvas[channel]) <= 2)) onCanvas += 1;
  }
  return { bright: bright / (width * height), onCanvas: onCanvas / (width * height) };
}

async function resolveColor(page, color) {
  return await page.evaluate((value) => {
    const context = document.createElement("canvas").getContext("2d");
    context.fillStyle = value;
    context.fillRect(0, 0, 1, 1);
    return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
  }, color);
}

/** Playwright's own screenshot waits for the fonts, which are not ready before the held module has loaded. */
async function captureFrame(client) {
  return Buffer.from((await client.send("Page.captureScreenshot", { format: "png" })).data, "base64");
}

async function sampleUntil(client, canvas, ready) {
  let complete = false;
  const completion = ready.finally(() => { complete = true; });
  completion.catch(() => undefined);
  let frames = 0;
  let brightest = 0;
  while (!complete) {
    brightest = Math.max(brightest, measureFrame(await captureFrame(client), canvas).bright);
    frames += 1;
  }
  await completion;
  return { frames, brightest };
}

function saveFrame(name, moment, buffer) {
  mkdirSync(evidenceDirectory, { recursive: true });
  const file = path.join(evidenceDirectory, `${name}-${moment}.png`);
  writeFileSync(file, buffer);
  return path.relative(process.cwd(), file);
}

/**
 * Reloads a workbench page with a dark appearance saved, on a slow connection and without a cache. The app's main
 * module is held back while the first frame is taken, so that frame shows what the page paints before any app code.
 * The saved frames start with `name`.
 */
export async function assertNoFlash(page, url, { name, stored, canvasColor }) {
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), stored);
  await page.goto(url, { waitUntil: "load", timeout: 60_000 });
  await page.locator(loadedSelector).first().waitFor({ timeout: 60_000 });
  const canvas = await resolveColor(page, canvasColor);

  const client = await page.context().newCDPSession(page);
  await client.send("Network.enable");
  await client.send("Network.setCacheDisabled", { cacheDisabled: true });
  await client.send("Network.emulateNetworkConditions", throttle);

  let releaseModule;
  const released = new Promise((resolve) => { releaseModule = resolve; });
  let moduleRequested;
  const requested = new Promise((resolve) => { moduleRequested = resolve; });
  // `vite dev` serves the entry as its source file and `vite preview` as the built one.
  await page.route(/\/src\/main\.ts(\?|$)|\/assets\/index-[^/]*\.js$/, async (route) => {
    moduleRequested();
    await released;
    await route.continue();
  });

  try {
    await page.reload({ waitUntil: "commit", timeout: 60_000 });
    const moduleHeld = Promise.race([
      requested,
      page.waitForTimeout(60_000).then(() => { throw new Error("The page never asked for its main module."); }),
    ]);
    // Watch from navigation commit, including while stylesheets load, so they cannot hide a light flash.
    const early = await sampleUntil(client, canvas, moduleHeld.then(() =>
      page.waitForFunction(() => document.readyState !== "loading"
        && [...document.querySelectorAll('link[rel="stylesheet"]')].every((link) => link.sheet), undefined, { timeout: 60_000 })
    ));
    const heldTheme = await page.evaluate(() => document.documentElement.getAttribute("data-uifn-theme"));
    const appStarted = await page.locator(loadedSelector).count() > 0;
    const heldFrame = await captureFrame(client);
    const held = { theme: heldTheme, appStarted, ...measureFrame(heldFrame, canvas), screenshot: saveFrame(name, "held", heldFrame) };

    releaseModule();
    const loading = await sampleUntil(client, canvas, page.locator(loadedSelector).first().waitFor({ timeout: 240_000 }));
    const finalFrame = await captureFrame(client);
    const final = {
      theme: await page.evaluate(() => document.documentElement.getAttribute("data-uifn-theme")),
      bright: measureFrame(finalFrame, canvas).bright,
      screenshot: saveFrame(name, "loaded", finalFrame),
    };
    return {
      ok: held.theme === "uifn-dark" && !held.appStarted && held.onCanvas === 1
        && early.frames > 0 && early.brightest < 0.5 && loading.brightest < 0.5
        && final.theme === "dark" && final.bright < 0.5,
      canvas,
      early,
      held,
      loading,
      loaded: final,
    };
  } finally {
    releaseModule();
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
}
