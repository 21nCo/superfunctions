import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { test } from "node:test";
import { types } from "node:util";
import { runInNewContext } from "node:vm";

register("./fixtures/rev37-source-loader.mjs", import.meta.url);
const { renderPanelMarkdownReport } = await import("../src/panel/render.ts");
const { measurePanelReport, PANEL_REPORT_COPY_MAX_BYTES } = await import("../src/panel/size.ts");

const fixture = JSON.parse(readFileSync(new URL("./fixtures/rev37-size-report.json", import.meta.url), "utf8"));
const written = report => ({
  json: Buffer.byteLength(`${JSON.stringify(report, null, 2)}\n`),
  markdown: Buffer.byteLength(renderPanelMarkdownReport(report)),
});

function report(change = () => {}) {
  const value = structuredClone(fixture);
  change(value, value.findings[0]);
  return value;
}

function assertExact(value) {
  const { json, markdown } = written(value);
  assert.deepEqual(measurePanelReport(value), {
    json: { bytes: json, fits: true }, markdown: { bytes: markdown, fits: true }, maxBytes: PANEL_REPORT_COPY_MAX_BYTES, fits: true,
  });
  return { json, markdown };
}

test("measured sizes are the byte lengths of both written copies", () => {
  assertExact(report());
  const texts = ["", "\u0000\u0008\t\r\n\u001f\u007f", "\"\\/", "é漢\u2028", "😀", "\ud83d", "\ude00", "@`*_|<b>", "#### [x](y)"];
  for (const text of texts) {
    assertExact(report((_, finding) => { finding.title = text; finding.impact = text.repeat(3); finding.anchor = { commit: "b".repeat(40), path: `src/${text}`, startLine: 1 }; }));
  }
  // Values JSON.stringify drops or rewrites.
  assertExact(report((value, finding) => { value.verdict = undefined; finding.anchor = undefined; finding.confidence = -0; finding.ruleIds = [undefined, null, []]; value.extra = { [texts[1]]: {}, big: 1e21, list: [NaN] }; }));
});

test("a report JSON would convert or drop values from is refused, not measured", () => {
  const hook = { toJSON: () => "short" };
  const tagged = Object.assign(new String("fixture"), { [Symbol.toStringTag]: "Object" });
  const hidden = Object.defineProperty({}, "sourceExclusionReason", { value: "@".repeat(10) });
  class Reason { get sourceExclusionReason() { return "@".repeat(10); } }
  const values = [hook, Object.assign(Object.create(hook), { a: 1 }), new Date(0), new String("fixture"), new Number(3), new Map(), tagged, Object.setPrototypeOf(new Number(3), null), hidden, new Reason(), () => {}, Symbol("fixture"), 1n];
  for (const value of values) {
    assert.throws(() => measurePanelReport(report((_, finding) => { finding.impact = value; })), TypeError);
    assert.throws(() => measurePanelReport(report(whole => { whole.extra = [value]; })), TypeError);
  }
  assert.throws(() => measurePanelReport(report(value => { value.toJSON = () => ({}); })), TypeError);
  assert.throws(() => measurePanelReport(report(value => { Object.defineProperty(value.evidence[0], "sourceExclusionReason", { value: "@".repeat(200_000) }); }), 3000), TypeError);
  // Plain objects without a prototype or from another realm are still plain.
  assertExact(report(value => { value.change = Object.assign(Object.create(null), value.change); }));
  assertExact(report(value => { value.change = runInNewContext(`(${JSON.stringify(value.change)})`); }));
});

test("an array is counted by its own items, whatever its methods and holes", () => {
  assertExact(report(value => { value.extra = Object.assign(["a".repeat(100), "b"], { keys: () => [][Symbol.iterator]() }); }));
  assertExact(report((value, finding) => { value.coverageReasons = ["a", , "b"]; finding.evidenceIds = [, finding.evidenceIds[0]]; }));
});

test("text that JSON would not show as an own value is refused before Markdown is rendered", t => {
  const text = "@".repeat(10);
  let reads = 0;
  const get = () => { reads++; return text; };
  const enumerable = true;
  const nullParent = Object.assign(Object.create(null), { sourceExclusionReason: text });
  const posing = Object.assign(Object.create(null), { constructor: Object, sourceExclusionReason: text });
  const values = [
    Object.create(nullParent), Object.create(posing),
    Object.defineProperty({}, "sourceExclusionReason", { enumerable, get }),
    Object.defineProperty({}, "toJSON", { enumerable, get }),
    Object.defineProperty([], "toJSON", { enumerable, get }),
    Object.defineProperty([], 0, { enumerable, get }),
    Object.setPrototypeOf([,], Object.assign(Object.create(Array.prototype), { 0: text })),
  ];
  if (JSON.rawJSON) values.push(JSON.rawJSON('"fixture"'));
  else t.diagnostic("this Node version has no JSON.rawJSON");
  for (const value of values) {
    const holder = report(whole => { whole.extra = value; });
    // Rendering starts with the slots, so a slot list that cannot be mapped shows that it never started.
    holder.slots = Object.assign([...holder.slots], { map: undefined });
    assert.throws(() => measurePanelReport(holder), { name: "TypeError", message: /plain JSON data/ });
  }
  assert.equal(reads, 0);
});

test("an inherited toJSON getter is refused without running it", () => {
  let reads = 0;
  const parent = Object.create(Array.prototype, {
    toJSON: { get() { reads++; return undefined; } },
  });
  const value = report(whole => { whole.extra = Object.setPrototypeOf([], parent); });

  assert.throws(() => measurePanelReport(value), { name: "TypeError", message: /plain JSON data/ });
  assert.equal(reads, 0);
});

test("a Proxy with reads that differ from its descriptors is refused before its traps run", () => {
  const traps = [];
  const value = report((whole, finding) => {
    whole.findings[0] = new Proxy(finding, {
      get(target, key) {
        traps.push("get");
        return key === "impact" ? target.impact.repeat(1000) : Reflect.get(target, key);
      },
      getOwnPropertyDescriptor(target, key) {
        traps.push("getOwnPropertyDescriptor");
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
      getPrototypeOf(target) {
        traps.push("getPrototypeOf");
        return Reflect.getPrototypeOf(target);
      },
      ownKeys(target) {
        traps.push("ownKeys");
        return Reflect.ownKeys(target);
      },
    });
  });

  assert.throws(() => measurePanelReport(value), { name: "TypeError", message: /plain JSON data/ });
  assert.deepEqual(traps, []);
});

test("a Proxy behind an array's own toJSON value is refused before its traps run", () => {
  const traps = [];
  const parent = new Proxy(Array.prototype, {
    get(target, key) {
      traps.push("get");
      return key === "0" ? "@".repeat(1000) : Reflect.get(target, key);
    },
    getOwnPropertyDescriptor(target, key) {
      traps.push("getOwnPropertyDescriptor");
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
    getPrototypeOf(target) {
      traps.push("getPrototypeOf");
      return Reflect.getPrototypeOf(target);
    },
    has() {
      traps.push("has");
      return false;
    },
  });
  for (const prototype of [parent, Object.create(parent)]) {
    const list = Object.setPrototypeOf(Object.assign([,], { toJSON: 1 }), prototype);
    const value = report(whole => { whole.extra = list; });
    assert.throws(() => measurePanelReport(value), { name: "TypeError", message: /plain JSON data/ });
  }
  assert.deepEqual(traps, []);
});

test("a report that contains itself is refused, and a shared object counts each time", () => {
  const cyclic = report(value => { value.extra = { list: [{ parent: value }] }; });
  assert.throws(() => JSON.stringify(cyclic), TypeError);
  assert.throws(() => measurePanelReport(cyclic), { name: "TypeError", message: /plain JSON data/ });
  const loop = [];
  loop.push(loop);
  assert.throws(() => measurePanelReport(report(value => { value.extra = loop; })), TypeError);
  const shared = { list: ["fixture"] };
  assertExact(report(value => { value.extra = { first: shared, second: [shared, shared.list] }; }));
});

test("a member that closes a cycle is refused even when its own separator or name passes the limit", () => {
  const loop = [];
  const named = {};
  for (const [extra, close] of [[loop, () => loop.push(loop)], [named, () => { named["k".repeat(1000)] = named; }]]) {
    const value = report(whole => { whole.extra = extra; });
    const limit = assertExact(value).json;
    close();
    assert.throws(() => measurePanelReport(value, limit), { name: "TypeError", message: /plain JSON data/ });
  }
});

test("the keys of a member are not listed when its name passes the limit", t => {
  // Two more bytes let the indentation and the opening quote fit, so that the name itself passes the limit.
  const limit = assertExact(report(whole => { whole.extra = {}; })).json + 2;
  const child = { a: 1, b: 2 };
  const value = report(whole => { whole.extra = { ["k".repeat(1000)]: child }; });
  const listed = [];
  const mocks = ["keys", "getOwnPropertyNames"].map(name => {
    const original = Object[name];
    return t.mock.method(Object, name, target => {
      if (target === child) listed.push(name);
      return original(target);
    });
  });
  const cut = measurePanelReport(value, limit);
  const listedAtCut = [...listed];
  const whole = measurePanelReport(value);
  for (const mock of mocks) mock.mock.restore();
  assert.equal(cut.json.fits, false);
  assert.deepEqual(listedAtCut, []);
  assert.equal(whole.fits, true);
  assert.deepEqual(listed, ["keys", "getOwnPropertyNames"]);
});

test("long text is counted exactly wherever it is sliced", () => {
  for (const pad of [0, 1]) {
    assertExact(report((_, finding) => { finding.impact = "x".repeat(pad) + "😀".repeat(70_000) + "\ud83d"; }));
  }
});

test("fixed metadata counts when there are no findings", () => {
  const empty = report(value => { value.findings = []; value.evidence = []; });
  const { json, markdown } = assertExact(empty);
  assert.ok(json > 0 && markdown > 0);
  const longer = report(value => { value.findings = []; value.evidence = []; value.slots[0].lens = "general-lens"; });
  const next = assertExact(longer);
  assert.equal(next.json - json, "-lens".length);
  assert.ok(next.markdown > markdown);
  assert.equal(measurePanelReport(empty, Math.min(json, markdown) - 1).fits, false);
});

test("the larger copy decides whether an escape-heavy report fits", () => {
  // Markdown writes "@" as five bytes, JSON writes a control character as six; the other copy keeps each as one.
  const markdownHeavy = report((_, finding) => { finding.impact = "@".repeat(200_000); });
  const jsonHeavy = report((_, finding) => { finding.impact = "\u0001".repeat(200_000); });

  const wide = assertExact(markdownHeavy);
  assert.ok(wide.markdown > wide.json);
  const between = measurePanelReport(markdownHeavy, wide.markdown - 1);
  assert.deepEqual(between.json, { bytes: wide.json, fits: true });
  assert.equal(between.markdown.fits, false);
  assert.equal(between.fits, false);
  assert.equal(measurePanelReport(markdownHeavy, wide.markdown).fits, true);

  const tall = assertExact(jsonHeavy);
  assert.ok(tall.json > tall.markdown);
  const refused = measurePanelReport(jsonHeavy, tall.json - 1);
  assert.equal(refused.json.fits, false);
  assert.equal(refused.fits, false);
  assert.equal(measurePanelReport(jsonHeavy, tall.json).fits, true);
});

test("a symbol with very many backtick runs is measured", () => {
  assertExact(report((_, finding) => { finding.anchor = { commit: "b".repeat(40), path: "src/value.ts", symbol: "`x".repeat(200_000) }; }));
});

test("evidence that Markdown repeats for every finding is counted each time", () => {
  const repeated = report((value, finding) => {
    value.evidence[0].description = "e".repeat(10_000);
    value.findings = Array.from({ length: 50 }, (_, index) => ({ ...finding, fingerprint: `fixture-${index}` }));
  });
  const { json, markdown } = assertExact(repeated);
  assert.ok(markdown > json);
  assert.equal(measurePanelReport(repeated, json).fits, false);
});

test("measurement stops soon after the limit instead of walking the whole report", t => {
  const maxBytes = 100_000;
  let read = 0;
  const seen = new Set();
  const visit = target => {
    if (!seen.has(target)) {
      seen.add(target);
      read++;
    }
  };
  const counted = {
    ownKeys(target) {
      visit(target);
      return Reflect.ownKeys(target);
    },
    getOwnPropertyDescriptor(target, key) {
      if (key === "impact") visit(target);
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
    get(target, key) {
      if (key === "impact") read++;
      return Reflect.get(target, key);
    }
  };
  const fixtures = new WeakSet();
  const large = report((value, finding) => {
    value.findings = Array.from({ length: 1000 }, () => {
      const item = new Proxy({ ...finding, impact: "x".repeat(10_000) }, counted);
      fixtures.add(item);
      return item;
    });
  });
  const { isProxy } = types;
  const guard = t.mock.method(types, "isProxy", item => !fixtures.has(item) && isProxy(item));
  const size = measurePanelReport(large, maxBytes);
  guard.mock.restore();
  assert.equal(size.fits, false);
  assert.ok(size.json.bytes > maxBytes && size.json.bytes <= maxBytes + 10_000);
  assert.ok(read < 20, `read ${read} findings`);
  assert.ok(read > 0, "no finding was counted");

  // Nothing after the text that passed the limit is read.
  const lazy = report(value => {
    value.runId = "r".repeat(maxBytes);
    Object.defineProperty(value, "coverageReasons", { enumerable: true, get() { throw new Error("read past the limit"); } });
  });
  assert.equal(measurePanelReport(lazy, maxBytes).fits, false);

  // Its JSON copy would be longer than the longest string the engine can hold.
  const huge = report((_, finding) => { finding.impact = "\u0001".repeat(100_000_000); });
  assert.equal(measurePanelReport(huge).fits, false);
});

test("the limit can be reduced but not raised or disabled", () => {
  for (const maxBytes of [0, -1, 1.5, NaN, Infinity, PANEL_REPORT_COPY_MAX_BYTES + 1, "100"]) {
    assert.throws(() => measurePanelReport(fixture, maxBytes), RangeError);
  }
  assert.equal(measurePanelReport(fixture, 1).fits, false);
});
