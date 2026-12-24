import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { readSarifEnvelope, SARIF_ALTERNATIVES, SARIF_DEFINITIONS, SARIF_LIMITS } from "../src/panel/sarif/read.ts";

const bytes = readFileSync(new URL("./fixtures/rev37-sarif.json", import.meta.url));
const text = bytes.toString("utf8");
const fixture = JSON.parse(text);
const load = name => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const encode = value => Buffer.from(typeof value === "string" ? value : JSON.stringify(value));

function mutated(change) {
  const log = structuredClone(fixture);
  change(log, log.runs[0]);
  return encode(log);
}

function assertFails(input, reason, path = "") {
  // The whole outcome is compared, so a failure can carry neither an envelope nor text from the log.
  assert.deepEqual(readSarifEnvelope(input), { status: "failed", reason, path });
}

test("a supported log keeps every run, component, rule and result", () => {
  const outcome = readSarifEnvelope(bytes);
  assert.equal(outcome.status, "read");
  const { version, runs } = outcome.envelope;
  assert.equal(version, "2.1.0");
  assert.equal(runs.length, 2);
  const [lint, types] = runs;
  const [run] = fixture.runs;
  assert.equal(lint.driver.name, "fixture-lint");
  assert.equal(lint.driver.guid, run.tool.driver.guid);
  // Rule IDs may repeat within a component.
  assert.deepEqual(lint.driver.rules, run.tool.driver.rules);
  assert.deepEqual(lint.extensions.map(({ name, rules }) => [name, rules.length]), [["fixture-plugin", 1], ["fixture-config", 0]]);
  assert.deepEqual(lint.results, run.results);
  assert.deepEqual(lint.source, run);
  // An explicit empty list is the only way to report no results.
  assert.deepEqual(types.results, []);
});

test("a byte order mark and a plain Uint8Array are accepted", () => {
  const expected = readSarifEnvelope(bytes);
  assert.deepEqual(readSarifEnvelope(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bytes])), expected);
  assert.deepEqual(readSarifEnvelope(new Uint8Array(bytes)), expected);
  const shared = new Uint8Array(new SharedArrayBuffer(bytes.length));
  shared.set(bytes);
  assert.deepEqual(readSarifEnvelope(shared), expected);
});

test("bytes that are not one complete UTF-8 JSON document fail", () => {
  assertFails(encode(""), "invalid-json");
  const detached = new Uint8Array(bytes);
  structuredClone(detached.buffer, { transfer: [detached.buffer] });
  assertFails(detached, "invalid-json");
  assertFails(bytes.subarray(0, bytes.length - 3), "invalid-json");
  assertFails(encode(`${text}{}`), "invalid-json");
  assertFails(encode(`// comment\n${text}`), "invalid-json");
  assertFails(encode("]".repeat(100)), "invalid-json");
  assertFails(Buffer.concat([encode('{"version":"'), Buffer.from([0xff]), encode('"}')]), "invalid-encoding");
  assertFails(Buffer.from(text, "utf16le"), "invalid-json");
});

test("a repeated member cannot replace results that were already listed", () => {
  const run = JSON.stringify(fixture.runs[0]);
  const log = body => encode(`{"version":"2.1.0","runs":[${body}]}`);
  assert.equal(readSarifEnvelope(log(run)).status, "read");
  assertFails(log(`${run.slice(0, -1)},"results":[]}`), "duplicate-member");
  assertFails(log(`${run.slice(0, -1)},"\\u0072esults":[]}`), "duplicate-member");
  assertFails(encode(`${JSON.stringify(fixture).slice(0, -1)},"runs":[]}`), "duplicate-member");
  // Members that only look special are counted like any other.
  assert.equal(readSarifEnvelope(log(`${run.slice(0, -1)},"properties":{"__proto__":{"a":1},"constructor":2}}`)).status, "read");
});

test("unsupported versions and external forms fail", () => {
  for (const version of [undefined, null, 2.1, "2.0.0", "2.1.0 ", ["2.1.0"]]) {
    assertFails(mutated(log => { log.version = version; }), "unsupported-version", "/version");
  }
  assertFails(mutated(log => { log.runs = []; }), "unsupported-form", "/runs");
  assertFails(mutated(log => { log.inlineExternalProperties = []; }), "unsupported-form", "/inlineExternalProperties");
  assertFails(mutated((_, run) => { run.externalPropertyFileReferences = { results: [] }; }), "unsupported-form", "/runs/0/externalPropertyFileReferences");
});

test("missing or mistyped envelope fields fail, including results that were never produced", () => {
  for (const root of [null, [], "2.1.0", 1]) assertFails(encode(JSON.stringify(root)), "invalid-envelope");
  const cases = [
    ["/runs", log => { delete log.runs; }],
    ["/runs", log => { log.runs = null; }],
    ["/runs", log => { log.runs = { 0: log.runs[0], length: 1 }; }],
    ["/runs/1", log => { log.runs[1] = null; }],
    ["/runs/0/results", (_, run) => { delete run.results; }],
    ["/runs/0/results", (_, run) => { run.results = null; }],
    ["/runs/0/results", (_, run) => { run.results = {}; }],
    ["/runs/0/results/1", (_, run) => { run.results[1] = "result"; }],
    ["/runs/0/tool", (_, run) => { delete run.tool; }],
    ["/runs/0/tool/driver", (_, run) => { run.tool.driver = []; }],
    ["/runs/0/tool/driver/name", (_, run) => { delete run.tool.driver.name; }],
    ["/runs/0/tool/driver/rules", (_, run) => { run.tool.driver.rules = null; }],
    ["/runs/0/tool/extensions", (_, run) => { run.tool.extensions = {}; }],
    ["/runs/0/tool/extensions/1", (_, run) => { run.tool.extensions[1] = 1; }],
    ["/runs/0/automationDetails", (_, run) => { run.automationDetails = "lint"; }],
    ["/runs/0/invocations", (_, run) => { run.invocations = {}; }],
    ["/runs/0/invocations/0/executionSuccessful", (_, run) => { run.invocations = [{}]; }],
    ["/runs/0/conversion", (_, run) => { run.conversion = null; }],
    ["/runs/0/conversion/tool", (_, run) => { run.conversion = {}; }],
    ["/runs/0/conversion/tool/driver", (_, run) => { run.conversion = { tool: {} }; }],
    ["/runs/0/results/0/message", (_, run) => { run.results[0].message = "text"; }],
    ["/runs/0/results/0/locations", (_, run) => { run.results[0].locations = null; }],
    ["/runs/0/results/0/locations/0", (_, run) => { run.results[0].locations = [null]; }],
    ["/runs/0/results/0/suppressions", (_, run) => { run.results[0].suppressions = false; }],
  ];
  for (const [path, change] of cases) assertFails(mutated(change), "invalid-envelope", path);
});

test("a run whose tool reports failure is not read as an empty result", () => {
  assertFails(mutated((_, run) => { run.results = []; run.invocations.push({ executionSuccessful: false }); }), "tool-failed", "/runs/0/invocations/1/executionSuccessful");
  const converted = invocation => mutated((_, run) => { run.results = []; run.conversion = { tool: run.tool, invocation }; });
  assert.equal(readSarifEnvelope(converted({ executionSuccessful: true })).status, "read");
  assertFails(converted({ executionSuccessful: false }), "tool-failed", "/runs/0/conversion/invocation/executionSuccessful");
  assertFails(converted({}), "invalid-envelope", "/runs/0/conversion/invocation/executionSuccessful");
});

test("a converter's tool is held to the same rules as the run's own", () => {
  const converted = (extensions, rules = []) => mutated((_, run) => {
    run.results = [];
    run.conversion = { tool: { driver: { name: "converter", guid: fixture.runs[0].tool.driver.guid, rules }, extensions } };
  });
  const [plugin] = fixture.runs[0].tool.extensions;
  assert.equal(readSarifEnvelope(converted([plugin])).status, "read");

  const path = "/runs/0/conversion/tool";
  const rules = Array(SARIF_LIMITS.rules).fill({ id: "rule" });
  assertFails(converted(null), "invalid-envelope", `${path}/extensions`);
  assertFails(converted({}), "invalid-envelope", `${path}/extensions`);
  assertFails(converted([null]), "invalid-envelope", `${path}/extensions/0`);
  assertFails(converted([plugin, "plugin"]), "invalid-envelope", `${path}/extensions/1`);
  assertFails(converted([{}]), "invalid-envelope", `${path}/extensions/0/name`);
  assertFails(converted([plugin, plugin]), "duplicate-identifier", `${path}/extensions/1/guid`);
  assertFails(converted(Array(SARIF_LIMITS.extensions + 1).fill({ name: "plugin" })), "over-budget", `${path}/extensions`);
  assertFails(converted([plugin], rules), "over-budget", path);
});

test("a malformed member fails wherever the reader knows its type, even when the run lists no results", () => {
  const empty = [
    ["language", 1], ["artifacts", [null]], ["columnKind", "bytes"], ["baselineGuid", "not-a-guid"], ["redactionTokens", [1], "/0"],
    ["taxonomies", [null], "/0"], ["translations", {}], ["policies", [{}], "/0/name"],
    ["taxonomies", [{ name: "taxonomy", taxa: [{}] }], "/0/taxa/0/id"],
    ["automationDetails", { id: 1 }, "/id"], ["automationDetails", { correlationGuid: "not-a-guid" }, "/correlationGuid"],
    ["conversion", { tool: { driver: { name: "converter" } }, analysisToolLogFiles: null }, "/analysisToolLogFiles"],
    ["tool", { driver: { name: "lint", version: 1 } }, "/driver/version"],
    ["tool", { driver: { name: "lint", notifications: [null] } }, "/driver/notifications/0"],
    ["tool", { driver: { name: "lint", rules: [{ id: "rule", defaultConfiguration: { level: "fatal" } }] } }, "/driver/rules/0/defaultConfiguration/level"],
    ["tool", { driver: { name: "lint", rules: [{ id: "rule", defaultConfiguration: { enabled: "no" } }] } }, "/driver/rules/0/defaultConfiguration/enabled"],
    ["invocations", [{ executionSuccessful: true, exitCode: "0" }], "/0/exitCode"],
    ["invocations", [{ executionSuccessful: true, toolExecutionNotifications: {} }], "/0/toolExecutionNotifications"],
    ["invocations", [{ executionSuccessful: true, toolExecutionNotifications: [{}] }], "/0/toolExecutionNotifications/0/message"],
  ];
  for (const [key, value, below = key === "artifacts" ? "/0" : ""] of empty) {
    assertFails(mutated((_, run) => { run.results = []; run[key] = value; }), "invalid-envelope", `/runs/0/${key}${below}`);
  }
  const listed = [
    ["kind", "failed"], ["level", null], ["baselineState", "old"], ["rank", "1"], ["occurrenceCount", 0.5], ["codeFlows", {}],
    ["message", { text: 1 }, "/text"], ["locations", [{ physicalLocation: [] }], "/0/physicalLocation"],
    ["suppressions", [{}], "/0/kind"], ["suppressions", [{ kind: "external", status: "approved" }], "/0/status"],
  ];
  for (const [key, value, below = ""] of listed) {
    assertFails(mutated((_, run) => { run.results[0][key] = value; }), "invalid-envelope", `/runs/0/results/0/${key}${below}`);
  }
  assertFails(mutated(log => { log.$schema = null; }), "invalid-envelope", "/$schema");
});

test("malformed members nested below the first level fail", () => {
  const cases = [
    ["/runs/0/invocations/0/toolExecutionNotifications/0/descriptor/index", run => { run.results = []; run.invocations = [{ executionSuccessful: true, toolExecutionNotifications: [{ message: { text: "Note" }, descriptor: { index: "0" } }] }]; }],
    ["/runs/0/results/0/taxa/0/index", run => { run.results[0].taxa = [{ index: "0" }]; }],
    ["/runs/0/tool/driver/contents/0", run => { run.results = []; run.tool.driver.contents = ["wrong"]; }],
    ["/runs/0/tool/driver/rules/0/deprecatedGuids/0", run => { run.results = []; run.tool.driver.rules[0].deprecatedGuids = ["wrong"]; }],
    // A map names its own field, never the key from the log.
    ["/runs/0/results/0/fingerprints", run => { run.results[0].fingerprints = { fixture: 42 }; }],
    ["/runs/0/results/0/partialFingerprints", run => { run.results[0].partialFingerprints = { fixture: 42 }; }],
  ];
  for (const [path, change] of cases) assertFails(mutated((_, run) => change(run)), "invalid-envelope", path);
});

// Taken from the published schema, apart from the reader's own table, so a member missing from the table shows.
const { definitions, alternatives } = load("rev37-sarif-members.json");
const unmarked = type => type.replace("!", "");
const entryOf = type => type.replace(/(?:\[\+?\]|\{\})$/, "");

/** The smallest valid value of a type; for a definition, one that can also hold `member`. */
function sample(type, member) {
  const entry = entryOf(type);
  if (entry !== type) return type.endsWith("{}") ? { fixture: sample(entry) } : [sample(entry)];
  if (type.startsWith("=")) return type.slice(1).split("|")[0];
  if (!Object.hasOwn(definitions, type)) {
    return { text: "text", flag: true, bag: {}, guid: "00000000-0000-4000-8000-000000000099", language: "en-US", mediaType: "text/plain", fileVersion: "1.2.3.4" }[type] ?? 1;
  }
  const value = {};
  for (const [key, of] of Object.entries(definitions[type])) if (of.startsWith("!")) value[key] = sample(unmarked(of));
  // The reader also needs a run's results and a result's rule, which the schema leaves optional.
  if (type === "run") value.results = [];
  if (type === "result") value.ruleId = "rule";
  const { atLeastOne, exactlyOne } = alternatives[type] ?? {};
  const [first] = atLeastOne ?? exactlyOne ?? [];
  if (first && !(exactlyOne ?? []).includes(member)) value[first] = sample(unmarked(definitions[type][first]));
  return value;
}

/** Wrong values of a type, each with the path below the member where the reader should stop. */
function wrong(type) {
  const entry = entryOf(type);
  if (type.endsWith("{}")) return [[null, ""], [[], ""], [{ fixture: null }, ""], [{ fixture: wrong(entry)[0][0] }, ""]];
  if (entry !== type) return [[null, ""], [{}, ""], ["text", ""], [[null], "/0"], [[sample(entry), wrong(entry)[0][0]], "/1"], ...(type.endsWith("[+]") ? [[[], ""]] : [])];
  if (type === "bag" || Object.hasOwn(definitions, type)) return [["text", ""], [null, ""], [[], ""]];
  if (type.startsWith("=")) return [["other", ""], [null, ""], [type.slice(1), ""]];
  return {
    text: [1, null, {}], flag: ["true", null, 0], number: ["1", null], rank: [-1.5, 101, "1"], integer: [0.5, "1", null], index: [-2, 0.5, "0", null],
    count: [-1, 0.5, "0"], position: [0, 1.5, "1"], guid: ["not-a-guid", 1, null], language: ["english", 1], mediaType: ["text", 1], fileVersion: ["1.2", 1],
  }[type].map(value => [value, ""]);
}

/** For each definition, how to put a value of it into a valid log, and the path it is then at. Found breadth first. */
function placements() {
  const places = new Map([["log", { path: "", build: value => value }]]);
  for (const [owner, { path, build }] of places) {
    for (const [key, marked] of Object.entries(definitions[owner])) {
      const type = unmarked(marked);
      const target = entryOf(type);
      if (!Object.hasOwn(definitions, target) || places.has(target) || type.endsWith("{}")) continue;
      // A result completes its rule reference, so that one is not refused for what it leaves out.
      if (owner === "result" && key === "rule") continue;
      const isList = type !== target;
      places.set(target, { path: `${path}/${key}${isList ? "/0" : ""}`, build: value => build({ ...sample(owner, key), [key]: isList ? [value] : value }) });
    }
  }
  return places;
}

test("the reader's table holds every definition and member of the published schema", () => {
  assert.deepEqual(SARIF_DEFINITIONS, definitions);
  assert.deepEqual(SARIF_ALTERNATIVES, alternatives);
});

test("every member of the format is refused when it is malformed and read when it is not", () => {
  const places = placements();
  assert.deepEqual([...places.keys()].sort(), Object.keys(definitions).sort());
  let checked = 0;
  for (const [name, { path, build }] of places) {
    assert.equal(readSarifEnvelope(encode(build(sample(name)))).status, "read", name);
    for (const [key, marked] of Object.entries(definitions[name])) {
      const at = `${path}/${key}`;
      const type = unmarked(marked);
      const outcome = value => readSarifEnvelope(encode(build({ ...sample(name, key), [key]: value })));
      checked++;
      if (type === "unsupported" || at === "/version") {
        assert.deepEqual(outcome({}), { status: "failed", reason: type === "unsupported" ? "unsupported-form" : "unsupported-version", path: at });
        continue;
      }
      assert.equal(outcome(sample(type)).status, "read", at);
      for (const [value, below] of wrong(type)) {
        assert.deepEqual(outcome(value), { status: "failed", reason: "invalid-envelope", path: `${at}${below}` }, `${at} ${JSON.stringify(value)}`);
      }
      if (marked !== type) assert.deepEqual(outcome(undefined), { status: "failed", reason: "invalid-envelope", path: at });
    }
    if (alternatives[name]) {
      const value = sample(name);
      for (const key of Object.values(alternatives[name])[0]) delete value[key];
      assert.deepEqual(readSarifEnvelope(encode(build(value))), { status: "failed", reason: "invalid-envelope", path }, name);
    }
  }
  assert.equal(checked, Object.values(definitions).reduce((total, members) => total + Object.keys(members).length, 0));
  assertFails(mutated((_, run) => { run.results[0].graphTraversals = [{ runGraphIndex: 0, resultGraphIndex: 0 }]; }), "invalid-envelope", "/runs/0/results/0/graphTraversals/0");
});

test("every list of descriptors needs usable IDs and unique GUIDs, wherever its component is", () => {
  const guid = "00000000-0000-4000-8000-000000000031";
  const places = [
    ["tool/driver", (run, component) => { run.tool = { driver: component }; }],
    ["tool/extensions/0", (run, component) => { run.tool.extensions = [component]; }],
    ["conversion/tool/driver", (run, component) => { run.conversion = { tool: { driver: component } }; }],
    ...["taxonomies", "translations", "policies"].map(key => [`${key}/0`, (run, component) => { run[key] = [component]; }]),
  ];
  for (const [place, put] of places) {
    const log = component => mutated((_, run) => { run.results = []; put(run, { name: "component", ...component }); });
    for (const key of ["rules", "notifications", "taxa"]) {
      const at = `/runs/0/${place}/${key}/1`;
      assert.equal(readSarifEnvelope(log({ [key]: [{ id: "a", guid }, { id: "a" }] })).status, "read");
      assertFails(log({ [key]: [{ id: "a", guid }, { id: "b", guid }] }), "duplicate-identifier", `${at}/guid`);
      assertFails(log({ [key]: [{ id: "a" }, { id: "line\nbreak" }] }), "invalid-envelope", `${at}/id`);
      assertFails(log({ [key]: [{ id: "a" }, { id: "i".repeat(SARIF_LIMITS.identifierCharacters + 1) }] }), "over-budget", `${at}/id`);
    }
    assertFails(log({ name: " " }), "invalid-envelope", `/runs/0/${place}/name`);
  }
});

test("a result's rule reference takes the ID and index it leaves out from the result", () => {
  const withRule = result => mutated((_, run) => { run.results = [{ message: { text: "Listed" }, ...result }]; });
  const toolComponent = { index: 0 };
  assert.equal(readSarifEnvelope(withRule({ ruleId: "plugin/rule", ruleIndex: 0, rule: { toolComponent } })).status, "read");
  assert.equal(readSarifEnvelope(withRule({ ruleId: "plugin/rule", rule: { toolComponent } })).status, "read");
  assert.equal(readSarifEnvelope(withRule({ ruleIndex: 0, rule: { toolComponent } })).status, "read");
  assertFails(withRule({ rule: { toolComponent } }), "unsupported-form", "/runs/0/results/0");
  // Every other reference has to identify its descriptor itself.
  assertFails(withRule({ ruleId: "plugin/rule", taxa: [{ toolComponent }] }), "invalid-envelope", "/runs/0/results/0/taxa/0");
});

test("the ID of a run is checked when it has one", () => {
  const withId = id => mutated((_, run) => { run.automationDetails.id = id; });
  assert.equal(readSarifEnvelope(withId("")).status, "read");
  assertFails(withId("line\nbreak"), "invalid-envelope", "/runs/0/automationDetails/id");
  assertFails(withId("i".repeat(SARIF_LIMITS.identifierCharacters + 1)), "over-budget", "/runs/0/automationDetails/id");
});

test("valid logs in the shape real tools write are read with every result", () => {
  for (const [tool, log] of Object.entries(load("rev37-sarif-tools.json"))) {
    const outcome = readSarifEnvelope(encode(log));
    assert.equal(outcome.status, "read", `${tool}: ${JSON.stringify(outcome)}`);
    assert.deepEqual(outcome.envelope.runs.map(run => run.results), log.runs.map(run => run.results), tool);
  }
});

test("unknown members and property bags are read whatever they hold", () => {
  const odd = [null, 1, "text", [null], { nested: [null] }];
  for (const value of odd) {
    const outcome = readSarifEnvelope(mutated((log, run) => {
      for (const owner of [log, run, run.tool, run.tool.driver, run.tool.driver.rules[0], run.results[0], run.results[0].message, run.results[0].locations[0]]) {
        Object.assign(owner, { "x-extra": value, toString: value, properties: value });
      }
    }));
    assert.equal(outcome.status, "read");
  }
});

test("long text cannot make a format check slow", { timeout: 20_000 }, () => {
  const long = 5_000_000;
  assertFails(mutated((_, run) => { run.artifacts = [{ mimeType: "a".repeat(long) }]; }), "invalid-envelope", "/runs/0/artifacts/0/mimeType");
  assertFails(mutated((_, run) => { run.tool.driver.dottedQuadFileVersion = "1".repeat(long); }), "invalid-envelope", "/runs/0/tool/driver/dottedQuadFileVersion");
  assertFails(mutated((_, run) => { run.tool.driver.dottedQuadFileVersion = "1.".repeat(3) + "x" + "1.1.x".repeat(long / 5); }), "invalid-envelope", "/runs/0/tool/driver/dottedQuadFileVersion");
});

test("known optional members with the right types are read", () => {
  const outcome = readSarifEnvelope(mutated((_, run) => {
    run.columnKind = "utf16CodeUnits";
    run.taxonomies = [{ name: "taxonomy", taxa: [{ id: "1" }], isComprehensive: true }];
    run.invocations[0].toolExecutionNotifications = [{ level: "note", message: { text: "Done" } }];
    run.tool.driver.rules[0].defaultConfiguration = { enabled: true, level: "warning", rank: -1 };
    Object.assign(run.results[0], { kind: "fail", level: "error", rank: 50.5, suppressions: [{ kind: "inSource", status: "accepted" }] });
  }));
  assert.equal(outcome.status, "read");
});

test("invalid identifiers fail wherever they appear", () => {
  const invalidIds = [null, 1, "", " ", "line\nbreak", "nul\0", "\ud800"];
  for (const id of invalidIds) {
    assertFails(mutated((_, run) => { run.tool.driver.name = id; }), "invalid-envelope", "/runs/0/tool/driver/name");
    assertFails(mutated((_, run) => { run.tool.extensions[0].rules[0].id = id; }), "invalid-envelope", "/runs/0/tool/extensions/0/rules/0/id");
    assertFails(mutated((_, run) => { run.results[0].ruleId = id; }), "invalid-envelope", "/runs/0/results/0/ruleId");
    assertFails(mutated((_, run) => { run.results[1].rule.id = id; }), "invalid-envelope", "/runs/0/results/1/rule/id");
    assertFails(mutated((_, run) => { run.results[1].rule.toolComponent.name = id; }), "invalid-envelope", "/runs/0/results/1/rule/toolComponent/name");
  }
  for (const index of [null, "0", 0.5, -2, 2 ** 53]) {
    assertFails(mutated((_, run) => { run.results[0].ruleIndex = index; }), "invalid-envelope", "/runs/0/results/0/ruleIndex");
    assertFails(mutated((_, run) => { run.results[1].rule.index = index; }), "invalid-envelope", "/runs/0/results/1/rule/index");
    assertFails(mutated((_, run) => { run.results[1].rule.toolComponent.index = index; }), "invalid-envelope", "/runs/0/results/1/rule/toolComponent/index");
  }
  for (const guid of [null, 1, "", "not-a-guid", `${fixture.runs[0].tool.driver.guid}0`]) {
    assertFails(mutated((_, run) => { run.tool.driver.guid = guid; }), "invalid-envelope", "/runs/0/tool/driver/guid");
    assertFails(mutated((_, run) => { run.tool.driver.rules[1].guid = guid; }), "invalid-envelope", "/runs/0/tool/driver/rules/1/guid");
    assertFails(mutated((_, run) => { run.automationDetails.guid = guid; }), "invalid-envelope", "/runs/0/automationDetails/guid");
    assertFails(mutated((_, run) => { run.results[0].guid = guid; }), "invalid-envelope", "/runs/0/results/0/guid");
    assertFails(mutated((_, run) => { run.results[2].rule.guid = guid; }), "invalid-envelope", "/runs/0/results/2/rule/guid");
    assertFails(mutated((_, run) => { run.results[1].rule.toolComponent.guid = guid; }), "invalid-envelope", "/runs/0/results/1/rule/toolComponent/guid");
  }
});

test("a result must name its rule", () => {
  const message = { text: "No rule" };
  for (const result of [{ message }, { message, ruleIndex: -1 }, { message, rule: {} }, { message, rule: { index: -1, toolComponent: { index: 0 } } }]) {
    assertFails(mutated((_, run) => { run.results[1] = result; }), "unsupported-form", "/runs/0/results/1");
  }
});

test("a repeated GUID fails in every scope that requires it to be unique", () => {
  const letters = "abcdefab-0000-4000-8000-000000000001";
  const cases = [
    ["/runs/0/tool/extensions/0/guid", (_, run) => { run.tool.extensions[0].guid = run.tool.driver.guid; }],
    ["/runs/0/tool/driver/rules/1/guid", (_, run) => { run.tool.driver.rules[1].guid = run.tool.driver.rules[0].guid; }],
    ["/runs/0/results/1/guid", (_, run) => { run.results[0].guid = letters; run.results[1].guid = letters.toUpperCase(); }],
    ["/runs/1/results/0/guid", (log, run) => { log.runs[1].results = [run.results[0]]; }],
    ["/runs/1/automationDetails/guid", (log, run) => { log.runs[1].automationDetails = run.automationDetails; }],
  ];
  for (const [path, change] of cases) assertFails(mutated(change), "duplicate-identifier", path);
});

test("hostile nesting fails before it is parsed", () => {
  const nested = depth => mutated((_, run) => { run.properties = "NEST"; }).toString("utf8").replace('"NEST"', "[".repeat(depth) + "]".repeat(depth));
  // The log, its runs and the run itself take three levels.
  assert.equal(readSarifEnvelope(encode(nested(SARIF_LIMITS.depth - 3))).status, "read");
  assertFails(encode(nested(SARIF_LIMITS.depth - 2)), "over-budget");
  assertFails(encode("[".repeat(1_000_000)), "over-budget");
  assertFails(encode('{"a":'.repeat(1_000_000)), "over-budget");
});

test("input over a size or count bound fails instead of being cut", () => {
  const rule = { id: "rule" };
  const result = { ruleId: "rule", message: { text: "Listed" } };
  const many = (count, value) => Array(count).fill(value);
  assertFails(Buffer.alloc(SARIF_LIMITS.bytes + 1, " "), "over-budget");
  assertFails(encode(`[${"0,".repeat(SARIF_LIMITS.values)}0]`), "over-budget");
  assertFails(mutated(log => { log.runs = many(SARIF_LIMITS.runs + 1, log.runs[1]); }), "over-budget", "/runs");
  assertFails(mutated((_, run) => { run.tool.extensions = many(SARIF_LIMITS.extensions + 1, { name: "plugin" }); }), "over-budget", "/runs/0/tool/extensions");
  assertFails(mutated((_, run) => { run.tool.driver.rules = many(SARIF_LIMITS.rules + 1, rule); }), "over-budget", "/runs/0/tool/driver/rules");
  assertFails(mutated((_, run) => { run.tool.driver.rules = many(SARIF_LIMITS.rules, rule); }), "over-budget", "/runs/0/tool");
  assertFails(mutated((_, run) => { run.results = many(SARIF_LIMITS.results + 1, result); }), "over-budget", "/runs/0/results");
  assertFails(mutated((_, run) => { run.results[0].ruleId = "r".repeat(SARIF_LIMITS.identifierCharacters + 1); }), "over-budget", "/runs/0/results/0/ruleId");
  // Long enough to exhaust the stack if it were matched against the identifier pattern.
  assertFails(mutated((_, run) => { run.results[0].ruleId = "中".repeat(10_000_000); }), "over-budget", "/runs/0/results/0/ruleId");

  const full = readSarifEnvelope(mutated((_, run) => { run.results = many(SARIF_LIMITS.results, result); }));
  assert.equal(full.envelope.runs[0].results.length, SARIF_LIMITS.results);
});
