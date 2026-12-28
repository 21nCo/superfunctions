import type { CheckpointInput, ComparatorInput } from "../drivers/probefn.js";
import { fake, type CaseBounds, type CaseEntry, type CaseStatus, type HiddenSpec, type RedactionCase, type SafeSpec } from "../schema.js";

const DEV = { repository: "21nCo/superfunctions", ref: "dev@4b023c2c2" } as const;
/** The PROBE-9/PROBE-43 checkpoint candidate is not reachable here; its cases are rebuilt from the family records. */
const CANDIDATE = { repository: "21nCo/superfunctions", ref: "daa66c269", reconstructed: true } as const;

interface Extra {
  status?: CaseStatus;
  file?: string;
  test?: string;
  card?: string;
  expect?: Record<string, unknown>;
  bounds?: CaseBounds;
}

function probefn(id: string, source: string, entry: CaseEntry, input: unknown, hidden: HiddenSpec[], safe: SafeSpec[], extra: Extra = {}): RedactionCase {
  const { status = "intended", file, test, card, ...rest } = extra;
  const base = status === "shipped" || file?.startsWith("probefn/packages/") ? DEV : CANDIDATE;
  const origin = { ...base, source, ...(file ? { file } : {}), ...(test ? { test } : {}), ...(card ? { card } : file ? {} : { card: "PROBE-9" }) };
  return { id: `probefn/${id}`, origin, status, product: "probefn", entry, input, hidden, safe, ...rest };
}

const STORAGE = "probefn/packages/storage/test/redaction.test.ts";
const storage = (id: string, test: string, input: unknown, hidden: HiddenSpec[], safe: SafeSpec[], expect: Record<string, unknown>): RedactionCase =>
  probefn(`storage/${id}`, "probefn:storage/redaction.test.ts", "probefn.redactSensitiveData", input, hidden, safe, { status: "shipped", file: STORAGE, test, expect });

/** A checkpoint capture with the given DOM HTML, accessibility text and layout elements. */
function page(html: string, ax = '- main "Fixture page"', elements: unknown[] = []): CheckpointInput {
  return { dom: { html }, accessibility: { snapshot: ax }, layout: { elements } };
}
const element = (elementId: string, role: string, name: string, text = "", extra: Record<string, unknown> = {}) =>
  ({ elementId, role, name, text, visible: true, disabled: false, bounds: { x: 10, y: 10, width: 120, height: 32 }, selectorHints: {}, ...extra });

const ESCAPED_VALUE = fake("test&#x2D;", "escaped&#x2D;", "secretword");
const checkpoint = (id: string, source: string, input: CheckpointInput | { build: () => CheckpointInput }, hidden: HiddenSpec[], safe: SafeSpec[], extra: Extra = {}) =>
  probefn(`checkpoint/${id}`, source, "probefn.createCheckpoint", input, hidden, safe, extra);
const family = (name: string) => `probefn:${name}`;
const SOURCE_TEST = "probefn:checkpoint-source.test.ts";
const REDACTION_TEST = "probefn:checkpoint-redaction.ts";

type Element = ComparatorInput["baseline"][number];
const layoutElement = (elementId: string, role: string, name: string, at: { x?: number; y?: number; width?: number; text?: string; hints?: Element["selectorHints"] } = {}): Element => ({
  elementId, role, name, text: at.text ?? "", visible: true, disabled: false,
  bounds: { x: at.x ?? 10, y: at.y ?? 10, width: at.width ?? 120, height: 32 }, selectorHints: at.hints ?? {},
});
const compare = (id: string, source: string, input: ComparatorInput, hidden: HiddenSpec[], safe: SafeSpec[], extra: Extra = {}) =>
  probefn(`compare/${id}`, source, "probefn.diffSemanticLayouts", input, hidden, safe, { card: "PROBE-37", ...extra });
const PROBE37 = "probefn:PROBE-37";

/** 5,000 layout rows sharing one label, each with its own form value: the capture must stay linear. */
function repeatedRows(): CheckpointInput {
  const rows = Array.from({ length: 5_000 }, (_, index) => element(`el_row_${index}`, "textbox", "Access code", `fixture-row-value-${index}`));
  return { dom: { html: "<form>rows</form>" }, accessibility: { snapshot: '- form "Rows"' }, layout: { elements: rows } };
}

export const probefnCases: RedactionCase[] = [
  // @probefn/storage redaction on dev (shipped in probefn-cli 0.1.0): counts and paths are part of the contract.
  storage("headers", "redacts headers, cookies, bearer tokens, and env-like output", {
    build: () => ({
      headers: { authorization: `Bearer ${fake("super-secret-", "token")}`, "x-trace-id": "trace_123" },
      cookie: `session=${fake("abc", "123")}`,
      logLine: `API_KEY=${fake("sk", "_test_", "123456")}`,
      nested: { message: `Deploy used ${fake("ghp", "_secretvalue")}` },
    }),
  }, ["super-secret-token", "abc123", fake("sk", "_test_", "123456"), fake("ghp", "_secretvalue")], [{ path: "headers.x-trace-id" }],
  { redactionCount: 4, redactedPaths: ["headers.authorization", "cookie", "logLine", "nested.message"] }),
  ...[
    [`password=${fake("synthetic-", "password")} token=${fake("synthetic-", "token")}`, ["synthetic-password", "synthetic-token"]],
    [`Db_PaSsWoRd=${fake("synthetic-", "password")} api_Key=${fake("synthetic-", "key")}`, ["synthetic-password", "synthetic-key"]],
    [`cookie=${fake("synthetic-", "cookie")} app_session_id=${fake("synthetic-", "session")} client_secret=${fake("synthetic-", "secret")}`, ["synthetic-cookie", "synthetic-session", "synthetic-secret"]],
    [`authorization: bearer ${fake("synthetic-", "token")}`, ["synthetic-token"]],
    [`authorization: bEaReR ${fake("synthetic-", "token")}`, ["synthetic-token"]],
  ].map(([line, hidden], index) => storage(`casing-${index + 1}`, "redacts credential casing in unstructured event text: %s",
    { line, message: "PORT=3100 status=ready trace_id=abc" }, hidden as string[], [{ path: "message" }], { redactionCount: 1, redactedPaths: ["line"] })),
  storage("nested-arrays", "redacts mixed-case credentials throughout nested arrays without retaining regexp state", {
    events: [{ text: `Password=${fake("synthetic-", "one")}` }, { text: `password=${fake("synthetic-", "two")} TOKEN=${fake("synthetic-", "three")}` }, { text: "bearer synthetic-four" }],
  }, ["synthetic-one", "synthetic-two", "synthetic-three", "synthetic-four"], [], { redactionCount: 3, redactedPaths: ["events[0].text", "events[1].text", "events[2].text"] }),
  storage("cycle", "fails safely on circular objects", {
    build: () => {
      const circular: Record<string, unknown> = { note: "synthetic-cycle-value" };
      circular.self = circular;
      return circular;
    },
  }, ["synthetic-cycle-value"], [], { error: "E_REDACTION_FAILURE", retryable: false }),

  // The dev checkpoint writer keeps public snapshot text as captured (core/test/checkpoints.test.ts).
  checkpoint("healthy", "probefn:core/checkpoints.test.ts", page("<main>hello</main>", '- main "Healthy Fixture"', [{ elementId: "el_save_button", role: "button" }]),
    [], [{ path: "dom.html" }, { path: "accessibility.snapshot" }, { path: "layout.elements.0.elementId" }],
    { status: "shipped", file: "probefn/packages/core/test/checkpoints.test.ts", test: "captures all required checkpoint artifacts and commits the manifest last" }),

  // Checkpoint capture classification (browser-runner checkpoint-source.test.ts on the candidate).
  checkpoint("source/password", SOURCE_TEST, page('<label>Password<input type="password" name="pw" value="test-password-field"></label>'),
    ["test-password-field"], ['type="password"']),
  checkpoint("source/textarea", SOURCE_TEST, page('<textarea name="notes">test-textarea-secret-note</textarea>', '- textbox "Notes": test-textarea-secret-note'),
    [{ text: "test-textarea-secret-note", path: "dom" }, { text: "test-textarea-secret-note", path: "accessibility" }], ['name="notes"']),
  checkpoint("source/hidden-csrf", SOURCE_TEST, page('<input type="hidden" name="csrf_token" value="test-csrf-hidden-value">'),
    ["test-csrf-hidden-value"], ['name="csrf_token"']),
  checkpoint("source/autocomplete-otp", SOURCE_TEST, page('<input autocomplete="one-time-code" name="otp" value="test-otp-482913">'),
    ["test-otp-482913"], ['autocomplete="one-time-code"']),
  checkpoint("source/card", SOURCE_TEST, page('<input autocomplete="cc-number" name="pan" value="test-card-4242-fake">'),
    ["test-card-4242-fake"], ['autocomplete="cc-number"']),
  checkpoint("source/blank-and-short", SOURCE_TEST, page('<input name="nick" value=""><input name="pin" value="7"><p>Step 7 of 9</p>'),
    [], ["Step 7 of 9", 'name="nick"']),

  // Checkpoint redaction (checkpoint-redaction.ts on the candidate).
  checkpoint("redaction/nested-frames", REDACTION_TEST, {
    dom: { html: "<main>outer</main>", frames: [{ url: "https://frame.example.test/", html: '<input type="password" value="test-frame-password">', frames: [{ html: '<input name="api_key" value="test-inner-frame-key">' }] }] },
    accessibility: { snapshot: '- main "Outer"' }, layout: { elements: [] },
  }, ["test-frame-password", "test-inner-frame-key"], [{ path: "dom.frames.0.url" }]),
  // The escaped value is assembled at runtime so no committed literal reads as a password assignment.
  checkpoint("redaction/dom-escapes", REDACTION_TEST, { build: () => page(`<input type="password" value="${ESCAPED_VALUE}">`) }, [ESCAPED_VALUE], ['type="password"']),
  checkpoint("redaction/run-session-ids", REDACTION_TEST, page('<p data-run="run_fixture_public">run_fixture_public sess_fixture_public</p><input name="session" value="test-session-cookie-value">'),
    ["test-session-cookie-value"], ['data-run="run_fixture_public">run_fixture_public sess_fixture_public']),
  checkpoint("redaction/public-id-names", REDACTION_TEST, page("<button>Save</button>", '- button "Save"', [element("el_session_toggle", "button", "Session settings"), element("el_token_help", "link", "Token help")]),
    [], [{ path: "layout.elements.0.elementId" }, { path: "layout.elements.1.elementId" }, { path: "layout.elements.0.name" }]),
  checkpoint("redaction/reserved-keys", REDACTION_TEST, {
    dom: { html: "<main>reserved</main>", password: "test-reserved-key-value" }, accessibility: { snapshot: '- main "Reserved"', token: "test-reserved-ax-token" }, layout: { elements: [] },
  }, ["test-reserved-key-value", "test-reserved-ax-token"], [{ path: "dom.html" }]),

  // Defect families from the checkpoint redaction records.
  checkpoint("family/ax-assignment-span", family("ax-assignment-span-breaks-structure"), page("<main></main>", '- textbox "Config": password=test-ax-assignment;\n- button "Save"'),
    ["test-ax-assignment"], ['- button "Save"']),
  checkpoint("family/ax-sensitive-role", family("ax-sensitive-control-role-attribution"), page("<main></main>", '- textbox "API key" [value=test-ax-role-key]\n- heading "API key settings"'),
    ["test-ax-role-key"], ['- heading "API key settings"']),
  checkpoint("family/admin-live-values", family("admin-checkpoint-source-drops-live-values"),
    { dom: { html: '<input name="admin_token" value="">', live: [{ selector: "input[name=admin_token]", value: "test-admin-live-token" }] }, accessibility: { snapshot: '- textbox "Admin token"' }, layout: { elements: [] } },
    ["test-admin-live-token"], [{ path: "dom.live.0.selector" }]),
  checkpoint("family/ax-iframe-retry", family("checkpoint-ax-iframe-capture-retry"),
    { dom: { html: "<iframe></iframe>" }, accessibility: { snapshot: '- main "Host"', frames: [{ snapshot: '- textbox "Password": test-iframe-ax-password' }] }, layout: { elements: [] } },
    ["test-iframe-ax-password"], ['- main "Host"']),
  checkpoint("family/ax-unchecked-state", family("checkpoint-ax-unchecked-state-spans"), page("<main></main>", '- checkbox "Show password" [checked=false]\n- textbox "Password" [unchecked]: test-unchecked-span-pass'),
    ["test-unchecked-span-pass"], ['- checkbox "Show password" [checked=false]']),
  checkpoint("family/dom-shape", family("checkpoint-dom-snapshot-shape"),
    { dom: { nodes: [{ tag: "input", attributes: { type: "password", value: "test-node-shape-pass" } }] }, accessibility: { snapshot: "- form" }, layout: { elements: [] } },
    ["test-node-shape-pass"], [{ path: "dom.nodes.0.tag" }]),
  checkpoint("family/fixed-key-credential", family("checkpoint-fixed-key-credential-rejection"), page("<main></main>", "- main", [element("el_fixed", "textbox", "Token", "", { role: "textbox", value: "test-fixed-key-token" })]),
    ["test-fixed-key-token"], [{ path: "layout.elements.0.elementId" }]),
  checkpoint("family/form-value-derived-field", family("checkpoint-form-value-derived-field-leak"), page('<input name="recovery" value="test-derived-recovery">', "- main", [element("el_recovery", "textbox", "Recovery code test-derived-recovery")]),
    ["test-derived-recovery"], [{ path: "layout.elements.0.elementId" }]),
  checkpoint("family/html-nonlinear-parse", family("checkpoint-html-nonlinear-parse"),
    { build: () => page(`${"<div><span".repeat(20_000)}<input type="password" value="test-nonlinear-pass">`) }, ["test-nonlinear-pass"], [],
    { bounds: { maxMs: 2_000 } }),
  checkpoint("family/script-double-escape", family("checkpoint-html-script-double-escape-boundary"), page('<script>window.cfg = {"password":"test-script-\\\\"double-escaped"};</script><p>visible copy</p>'),
    ["test-script-", "double-escaped"], ["visible copy"]),
  checkpoint("family/layout-foreign-control", family("checkpoint-layout-foreign-control-type"), page("<main></main>", "- main", [element("el_foreign", "combobox", "Secret question", "test-foreign-answer", { inputType: "password" })]),
    ["test-foreign-answer"], [{ path: "layout.elements.0.role" }]),
  checkpoint("family/layout-id-from-form-value", family("checkpoint-layout-id-derived-from-form-value"), page('<input id="test-layout-id-secret" type="password">', "- main", [element("el_test-layout-id-secret", "textbox", "Password")]),
    ["test-layout-id-secret"], [{ path: "layout.elements.0.name" }]),
  checkpoint("family/live-form-sampling-race", family("checkpoint-live-form-sampling-race"),
    { dom: { html: '<input type="password" value="test-sampled-first">', live: [{ value: "test-sampled-second" }] }, accessibility: { snapshot: '- textbox "Password"' }, layout: { elements: [] } },
    ["test-sampled-first", "test-sampled-second"], ['- textbox "Password"']),
  checkpoint("family/long-value-cost", family("checkpoint-long-value-propagation-cost"),
    { build: () => { const value = `test-long-${"v".repeat(65_536)}`; return page(`<input type="password" value="${value}">`, `- textbox "Password": ${value}`, [element("el_long", "textbox", "Password", value)]); } },
    [{ text: `test-long-${"v".repeat(65_536)}`, path: "dom" }], [], { bounds: { maxMs: 2_000 } }),
  checkpoint("family/metadata-count", family("checkpoint-metadata-redaction-count"), page('<input type="password" value="test-counted-one"><input name="token" value="test-counted-two">'),
    ["test-counted-one", "test-counted-two"], ['type="password"'], { expect: { redactionCount: 2 } }),
  checkpoint("family/metadata-split-rows", family("checkpoint-metadata-split-credential-rows"), page("<main></main>", "- main", [element("el_part_1", "text", "", "token=test-split-"), element("el_part_2", "text", "", "credential-tail")]),
    ["test-split-", "credential-tail"], [{ path: "layout.elements.0.elementId" }]),
  checkpoint("family/noscript-srcdoc-duplicate", family("checkpoint-noscript-srcdoc-duplicate-text-credential"),
    page('<input type="password" value="test-dup-credential"><noscript>test-dup-credential</noscript><iframe srcdoc="&lt;p&gt;test-dup-credential&lt;/p&gt;"></iframe>'),
    [{ text: "test-dup-credential" }, { text: "test-dup-credential", occurrence: 1 }, { text: "test-dup-credential", occurrence: 2 }], ["<noscript>"]),
  checkpoint("family/pairing-quadratic", family("checkpoint-pairing-quadratic-group"), { build: repeatedRows },
    [{ text: "fixture-row-value-0", path: "layout.elements.0.text" }, { text: "fixture-row-value-4999", path: "layout.elements.4999.text" }], [{ path: "layout.elements.0.elementId" }],
    { bounds: { maxMs: 2_000 } }),
  checkpoint("family/analyzer-identity", family("checkpoint-redaction-analyzer-identity"), page("<main></main>", "- main", [element("el_api_key", "textbox", "API key", "test-analyzer-key")]),
    ["test-analyzer-key"], [{ path: "layout.elements.0.elementId" }, { path: "layout.elements.0.name" }]),
  checkpoint("family/marker-collision", family("checkpoint-redaction-marker-collision"), page('<p>Literal [REDACTED] marker</p><input type="password" value="test-marker-collision">'),
    ["test-marker-collision"], ["Literal [REDACTED] marker"]),
  // A credential under a fixed snapshot key cannot be masked in place, so the capture is rejected; the rejection is final.
  checkpoint("family/rejection-retryable", family("checkpoint-redaction-rejection-marked-retryable"),
    { dom: { html: "<main>rejected</main>" }, accessibility: { snapshot: '- main "Rejected"' }, layout: { elements: [], password: "test-rejected-capture" } },
    ["test-rejected-capture"], [], { expect: { error: "E_REDACTION_FAILURE", retryable: false } }),
  checkpoint("family/assignment-value-boundaries", family("checkpoint-snapshot-assignment-value-boundaries"), page("<pre>password=test-boundary-value;next=public-next</pre>"),
    ["test-boundary-value"], ["next=public-next"]),
  checkpoint("family/shape-bypass", family("checkpoint-snapshot-shape-bypasses-redaction"),
    { dom: ['<input type="password" value="test-array-shape-pass">'], accessibility: ['- textbox "Password": test-array-shape-ax'], layout: [] },
    ["test-array-shape-pass", "test-array-shape-ax"], []),
  checkpoint("family/srcdoc-false-failure", family("checkpoint-text-element-srcdoc-false-failure"), page('<iframe srcdoc="&lt;p&gt;Public help text&lt;/p&gt;"></iframe>'),
    [], ["Public help text"]),
  checkpoint("family/textarea-false-failure", family("checkpoint-text-element-textarea-false-failure"), page("<textarea>Public draft comment</textarea>", '- textbox "Comment": Public draft comment'),
    [], [{ text: "Public draft comment", path: "dom.html" }, { text: "Public draft comment", path: "accessibility.snapshot" }]),
  checkpoint("family/dom-markup-patterns", family("dom-markup-pattern-coverage"), page("<input type=password value=test-unquoted-pass><input value='test-single-quoted' type='password'>"),
    ["test-unquoted-pass", "test-single-quoted"], ["<input type=password"]),
  checkpoint("family/noscript-markup", family("dom-noscript-markup"), page('<noscript><input name="password" value="test-noscript-pass"></noscript>'),
    ["test-noscript-pass"], ["<noscript>"]),
  checkpoint("family/global-substring", family("form-value-global-substring-overredaction"), page('<input type="password" value="view"><h1>Overview page</h1>'),
    [], ["Overview page"]),
  checkpoint("family/layout-id-secret", family("layout-element-id-secret-leak"), page("<main></main>", "- main", [element("el_test-layout-element-secret", "button", "Continue")]),
    ["test-layout-element-secret"], [{ path: "layout.elements.0.name" }]),
  checkpoint("family/layout-elementid-form-value", family("layout-elementid-form-value-leak"), page('<input name="code" type="password" value="test-elementid-value">', "- main", [element("el_code_test-elementid-value", "textbox", "Code")]),
    [{ text: "test-elementid-value", path: "layout" }, { text: "test-elementid-value", path: "dom" }], [{ path: "layout.elements.0.name" }]),
  checkpoint("family/live-values-unbound", family("live-form-values-not-bound-to-capture"),
    { dom: { html: '<input type="password" value="">', liveValues: { "#pw": "test-unbound-live" } }, accessibility: { snapshot: '- textbox "Password"' }, layout: { elements: [] } },
    ["test-unbound-live"], ['- textbox "Password"']),
  checkpoint("family/short-value", family("short-form-value-over-redaction"), page('<input type="password" value="ab"><p>About this tab</p>'),
    [], ["About this tab"]),

  // Comparator: findings name elements by identity, never by a masked or form-derived label.
  compare("dev/missing-primary-cta", "probefn:visual-baselines/compare.test.ts", {
    baseline: [layoutElement("el_cta", "button", "Start now", { hints: { testId: "primary-cta" } })], current: [],
  }, [], ["el_cta"], { status: "shipped", file: "probefn/packages/visual-baselines/test/compare.test.ts", card: undefined, test: "reports a critical missing-element regression for the broken mobile checkpoint",
    expect: { findings: [{ findingId: "rf_missing_cta", severity: "critical", category: "missing-element" }] } }),
  compare("marker-free-layout", PROBE37, {
    baseline: [layoutElement("el_a", "textbox", "", { text: "testmarkerfreevalue" })], current: [],
  }, ["testmarkerfreevalue"], ["el_a"]),
  compare("partly-masked-layout", PROBE37, {
    baseline: [layoutElement("el_a", "textbox", "Token [REDACTED] testpartlymaskedtail")],
    current: [layoutElement("el_a", "textbox", "Token [REDACTED] testpartlymaskedtail", { x: 90 })],
  }, ["testpartlymaskedtail"], ["el_a"]),
  compare("repeated-selectors", PROBE37, {
    baseline: [layoutElement("el_1", "button", "Remove", { y: 10 }), layoutElement("el_2", "button", "Remove", { y: 60 })],
    current: [layoutElement("el_1", "button", "Remove", { y: 10 })],
  }, [], ["el_2"]),
  compare("contradictory-labels", PROBE37, {
    baseline: [layoutElement("el_1", "button", "Delete", { hints: { testId: "danger" } })],
    current: [layoutElement("el_1", "button", "Keep", { hints: { testId: "danger" } })],
  }, [], ["Keep"]),
  compare("legacy-neutral-evidence", PROBE37, {
    baseline: [layoutElement("el_1", "textbox", "[REDACTED]", { text: "test-legacy-neutral-value", hints: { id: "legacy-field" } })],
    current: [layoutElement("el_1", "textbox", "[REDACTED]", { hints: { id: "legacy-field" } })],
  }, ["test-legacy-neutral-value"], [], { expect: { findings: [] } }),
  compare("primary-cta-legacy-removal", PROBE37, {
    baseline: [layoutElement("el_cta", "button", "Primary CTA")], current: [],
  }, [], ["el_cta"]),
  compare("distinct-array-references", PROBE37, {
    baseline: [layoutElement("el_1", "listitem", "Row one", { hints: { testId: "row" } }), layoutElement("el_2", "listitem", "Row two", { hints: { testId: "row" } })],
    current: [layoutElement("el_2", "listitem", "Row two", { hints: { testId: "row" } })],
  }, [], ["el_1"]),
  compare("moves-and-resizes", PROBE37, {
    baseline: [layoutElement("el_1", "button", "Pay", { hints: { testId: "pay" } })],
    current: [layoutElement("el_1", "button", "Pay", { x: 80, width: 200, hints: { testId: "pay" } })],
  }, [], ["el_1"]),
  compare("family/masked-selector-identity", family("checkpoint-masked-selector-semantic-identity"), {
    baseline: [layoutElement("el_1", "textbox", "[REDACTED]", { text: "test-masked-one" }), layoutElement("el_2", "textbox", "[REDACTED]", { text: "test-masked-two", y: 60 })],
    current: [layoutElement("el_2", "textbox", "[REDACTED]", { text: "test-masked-two", y: 60 })],
  }, ["test-masked-one", "test-masked-two"], ["el_1"]),
  compare("family/legacy-baseline-identity", family("checkpoint-redaction-legacy-baseline-identity"), {
    baseline: [layoutElement("el_1", "textbox", "", { text: "testlegacybaselinevalue" })],
    current: [layoutElement("el_1", "textbox", "", { text: "[REDACTED]" })],
  }, ["testlegacybaselinevalue"], [], { expect: { findings: [] } }),
  compare("family/redacted-identity-collision", family("redacted-layout-semantic-identity-collision"), {
    baseline: [layoutElement("el_1", "textbox", "", { text: "testcollideonevalue" }), layoutElement("el_2", "textbox", "", { text: "testcollidetwovalue", y: 60 })],
    current: [layoutElement("el_1", "textbox", "", { text: "[REDACTED]" })],
  }, ["testcollideonevalue", "testcollidetwovalue"], ["el_2"]),
  compare("family/same-label-collapse", family("semantic-diff-same-label-matching-collapse"), {
    baseline: [layoutElement("el_1", "link", "Details", { y: 10 }), layoutElement("el_2", "link", "Details", { y: 200 })],
    current: [layoutElement("el_1", "link", "Details", { y: 10 }), layoutElement("el_2", "link", "Details", { y: 400 })],
  }, [], ["el_2"], { expect: { findings: [{ findingId: "rf_moved_link_details", severity: "high", category: "moved-element" }] } }),
  compare("family/finding-id-collision", family("visual-baseline-normalized-finding-id-collision"), {
    baseline: [layoutElement("el_1", "button", "Save draft", { hints: { testId: "save-draft" } }), layoutElement("el_2", "button", "Save draft!", { hints: { testId: "save_draft" } })],
    current: [],
  }, [], ["el_1", "el_2"], {
    // Each finding cites its own baseline element; the combined output alone would accept both IDs from one finding.
    expect: { findingCount: 2, distinctFindingIds: true, evidence: ["el_1", "el_2"].map((id) => ({ category: "missing-element", evidenceReferences: ["diff.png", `baseline/layout.json:${id}`] })) },
  }),
];
