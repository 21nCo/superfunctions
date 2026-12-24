import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PNG } from "pngjs";

const defaultBaselinePath = path.resolve("uifn/examples/browser-qa/baselines/visual-hashes.json");
const configuredBaselinePath = path.resolve(process.env.UIFN_VISUAL_BASELINE_PATH ?? defaultBaselinePath);
const configuredDirectory = path.dirname(configuredBaselinePath);
const baselineDirectory = existsSync(configuredDirectory) ? realpathSync(configuredDirectory) : configuredDirectory;
const baselinePath = path.join(baselineDirectory, path.basename(configuredBaselinePath));
const defaultDirectory = path.dirname(defaultBaselinePath);
const defaultBaseline = existsSync(defaultDirectory)
  ? path.join(realpathSync(defaultDirectory), path.basename(defaultBaselinePath))
  : defaultBaselinePath;
const shapeReferenceDirectory = path.join(
  baselineDirectory,
  baselinePath === defaultBaseline ? "svelte-shapes" : `${path.basename(baselinePath)}.svelte-shapes`
);
const robustHashQuantizationStep = 8;
const robustHashOffsets = [0, 2, 4, 6];
let baselineManifest;

function readBaselineManifest() {
  if (!existsSync(baselinePath)) {
    return { schemaVersion: 2, hashes: {}, robustHashes: {} };
  }
  const manifest = JSON.parse(readFileSync(baselinePath, "utf8"));
  manifest.hashes ??= {};
  manifest.robustHashes ??= {};
  return manifest;
}

function replaceBaselineFile(filePath, contents) {
  const directory = path.dirname(filePath);
  mkdirSync(directory, { recursive: true });
  const temporary = mkdtempSync(path.join(directory, ".visual-baseline-"));
  try {
    const staged = path.join(temporary, path.basename(filePath));
    writeFileSync(staged, contents);
    renameSync(staged, filePath);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function reportedBaselinePath() {
  return path.relative(process.cwd(), baselinePath);
}

// The full-viewport shape run owns the plain tabs keys and `<theme>-<shape>.png` references,
// so a fixture-grid capture of tabs is keyed and stored separately.
function isFixtureCaptureOfShapeReference(key) {
  return key.slug === "tabs" && Boolean(key.captureSelector);
}

function visualBaselineKey(key = {}) {
  return [
    key.framework,
    key.family,
    key.slug,
    key.route,
    key.state,
    key.theme,
    key.viewport ? `${key.viewport.width}x${key.viewport.height}` : undefined,
    key.shape,
    isFixtureCaptureOfShapeReference(key) ? "fixture-grid" : undefined,
    // A capture of the same route in another state, such as a selection popup held open.
    key.variant,
  ].filter(Boolean).join("|");
}

function createRobustHashes(image) {
  return robustHashOffsets.map((offset) => {
    const normalized = Buffer.allocUnsafe(image.width * image.height * 3);
    for (let source = 0, target = 0; source < image.data.length; source += 4) {
      normalized[target++] = Math.floor((image.data[source] + offset) / robustHashQuantizationStep);
      normalized[target++] = Math.floor((image.data[source + 1] + offset) / robustHashQuantizationStep);
      normalized[target++] = Math.floor((image.data[source + 2] + offset) / robustHashQuantizationStep);
    }
    return createHash("sha256").update(normalized).digest("hex");
  });
}

export function shapeReferencePath(key) {
  if (!/^(light|dark)$/.test(key.theme) || !/^(square|soft|round)$/.test(key.shape)) return;
  // The app shell page is captured whole in the square and soft shapes, also with its command palette open.
  if (key.framework === "svelte" && key.family === "shell") {
    const size = `${key.viewport?.width}x${key.viewport?.height}`;
    if (!/^[a-z][a-z-]*$/.test(key.slug) || key.shape === "round" || key.captureSelector) return;
    if (key.variant !== undefined && key.variant !== "palette-open") return;
    if (size !== "1280x900" && size !== "390x844") return;
    const name = key.variant ? `${key.slug}-${key.variant}` : key.slug;
    return path.join(shapeReferenceDirectory, `${name}-${key.theme}-${size}-${key.shape}.png`);
  }
  if (key.framework !== "svelte" || key.family !== "component" || key.state !== "themes") return;
  if (key.slug !== "tabs" || isFixtureCaptureOfShapeReference(key)) {
    if (!/^[a-z][a-z-]*$/.test(key.slug) || key.shape !== "soft") return;
    const size = `${key.viewport?.width}x${key.viewport?.height}`;
    if (size !== "1280x900" && size !== "390x844") return;
    if (key.variant !== undefined && !/^[a-z][a-z-]*$/.test(key.variant)) return;
    const name = key.variant ? `${key.slug}-${key.variant}` : key.slug;
    return path.join(shapeReferenceDirectory, `${name}-${key.theme}-${size}-soft.png`);
  }
  return path.join(shapeReferenceDirectory, `${key.theme}-${key.shape}.png`);
}

function readShapeReference(key, actual, expectedHash) {
  const imagePath = shapeReferencePath(key);
  if (!imagePath) return;
  if (!existsSync(imagePath)) return;
  const buffer = readFileSync(imagePath);
  if (createHash("sha256").update(buffer).digest("hex") !== expectedHash) return;
  const expected = PNG.sync.read(buffer);
  if (!key.captureSelector && (expected.width !== key.viewport?.width || expected.height !== key.viewport?.height)) return;
  if (actual.width !== expected.width || actual.height !== expected.height) return;
  return expected;
}

function maxChannelDelta(first, firstOffset, second, secondOffset) {
  let delta = 0;
  for (let channel = 0; channel < 4; channel += 1) {
    delta = Math.max(delta, Math.abs(first[firstOffset + channel] - second[secondOffset + channel]));
  }
  return delta;
}

function hasReferenceEdge(image, offset) {
  const stride = image.width * 4;
  const column = offset % stride;
  const adjacent = [
    column > 0 ? offset - 4 : offset,
    column < stride - 4 ? offset + 4 : offset,
    offset >= stride ? offset - stride : offset,
    offset + stride < image.data.length ? offset + stride : offset,
  ];
  return adjacent.some((neighbor) => maxChannelDelta(image.data, offset, image.data, neighbor) > 20);
}

// Overlay captures show the whole workbench, but only the open overlay is under
// test. The static catalog chrome around it (topbar, sidebar, page header) can
// re-rasterize its text with different anti-aliasing when unrelated stylesheet
// bytes change: up to about 220 pixels with channel deltas up to 181 in the
// topbar search hint, which a small per-channel limit cannot absorb. Those
// pixels are left out of the shape comparison, except inside the overlay
// surface and its shadow margin. Glyph noise sits on text edges, so only
// changes next to an edge in the reference are left out, up to a bounded
// total that keeps a broken chrome (wrong theme, missing styles) failing.
// A change on a flat chrome pixel (a scrim gap, a moved border) still counts:
// small deltas take the ordinary budget, larger ones a small allowance for
// glyph halos.
const chromeMaskSelectors = [
  "[data-uifn-workbench] [data-catalog-topbar]",
  "[data-uifn-workbench] [data-catalog-sidebar]",
  "[data-uifn-workbench] .catalog-page-header",
];
const chromeMaskSurfaceMargin = 48;
const maxMaskedChromePixels = 1024;
const maxFlatChromePixels = 32;

// An element capture (captureSelector) starts at that element's box, so the
// regions are moved into its coordinates. On phones the sticky topbar overlaps
// the top of a fixture capture and its backdrop re-rasterizes the same way.
export async function readChromeMask(page, surfaceSelector, captureSelector) {
  return await page.evaluate(({ selectors, surface, margin, capture }) => {
    const origin = capture ? document.querySelector(capture)?.getBoundingClientRect() : undefined;
    const dx = origin ? origin.left : 0;
    const dy = origin ? origin.top : 0;
    const toRect = (box, grow = 0) => ({
      x: Math.floor(box.left - dx - grow),
      y: Math.floor(box.top - dy - grow),
      right: Math.ceil(box.right - dx + grow),
      bottom: Math.ceil(box.bottom - dy + grow),
    });
    const regions = selectors
      .flatMap((selector) => Array.from(document.querySelectorAll(selector)))
      .map((node) => node.getBoundingClientRect())
      .filter((box) => box.width > 0 && box.height > 0)
      .map((box) => toRect(box));
    const exclusions = (surface ? Array.from(document.querySelectorAll(surface)) : [])
      .map((node) => node.getBoundingClientRect())
      .filter((box) => box.width > 0 && box.height > 0)
      .map((box) => toRect(box, margin));
    return { regions, exclusions };
  }, { selectors: chromeMaskSelectors, surface: surfaceSelector, margin: chromeMaskSurfaceMargin, capture: captureSelector });
}

function fillMask(mask, width, height, rects, value) {
  for (const rect of rects ?? []) {
    const left = Math.max(0, rect.x);
    const right = Math.min(width, rect.right);
    for (let y = Math.max(0, rect.y); y < Math.min(height, rect.bottom); y += 1) {
      if (right > left) mask.fill(value, y * width + left, y * width + right);
    }
  }
}

export function createPixelMask(width, height, chromeMask) {
  if (!chromeMask?.regions?.length) return;
  const mask = new Uint8Array(width * height);
  fillMask(mask, width, height, chromeMask.regions, 1);
  // The overlay surface may sit on top of the chrome; it always counts.
  fillMask(mask, width, height, chromeMask.exclusions, 0);
  return mask;
}

function isNearReferenceEdge(image, offset) {
  const stride = image.width * 4;
  const column = offset % stride;
  for (const dy of [-stride, 0, stride]) {
    for (const dx of [-4, 0, 4]) {
      if ((dx < 0 && column === 0) || (dx > 0 && column === stride - 4)) continue;
      const neighbor = offset + dy + dx;
      if (neighbor >= 0 && neighbor < image.data.length && hasReferenceEdge(image, neighbor)) return true;
    }
  }
  return false;
}

// Fixture captures re-rasterize anti-aliased curves (pill badges, status
// dots) by one channel step between runs: up to about 95 such pixels in the
// data display table. One-step differences on a reference edge are left out
// up to this bound; flat pixels and larger changes keep the ordinary budgets.
const maxFixtureEdgeRoundingPixels = 256;

// In the archived switch, radio-group and card failures, Chromium changed
// coverage at rounded edges by up to 19 channel values. Limit the separate
// allowance to sparse blends of two unchanged neighboring colors.
const maxFixtureEdgeCoveragePixels = 24;

function isColorBlend(data, offset, first, second, axis) {
  const amount = (data[offset + axis] - data[first + axis]) / (data[second + axis] - data[first + axis]);
  if (amount < 0 || amount > 1) return false;
  for (let channel = 0; channel < 3; channel += 1) {
    const blended = data[first + channel] + amount * (data[second + channel] - data[first + channel]);
    if (Math.abs(data[offset + channel] - blended) > 2) return false;
  }
  return true;
}

function hasStableEdgeColors(actual, expected, offset, delta) {
  if (actual.data[offset + 3] !== 255 || expected.data[offset + 3] !== 255) return false;
  const stride = expected.width * 4;
  const column = offset % stride;
  const stable = [];
  for (const dy of [-stride, 0, stride]) {
    for (const dx of [-4, 0, 4]) {
      if ((dx === 0 && dy === 0) || column + dx < 0 || column + dx >= stride) continue;
      const neighbor = offset + dy + dx;
      if (neighbor < 0 || neighbor >= expected.data.length || expected.data[neighbor + 3] !== 255) continue;
      if (maxChannelDelta(actual.data, neighbor, expected.data, neighbor) === 0) stable.push(neighbor);
    }
  }
  for (const [index, first] of stable.entries()) {
    for (const second of stable.slice(index + 1)) {
      const span = [0, 1, 2].map((channel) => Math.abs(expected.data[first + channel] - expected.data[second + channel]));
      const contrast = Math.max(...span);
      if (contrast <= Math.max(20, delta * 3)) continue;
      const axis = span.indexOf(contrast);
      const referenceChannel = expected.data[offset + axis];
      if (referenceChannel === expected.data[first + axis] || referenceChannel === expected.data[second + axis]) continue;
      if (isColorBlend(expected.data, offset, first, second, axis) && isColorBlend(actual.data, offset, first, second, axis)) return true;
    }
  }
  return false;
}

export function matchesShapePixels(actual, expected, isFixtureCapture, mask) {
  // The full-viewport Chromium captures showed up to 70 changed pixels, all
  // within four channel values. Allow eight extra one-step differences there.
  let changedPixels = 0;
  let roundingPixels = 0;
  let edgeRoundingPixels = 0;
  let edgeCoveragePixels = 0;
  let edgePixels = 0;
  let maskedPixels = 0;
  let flatMaskedPixels = 0;
  for (let offset = 0; offset < expected.data.length; offset += 4) {
    const maxDelta = maxChannelDelta(actual.data, offset, expected.data, offset);
    if (maxDelta && mask?.[offset / 4]) {
      if (isNearReferenceEdge(expected, offset)) {
        if (++maskedPixels > maxMaskedChromePixels) return false;
        continue;
      }
      // Flat chrome: small deltas take the ordinary budget below.
      if (maxDelta > 4) {
        if (++flatMaskedPixels > maxFlatChromePixels) return false;
        continue;
      }
    }
    // Cropped fixtures can rasterize a handful of edge pixels differently.
    if (maxDelta > 4) {
      if (!isFixtureCapture || maxDelta > 20) return false;
      if (hasStableEdgeColors(actual, expected, offset, maxDelta)) {
        if (++edgeCoveragePixels > maxFixtureEdgeCoveragePixels) return false;
        continue;
      }
      edgePixels += 1;
      if (edgePixels > 5 || !hasReferenceEdge(expected, offset)) return false;
    }
    if (isFixtureCapture && maxDelta === 1 && edgeRoundingPixels < maxFixtureEdgeRoundingPixels && hasReferenceEdge(expected, offset)) {
      edgeRoundingPixels += 1;
      continue;
    }
    if (!isFixtureCapture && maxDelta === 1 && roundingPixels < 8) roundingPixels += 1;
    else if (maxDelta) changedPixels += 1;
    if (changedPixels > 64) return false;
  }
  return true;
}

function recordBaseline(key, baselineKey, hash, robustHashes, buffer) {
  mkdirSync(baselineDirectory, { recursive: true });
  const lockPath = `${baselinePath}.lock`;
  try {
    mkdirSync(lockPath);
  } catch (error) {
    if (error.code === "EEXIST") {
      throw new Error(`Visual baseline recording is locked at ${path.relative(process.cwd(), lockPath)}`, { cause: error });
    }
    throw error;
  }

  try {
    if (baselinePath !== defaultBaseline) {
      const target = statSync(baselinePath, { throwIfNoEntry: false });
      const canonical = statSync(defaultBaseline, { throwIfNoEntry: false });
      if (target && canonical && target.dev === canonical.dev && target.ino === canonical.ino) {
        throw new Error("Custom visual baseline manifests must not alias the canonical manifest");
      }
    }
    const manifest = readBaselineManifest();
    const next = {
      ...manifest,
      schemaVersion: 2,
      hashes: { ...manifest.hashes, [baselineKey]: hash },
      robustHashes: { ...manifest.robustHashes, [baselineKey]: robustHashes },
    };
    const referencePath = shapeReferencePath(key);
    if (key.shape && !referencePath) throw new Error(`Unsupported shape baseline ${baselineKey}`);
    if (referencePath && lstatSync(shapeReferenceDirectory, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error("Shape reference recording requires a directory without a symbolic link");
    }
    const previous = referencePath && existsSync(referencePath) ? readFileSync(referencePath) : undefined;
    if (referencePath) replaceBaselineFile(referencePath, buffer);
    try {
      replaceBaselineFile(baselinePath, `${JSON.stringify(next, null, 2)}\n`);
    } catch (error) {
      if (previous) replaceBaselineFile(referencePath, previous);
      else if (referencePath) rmSync(referencePath);
      throw error;
    }
    baselineManifest = next;
    return manifest;
  } finally {
    rmdirSync(lockPath);
  }
}

function resolveBaseline(key, hash, robustHashes, screenshot, buffer, requireBaseline) {
  const baselineKey = visualBaselineKey(key);
  const updateAllowed = key.allowBaselineUpdate !== false && process.env.UIFN_UPDATE_VISUAL_BASELINES === "1";
  const manifest = updateAllowed
    ? recordBaseline(key, baselineKey, hash, robustHashes, buffer)
    : (baselineManifest ??= readBaselineManifest());
  const expectedHash = manifest.hashes[baselineKey];
  const expectedRobustHashes = manifest.robustHashes[baselineKey];
  const robustMatch = !key.shape && Array.isArray(expectedRobustHashes) &&
    expectedRobustHashes.some((expected, index) => expected === robustHashes[index]);

  if (updateAllowed) {
    return {
      ok: true,
      mode: "threshold-hash-manifest",
      key: baselineKey,
      path: reportedBaselinePath(),
      updateAllowed,
      updateEnv: "UIFN_UPDATE_VISUAL_BASELINES",
      status: expectedHash && expectedHash !== hash ? "updated" : "recorded",
      expectedHash: expectedHash ?? null,
      actualHash: hash,
      robustMatch,
      quantizationStep: robustHashQuantizationStep,
    };
  }

  if (!expectedHash || !Array.isArray(expectedRobustHashes)) {
    return {
      ok: !requireBaseline,
      mode: "threshold-hash-manifest",
      key: baselineKey,
      path: reportedBaselinePath(),
      updateAllowed,
      updateEnv: "UIFN_UPDATE_VISUAL_BASELINES",
      status: "missing",
      expectedHash: expectedHash ?? null,
      actualHash: hash,
      robustMatch: false,
      quantizationStep: robustHashQuantizationStep,
    };
  }

  const reference = key.shape ? readShapeReference(key, screenshot, expectedHash) : undefined;
  const validReference = !key.shape || Boolean(reference);
  const exactMatch = validReference && expectedHash === hash;
  const mask = reference ? createPixelMask(reference.width, reference.height, key.chromeMask) : undefined;
  const pixelMatch = Boolean(reference) && !exactMatch && matchesShapePixels(screenshot, reference, Boolean(key.captureSelector), mask);
  return {
    ok: !requireBaseline || exactMatch || robustMatch || pixelMatch,
    mode: "threshold-hash-manifest",
    key: baselineKey,
    path: reportedBaselinePath(),
    updateAllowed,
    updateEnv: "UIFN_UPDATE_VISUAL_BASELINES",
    status: !validReference ? "invalid-reference" : exactMatch ? "matched" : robustMatch ? "matched-within-threshold" :
      pixelMatch ? "matched-with-pixel-tolerance" : "mismatched",
    expectedHash,
    actualHash: hash,
    robustMatch,
    quantizationStep: robustHashQuantizationStep,
  };
}

// A fixed box, or an absolute one whose containing block sits outside the clip, escapes the clip (a popup
// rendered inside a table cell, say), so it is judged on its whole box. A `display: contents` element generates
// no box, so its position never applies. The page script receives this function's source, so it must stay self-contained.
export function escapesClip(node, clip, readStyle) {
  const positioned = (element) => {
    const { display, position } = readStyle(element);
    return display === "contents" ? "static" : position;
  };
  // A static box still anchors absolute descendants when it is transformed, filtered or layout-contained (or
  // `will-change` says it may be). On an inline or ruby box only the filters do, and containment has no effect on table
  // rows and row groups. Paint containment also cuts its content, which this check doesn't measure, so a box that has
  // it never anchors through containment.
  const anchorsAbsolute = (element) => {
    if (positioned(element) !== "static") return true;
    const style = readStyle(element);
    if (style.display === "contents") return false;
    const applies = (...names) => names.some((name) => (style[name] ?? "none") !== "none");
    const mayChange = (names) => (style.willChange ?? "").split(/,\s*/).some((name) => names.test(name));
    if (applies("filter", "backdropFilter") || mayChange(/^(filter|backdrop-filter|position)$/)) return true;
    if (/^(inline|ruby|ruby-text)$/.test(style.display)) return false;
    if (
      applies("transform", "translate", "rotate", "scale", "perspective", "offsetPath") ||
      style.transformStyle === "preserve-3d" ||
      mayChange(/^(transform|translate|rotate|scale|perspective|offset-path|transform-style)$/)
    ) return true;
    if (/^table-(row|row-group|header-group|footer-group)$/.test(style.display)) return false;
    if (/paint|content|strict/.test(style.contain ?? "") || /auto|hidden/.test(style.contentVisibility ?? "")) return false;
    return /layout/.test(style.contain ?? "") || mayChange(/^contain$/);
  };
  const escapes = (anchors) => {
    for (let current = node; current && current !== clip;) {
      const position = positioned(current);
      if (position === "fixed") return true;
      if (position !== "absolute") {
        current = current.parentElement;
        continue;
      }
      let block = current.parentElement;
      while (block && block !== clip && !anchors(block)) block = block.parentElement;
      if (block === clip) return !anchors(clip);
      current = block;
    }
    return false;
  };
  // Paint containment, a clip path or a mask can cut the box for good without any overflow to measure. With one of
  // them between the box and the clip, only positioned boxes anchor, so a static anchor never hides that cut.
  const cutsUnmeasured = (element) => {
    const style = readStyle(element);
    if (style.display === "contents") return false;
    if ((style.clipPath ?? "none") !== "none" || (style.maskImage ?? "none") !== "none") return true;
    if (/^(inline|ruby|ruby-text|table-(row|row-group|header-group|footer-group))$/.test(style.display)) return false;
    return /paint|content|strict/.test(style.contain ?? "") || /auto|hidden/.test(style.contentVisibility ?? "");
  };
  for (let between = node.parentElement; between && between !== clip; between = between.parentElement) {
    if (cutsUnmeasured(between)) return escapes((element) => positioned(element) !== "static");
  }
  return escapes(anchorsAbsolute);
}

export async function inspectVisualDom(page, foregroundSelector) {
  return await page.evaluate(({ foreground, escapesClipSource }) => {
    const escapesScroller = new Function(`return (${escapesClipSource});`)();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const pageCanScrollVertically =
      document.documentElement.scrollHeight > viewport.height + 8 ||
      document.body.scrollHeight > viewport.height + 8;
    const readThemeVars = (element) => {
      const style = window.getComputedStyle(element);
      const names = [
        "--uifn-color-surface-canvas",
        "--uifn-color-surface-raised",
        "--uifn-color-text-primary",
        "--uifn-color-accent-solid",
        "--uifn-radius-md",
        "--uifn-density-comfortable",
        "--uifn-motion-duration-normal",
      ];
      return Object.fromEntries(names.map((name) => [name, style.getPropertyValue(name).trim()]).filter(([, value]) => value));
    };

    const themeHosts = Array.from(new Set([
      document.documentElement,
      document.body,
      ...Array.from(document.querySelectorAll("[data-uifn-theme], [data-theme], [data-uifn-workbench]")),
    ].filter(Boolean)));
    const themeHostSamples = themeHosts.map((node) => ({
      selector:
        node === document.documentElement ? "html" :
        node === document.body ? "body" :
        node.getAttribute("data-uifn-theme") ? `[data-uifn-theme="${node.getAttribute("data-uifn-theme")}"]` :
        node.getAttribute("data-theme") ? `[data-theme="${node.getAttribute("data-theme")}"]` :
        node.getAttribute("data-uifn-workbench") ? `[data-uifn-workbench="${node.getAttribute("data-uifn-workbench")}"]` :
        node.tagName.toLowerCase(),
      vars: readThemeVars(node),
    }));

    const elements = Array.from(document.querySelectorAll("[data-uifn-component], [data-uifn-part], [data-uifn-pattern], [data-uifn-sf], [data-uifn-scenario]"))
      .filter((node) => {
        const element = node;
        const style = window.getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0;
      })
      .map((node, index) => {
        const element = node;
        const rect = element.getBoundingClientRect();
        const textChildren = foreground && !element.closest(foreground) ? [] : Array.from(element.childNodes);
        const ownTextNodes = textChildren.filter((child) => child.nodeType === Node.TEXT_NODE && (child.textContent ?? "").trim().length > 0);
        const ownText = ownTextNodes.map((child) => child.textContent ?? "").join("").trim();
        const ownTextBoxes = ownTextNodes.flatMap((child) => {
          const range = document.createRange();
          range.selectNodeContents(child);
          const boxes = Array.from(range.getClientRects())
            .filter((box) => box.width > 0 && box.height > 0)
            .map((box) => ({
              x: Math.round(box.x),
              y: Math.round(box.y),
              width: Math.round(box.width),
              height: Math.round(box.height),
              right: Math.round(box.right),
              bottom: Math.round(box.bottom),
            }));
          range.detach();
          return boxes;
        });
        // A component part that scrolls its own content (a table root, a scroll-area viewport) clips that
        // content by design, so clipping is judged on the part of the box its scroller shows.
        let scroller = element.parentElement?.closest("[data-uifn-part]") ?? null;
        while (scroller) {
          const scrollStyle = window.getComputedStyle(scroller);
          if (/^(auto|scroll)$/.test(scrollStyle.overflowX) || /^(auto|scroll)$/.test(scrollStyle.overflowY)) break;
          scroller = scroller.parentElement?.closest("[data-uifn-part]") ?? null;
        }
        if (scroller && escapesScroller(element, scroller, (node) => window.getComputedStyle(node))) scroller = null;
        const scrollerRect = scroller?.getBoundingClientRect();
        // Only an axis the user can scroll reveals the rest of the box; a hidden axis still clips for good. Scrolling
        // can't reveal what an outer hidden or clipped ancestor cuts off either (at its padding box), so an axis counts
        // only while the scroller is shown whole along it there. Outer scrollers can still bring it into view.
        const scrollerStyle = scroller ? window.getComputedStyle(scroller) : undefined;
        // The axis must also have a real scroll range, and nothing between the box and the scroller may clip it first.
        let scrollsX = /^(auto|scroll)$/.test(scrollerStyle?.overflowX ?? "") && scroller.scrollWidth > scroller.clientWidth + 1;
        let scrollsY = /^(auto|scroll)$/.test(scrollerStyle?.overflowY ?? "") && scroller.scrollHeight > scroller.clientHeight + 1;
        // A clipping box's clip bounds: its padding box, with client* layout pixels scaled into the same viewport
        // space as getBoundingClientRect.
        const clipBounds = (node) => {
          const box = node.getBoundingClientRect();
          const scaleX = node.offsetWidth ? box.width / node.offsetWidth : 1;
          const scaleY = node.offsetHeight ? box.height / node.offsetHeight : 1;
          const left = box.left + node.clientLeft * scaleX;
          const top = box.top + node.clientTop * scaleY;
          return { left, top, right: left + node.clientWidth * scaleX, bottom: top + node.clientHeight * scaleY };
        };
        const cutsX = (inner, outer) => inner.left < outer.left - 0.5 || inner.right > outer.right + 0.5;
        const cutsY = (inner, outer) => inner.top < outer.top - 0.5 || inner.bottom > outer.bottom + 0.5;
        // A wrapper between the box and the scroller that actually cuts the box clips it for good.
        for (let inner = element.parentElement; scroller && inner && inner !== scroller; inner = inner.parentElement) {
          const innerStyle = window.getComputedStyle(inner);
          if (innerStyle.overflowX === "visible" && innerStyle.overflowY === "visible") continue;
          const bounds = clipBounds(inner);
          if (innerStyle.overflowX !== "visible" && cutsX(rect, bounds)) scrollsX = false;
          if (innerStyle.overflowY !== "visible" && cutsY(rect, bounds)) scrollsY = false;
        }
        // Scrolling only reveals the scroll range, which starts at the scroll origin (the inline end in RTL).
        if (scroller && (scrollsX || scrollsY)) {
          const range = clipBounds(scroller);
          const sx = (range.right - range.left) / (scroller.clientWidth || 1), sy = (range.bottom - range.top) / (scroller.clientHeight || 1);
          const startX = range.left - (scroller.scrollLeft - (scrollerStyle.direction === "rtl" ? scroller.clientWidth - scroller.scrollWidth : 0)) * sx;
          const startY = range.top - scroller.scrollTop * sy;
          if (cutsX(rect, { left: startX, right: startX + scroller.scrollWidth * sx })) scrollsX = false;
          if (cutsY(rect, { top: startY, bottom: startY + scroller.scrollHeight * sy })) scrollsY = false;
        }
        if (scroller && (scrollsX || scrollsY)) {
          for (let outer = scroller.parentElement; outer && outer !== document.documentElement; outer = outer.parentElement) {
            const outerStyle = window.getComputedStyle(outer);
            if (!/^(hidden|clip)$/.test(outerStyle.overflowX) && !/^(hidden|clip)$/.test(outerStyle.overflowY)) continue;
            const bounds = clipBounds(outer);
            if (/^(hidden|clip)$/.test(outerStyle.overflowX) && cutsX(scrollerRect, bounds)) scrollsX = false;
            if (/^(hidden|clip)$/.test(outerStyle.overflowY) && cutsY(scrollerRect, bounds)) scrollsY = false;
          }
        }
        const shownRect = scrollerRect ? {
          x: scrollsX ? Math.max(rect.x, scrollerRect.x) : rect.x,
          y: scrollsY ? Math.max(rect.y, scrollerRect.y) : rect.y,
          right: scrollsX ? Math.min(rect.right, scrollerRect.right) : rect.right,
          bottom: scrollsY ? Math.min(rect.bottom, scrollerRect.bottom) : rect.bottom,
        } : rect;
        return {
          index,
          selector: element.getAttribute("data-uifn-component") || element.getAttribute("data-uifn-part") || element.getAttribute("data-uifn-pattern") || element.getAttribute("data-uifn-sf") || element.getAttribute("data-uifn-scenario") || element.tagName.toLowerCase(),
          ownTextLength: ownText.length,
          ownTextBoxes,
          textLength: (element.textContent ?? "").trim().length,
          box: {
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            right: Math.round(rect.right),
            bottom: Math.round(rect.bottom),
          },
          shownBox: {
            x: Math.round(shownRect.x),
            y: Math.round(shownRect.y),
            right: Math.round(shownRect.right),
            bottom: Math.round(shownRect.bottom),
          },
          themeVars: readThemeVars(element),
        };
      });

    const intersectsViewport = (entry) =>
      entry.box.right > -8 &&
      entry.box.bottom > -8 &&
      entry.box.x < viewport.width + 8 &&
      entry.box.y < viewport.height + 8;
    const visibleViewportElements = elements.filter(intersectsViewport);
    const offscreenCount = elements.length - visibleViewportElements.length;
    const clipped = visibleViewportElements.filter((entry) =>
      entry.shownBox.x < -8 ||
      (!pageCanScrollVertically && entry.shownBox.y < -8) ||
      entry.shownBox.right > viewport.width + 8 ||
      (!pageCanScrollVertically && entry.shownBox.bottom > viewport.height + 8) ||
      entry.box.width <= 0 ||
      entry.box.height <= 0
    );

    const textLeaves = visibleViewportElements.flatMap((entry) =>
      entry.ownTextBoxes.map((box, boxIndex) => ({
        selector: `${entry.selector}#text-${boxIndex}`,
        box,
      }))
    );
    const overlaps = [];
    for (let leftIndex = 0; leftIndex < textLeaves.length; leftIndex += 1) {
      for (let rightIndex = leftIndex + 1; rightIndex < textLeaves.length; rightIndex += 1) {
        const left = textLeaves[leftIndex];
        const right = textLeaves[rightIndex];
        const xOverlap = Math.max(0, Math.min(left.box.right, right.box.right) - Math.max(left.box.x, right.box.x));
        const yOverlap = Math.max(0, Math.min(left.box.bottom, right.box.bottom) - Math.max(left.box.y, right.box.y));
        if (xOverlap > 4 && yOverlap > 4) {
          overlaps.push({
            left: left.selector,
            right: right.selector,
            overlap: { x: xOverlap, y: yOverlap },
          });
        }
      }
    }

    const tokenized = themeHostSamples.some((entry) => Object.keys(entry.vars).length > 0) ||
      elements.some((entry) => Object.keys(entry.themeVars).length > 0);
    return {
      viewport,
      inspectedElements: elements.length,
      clipping: {
        ok: clipped.length === 0,
        failures: clipped.slice(0, 10),
        offscreenCount,
      },
      textOverlap: {
        ok: overlaps.length === 0,
        failures: overlaps.slice(0, 10),
      },
      themeTokens: {
        ok: tokenized,
        hostCount: themeHostSamples.length,
        hostsWithVars: themeHostSamples.filter((entry) => Object.keys(entry.vars).length > 0).map((entry) => entry.selector),
        componentVarSamples: elements
          .filter((entry) => Object.keys(entry.themeVars).length > 0)
          .slice(0, 5)
          .map((entry) => ({ selector: entry.selector, vars: Object.keys(entry.themeVars) })),
      },
    };
  }, { foreground: foregroundSelector, escapesClipSource: escapesClip.toString() });
}

export async function assertVisual(page, key = {}) {
  const target = key.captureSelector ? page.locator(key.captureSelector) : page;
  const buffer = await target.screenshot({ animations: "disabled" });
  const dom = await inspectVisualDom(page, key.foregroundSelector);
  const hash = createHash("sha256").update(buffer).digest("hex");
  const screenshot = PNG.sync.read(buffer);
  const robustHashes = createRobustHashes(screenshot);
  const nonblank = buffer.length > 1200;
  const allowBaselineUpdate = key.allowBaselineUpdate === undefined ||
    (key.allowBaselineUpdate && nonblank && dom.clipping.ok && dom.textOverlap.ok && dom.themeTokens.ok);
  const baseline = resolveBaseline({ ...key, allowBaselineUpdate }, hash, robustHashes, screenshot, buffer, key.requireBaseline === true);
  const referencePath = key.shape && shapeReferencePath(key);
  if (referencePath && (!baseline.ok || !allowBaselineUpdate) && process.env.UIFN_CAPTURE_FAILURE_ARTIFACTS !== "0") {
    const directory = path.resolve("uifn/.conduct/evidence/browser-qa/svelte-shape-failures");
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, path.basename(referencePath)), buffer);
  }
  return {
    key: {
      framework: key.framework,
      family: key.family,
      slug: key.slug,
      route: key.route,
      state: key.state,
      theme: key.theme,
      viewport: key.viewport ? `${key.viewport.width}x${key.viewport.height}` : undefined,
      shape: key.shape,
      ...(key.variant ? { variant: key.variant } : {}),
    },
    screenshotBytes: buffer.length,
    screenshotHash: hash,
    dimensions: { width: screenshot.width, height: screenshot.height },
    nonblank,
    clipping: dom.clipping,
    textOverlap: dom.textOverlap,
    themeTokens: dom.themeTokens,
    inspectedElements: dom.inspectedElements,
    baseline,
  };
}
