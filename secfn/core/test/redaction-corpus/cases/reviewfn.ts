import { readFileSync } from "node:fs";

import type { CaseContext, CaseEntry, HiddenSpec, RedactionCase, SafeSpec } from "../schema.js";
import type { ReviewFnOptions } from "../drivers/reviewfn.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- harness outputs are edited field by field, as the source tests do. */
type Output = Record<string, any>;

const fixture = (name: string): Output => JSON.parse(readFileSync(new URL(`../../../../../reviewfn/core/test/fixtures/${name}`, import.meta.url), "utf8"));
const STRUCTURED = fixture("rev37-structured.json");
const REDACTION = fixture("rev37-redaction.json");
const structured = (): Output => structuredClone(STRUCTURED);

const REV45 = { repository: "21nCo/superfunctions", ref: "dev@2bacdf384", card: "REV-45" } as const;
const REV46 = { repository: "21nCo/superfunctions", ref: "dev@1c3c9eeb9", card: "REV-46" } as const;
const STRUCTURED_FILE = "reviewfn/core/test/rev37-structured.contract.test.mjs";
const ISOLATED_FILE = "reviewfn/cli/test/rev37-isolated.contract.test.mjs";
const HARNESS_FILE = "reviewfn/harness-cli/test/redaction.test.ts";

interface Extra {
  source?: string;
  file?: string;
  rev?: { repository: string; ref: string; card?: string };
  status?: RedactionCase["status"];
  options?: ReviewFnOptions;
  expect?: Record<string, unknown>;
  bounds?: RedactionCase["bounds"];
}

/**
 * One ReviewFn case. A case is `intended` unless it names another status: the dev redactor (REV-45, REV-46) is
 * unreleased after `@superfunctions/reviewfn-core` 0.1.3. A case from a defect family names the family as its source.
 */
function reviewfn(id: string, test: string | undefined, entry: CaseEntry, secrets: string[], input: unknown, hidden: HiddenSpec[], safe: SafeSpec[], extra: Extra = {}): RedactionCase {
  const { source = "reviewfn:rev37-structured.contract.test.mjs", file = STRUCTURED_FILE, rev = REV45, options, status = "intended", ...rest } = extra;
  const context: CaseContext = { knownSecrets: secrets, ...(options ? { options: options as Record<string, unknown> } : {}) };
  return { id: `reviewfn/${id}`, origin: { ...rev, source, file, ...(test ? { test } : {}) }, status, product: "reviewfn", entry, context, input, hidden, safe, ...rest };
}

const scoped = (text: string, path: string): HiddenSpec => ({ text, path, scoped: true });
const family = (name: string) => `reviewfn:${name}`;

/** The structured fixture with the credential echoed in free text, as the REV-45 harness stub writes it. */
function echoed(credential: string): Output {
  const output = structured();
  output.findings[0].title = `Echo ${credential}`;
  output.evidence[0].description = `Echo ${credential}`;
  output.uninspected.push({ scope: "fixture", reason: `Echo ${credential}` });
  output.transcript = `Echo ${credential}`;
  output.events[0].data = { nested: [{ [credential]: `Echo ${credential}` }] };
  return output;
}

/** Hidden in each free-text echo; each typed field named in `typed` keeps the same spelling. */
function echoCase(credential: string, typed: string[]): RedactionCase {
  return reviewfn(`echo/${credential}`, `redacts ${credential} in text and free-form data while preserving structured fields`, "reviewfn.redactHarnessOutput", [credential],
    { build: () => echoed(credential) },
    [scoped(credential, "findings.0.title"), scoped(credential, "evidence.0.description"), scoped(credential, "uninspected.0.reason"),
      scoped(credential, "transcript"), scoped(credential, "events.0.data")],
    typed.map((path) => ({ path })));
}

/** The REV-45 "known references" fixture: verified passages, anchors and paths next to unverified echoes. */
function knownReferences(): Output {
  const raw = echoed("diff");
  const [code, diff, source, receipt, artifact] = raw.evidence;
  const ref = { sourceId: "source:fixture", anchor: "L12", excerpt: "Add a test\r\nKeep the fixture" };
  diff.code.path = "src/diff.ts";
  code.code = { ...code.code, path: "test/value.test.ts", symbol: "diffLines" };
  source.source = ref;
  receipt.receiptId = "test-receipt";
  artifact.artifactDigest = "face".repeat(16);
  raw.requirements[0].sources = [{ ...ref, anchor: "L1" }, { sourceId: "source:unknown", anchor: "L12" }];
  raw.findings[0].anchor = { ...code.code };
  raw.inspectedPaths = ["src/diff.ts", "test/value.test.ts", "test/missing.test.ts"];
  raw.uninspected = [{ scope: "test/value.test.ts", reason: "diff" }];
  return raw;
}
const KNOWN_FILES = { "src/diff.ts": "changed", "test/value.test.ts": "unchangedSymbol();\nfunction diffLines() {}" };
const KNOWN_OPTIONS: ReviewFnOptions = {
  known: { sources: true, receiptIds: ["test-receipt"], artifactDigests: ["face".repeat(16)] },
  verify: { commit: "fixture-head", files: KNOWN_FILES },
};

/** A credential the reviewed change spells into a claimed path, receipt and excerpt (REV-45 "cannot turn rejected references"). */
function collision(): Output {
  const credential = "sample-private-value";
  const ref = { sourceId: "source:fixture", anchor: "L1", excerpt: `Sanitized result: ${credential}` };
  const anchor = { ...STRUCTURED.evidence[0].code, path: `src/${credential}.ts` };
  return {
    ...structured(),
    requirements: [{ ...STRUCTURED.requirements[0], sources: [ref] }],
    assessments: [{ ...STRUCTURED.assessments[0], status: "not_applicable", waiverReference: ref }],
    evidence: [{ ...STRUCTURED.evidence[0], code: anchor }, { ...STRUCTURED.evidence[2], source: ref }, { ...STRUCTURED.evidence[3], receiptId: `check-${credential}` }],
    findings: [{ ...STRUCTURED.findings[0], anchor }],
    inspectedPaths: [`src/${credential}.ts`],
    uninspected: [{ scope: `src/${credential}.ts`, reason: "Unable to inspect" }],
  };
}

/** Slot IDs spelled with a credential, or already spelled like a redacted ID (REV-45 colliding IDs). */
function collidingIds(): Output[] {
  const raw = structured();
  const ids = ["item-title", "item-diff", "item-[REDACTED]", "item-[REDACTED]~1"];
  raw.evidence = ids.map((id) => ({ ...raw.evidence[0], id, description: id }));
  raw.requirements = ids.slice(0, 2).map((id, index) => ({ ...raw.requirements[0], id, dependencies: index ? [ids[0]] : [] }));
  raw.assessments = ids.slice(0, 2).map((id) => ({ ...raw.assessments[0], requirementId: id, evidenceIds: [id] }));
  raw.findings = ids.slice(0, 2).map((id) => ({ ...raw.findings[0], fingerprint: id, requirementIds: [id], evidenceIds: [id, "item-source"] }));
  return [raw, { ...raw, requirements: [], assessments: [], findings: [raw.findings[0]] }];
}

const FIXTURE_FILES = { "src/value.ts": "export const value = 1;\n" };
const DISCRIMINATORS = ["requirements.0.category", "requirements.0.classification", "assessments.0.status", "evidence.0.kind", "findings.0.severity", "findings.0.basis", "findings.0.lifecycle"];

export const reviewfnCases: RedactionCase[] = [
  // REV-45 structured slots: a credential spelled like a key, enum or event type is scrubbed from text and kept in its typed field.
  ...["findings", "title", "kind", "data", "sequence"].map((credential) => echoCase(credential, [])),
  echoCase("completed", ["terminal", "events.0.type"]),
  echoCase("high", ["findings.0.severity"]),
  echoCase("inferred", ["findings.0.basis"]),
  echoCase("new", ["findings.0.lifecycle"]),
  echoCase("behavior", ["requirements.0.category"]),
  echoCase("mandatory", ["requirements.0.classification"]),
  echoCase("implemented", ["assessments.0.status"]),
  ...["code", "diff", "source", "test", "artifact"].map((kind) => echoCase(kind, [{ code: "evidence.0.kind", diff: "evidence.1.kind", source: "evidence.2.kind", test: "evidence.3.kind", artifact: "evidence.4.kind" }[kind]!])),
  reviewfn("echo/sequence-number", "redacts unexpected telemetry without granting it the event schema's exemptions", "reviewfn.redactHarnessOutput", ["fixture-credential", "1"],
    { build: () => ({ ...structured(), events: [{ sequence: 1, type: "fixture-credential", data: { value: 1 }, "fixture-credential": "fixture-credential" }] }) },
    [scoped("fixture-credential", "events"), scoped("1", "events.0.data")],
    [{ path: "events.0.sequence" }, { path: "assessments.0.confidence" }, { path: "evidence.0.code.startLine" }]),
  reviewfn("slots/colliding-ids", "redacts colliding IDs without changing link targets or resolving a dangling reference", "reviewfn.redactHarnessOutput", ["title", "diff", "source"],
    { build: collidingIds },
    [scoped("item-title", "0.evidence.0.id"), scoped("item-diff", "0.evidence.1.id"), scoped("item-title", "0.requirements.0.id"),
      scoped("item-source", "0.findings.0.evidenceIds.1"), scoped("item-title", "1.findings.0.requirementIds")],
    [{ path: "0.evidence.2.id" }, { path: "0.evidence.3.id" }], { options: { slots: true }, expect: { distinctEvidenceIds: true, distinctRequirementIds: true, distinctFingerprints: true, linksIntact: true, linkCountsIntact: true, unkeyedDigestExposed: false, danglingResolved: false, linkedAcrossSlots: true } }),
  reviewfn("abort/pending-anchor", "stops waiting for a pending anchor probe on abort", "reviewfn.redactHarnessOutput", ["value"],
    { build: structured }, [scoped("value", "inspectedPaths"), scoped("value", "evidence.0.code.path")], [{ path: "terminal" }],
    { options: { verify: { commit: "fixture-head", files: FIXTURE_FILES, abort: "pending-anchor" } }, expect: { verifiedAnchors: 0, verifiedPaths: [], verifiedInspectedPaths: [], verifiedUninspectedScopes: [] } }),
  reviewfn("abort/pending-path", "stops waiting for a pending path probe on abort", "reviewfn.redactHarnessOutput", ["value"],
    { build: structured }, [scoped("value", "inspectedPaths")], [{ path: "terminal" }],
    { options: { verify: { commit: "fixture-head", files: FIXTURE_FILES, abort: "pending-path" } }, expect: { verifiedAnchors: 2, verifiedPaths: [], verifiedInspectedPaths: [], verifiedUninspectedScopes: [] } }),

  // REV-45 defect families.
  reviewfn("family/enum-allowlist", "redacts unexpected values in every structured discriminator", "reviewfn.redactHarnessOutput", ["fixture-credential"],
    { build: () => {
      const raw = structured();
      for (const path of DISCRIMINATORS) {
        const [collection, index, key] = path.split(".");
        raw[collection!][Number(index)][key!] = "fixture-credential";
      }
      return raw;
    } },
    DISCRIMINATORS.map((path) => scoped("fixture-credential", path)), [{ path: "terminal" }, { path: "events.0.type" }],
    { source: family("redact-harness-output-enum-allowlist") }),
  reviewfn("family/untrusted-collections", "handles absent collections and redacts malformed collection entries as free-form data", "reviewfn.redactHarnessOutput", ["fixture-credential", "null"],
    { build: () => {
      const { requirements: _requirements, assessments: _assessments, ...rest } = structured();
      return { ...rest, uninspected: { reason: "fixture-credential" }, evidence: ["fixture-credential", null, [{ "fixture-credential": "fixture-credential" }]] };
    } },
    ["fixture-credential"], [{ path: "terminal" }, { path: "inspectedPaths" }],
    { source: family("redact-harness-output-untrusted-collections"), options: { report: ["requirements", "assessments", "uninspected", "evidence"] },
      expect: { at: { requirements: [], assessments: [], uninspected: [], evidence: ["[REDACTED]", "[REDACTED]", [{ "[REDACTED]": "[REDACTED]" }]] } } }),
  reviewfn("family/unsalted-digest", "a stored ID must not expose the raw ID's unkeyed digest", "reviewfn.redactHarnessOutput", ["title"],
    { build: () => collidingIds().slice(0, 1) },
    [scoped("item-title", "0.requirements.0.id"), scoped("item-title", "0.evidence.0.id"), scoped("item-title", "0.findings.0.fingerprint")],
    [{ path: "0.evidence.2.id" }], { source: family("redacted-id-unsalted-digest-oracle"), options: { slots: true }, expect: { distinctEvidenceIds: true, distinctRequirementIds: true, distinctFingerprints: true, linksIntact: true, linkCountsIntact: true, unkeyedDigestExposed: false, danglingResolved: false } }),
  reviewfn("family/collision-false-verification", "redaction cannot turn rejected references into verified evidence", "reviewfn.redactHarnessOutput", ["sample-private-value"],
    { build: collision }, ["sample-private-value"], [{ path: "assessments.0.status" }],
    { source: family("redaction-collision-false-verification"),
      options: { known: { sources: true, scopes: ["src/[REDACTED].ts"], receiptIds: ["check-[REDACTED]"] }, verify: { commit: "fixture-head", files: { "src/[REDACTED].ts": "export {};\n" } } },
      expect: { verifiedAnchors: 0, verifiedPaths: [], verifiedInspectedPaths: [], verifiedUninspectedScopes: [], verifiedSources: 0, verifiedReceipts: 0 } }),
  reviewfn("family/probe-ignores-abort", "does not trust a reference probe that finishes after cancellation", "reviewfn.redactHarnessOutput", ["value"],
    { build: structured }, [scoped("value", "inspectedPaths"), scoped("value", "evidence.0.code.path")], [{ path: "terminal" }],
    { source: family("reference-probe-ignores-abort"), options: { verify: { commit: "fixture-head", files: FIXTURE_FILES, abort: "first-probe" } }, expect: { verifiedAnchors: 0, verifiedPaths: [], verifiedInspectedPaths: [], verifiedUninspectedScopes: [] } }),
  // Report assembly stores `redactHarnessEvents(output.events, secrets)` as the normalized-events artifact (coordinator.ts);
  // this case runs that helper, and the assembly wiring stays a ReviewFn integration check.
  reviewfn("family/event-redaction", "redacts unexpected telemetry without granting it the event schema's exemptions", "reviewfn.redactHarnessEvents", ["fixture-credential"],
    [{ sequence: 1, at: "fixture-credential at start", type: "message", data: { text: "fixture-credential echoed" }, "fixture-credential": "extra" }],
    [scoped("fixture-credential", "0")], [{ path: "0.sequence" }, { path: "0.type" }],
    { source: family("report-assembly-event-redaction-removed") }),
  reviewfn("family/structured-evidence-reference", "only verified identity leaves can retain the fixture credential", "reviewfn.redactHarnessOutput", ["fixture"],
    { build: () => structuredClone(REDACTION) },
    [scoped("fixture", "requirements.0.statement"), scoped("fixture", "evidence.0.description"), scoped("fixture", "findings.0.title"),
      scoped("fixture", "events.0.data"), scoped("fixture", "transcript"), scoped("fixture", "error"), scoped("fixture", "uninspected.0.reason")],
    [{ path: "evidence.0.receiptId" }, { path: "evidence.0.artifactDigest" }, { path: "evidence.0.source.sourceId" }, { path: "inspectedPaths.0" }, { path: "uninspected.0.scope" }],
    { source: family("structured-evidence-reference-redaction"),
      options: { known: { sources: true, scopes: ["fixture-scope"], receiptIds: ["fixture-receipt"], artifactDigests: ["fixture-artifact"] },
        verify: { commit: "fixture-head", files: { "src/fixture.ts": "fixture();\n" } },
        // Only these verified identity leaves may keep the credential (the source test's retained list).
        leaks: { text: "fixture", allowed: ["requirements.0.sources.0.sourceId", "assessments.0.waiverReference.sourceId", "evidence.0.source.sourceId",
          "evidence.0.receiptId", "evidence.0.artifactDigest", "inspectedPaths.0", "uninspected.0.scope"] } },
      expect: { leaks: [] } }),
  reviewfn("family/symbol-locator-mismatch", "keeps known references in their typed fields and redacts unknown references and credential echoes", "reviewfn.redactHarnessOutput",
    ["diff", "test", "source", "L12", "face"], { build: knownReferences },
    [scoped("diff", "evidence.0.code.symbol"), scoped("diff", "findings.0.anchor.symbol")], [{ path: "evidence.1.code.path" }],
    { source: family("verified-code-symbol-locator-mismatch"), options: KNOWN_OPTIONS }),
  reviewfn("family/scope-echo", "keeps known references in their typed fields and redacts unknown references and credential echoes", "reviewfn.redactHarnessOutput",
    ["diff", "test", "source", "L12", "face"], { build: () => ({ ...knownReferences(), transcript: "scope echo" }) },
    [scoped("diff", "uninspected.0.reason"), scoped("missing", "inspectedPaths.2")], [{ path: "uninspected.0.scope" }, { path: "inspectedPaths.0" }, { path: "inspectedPaths.1" }],
    { source: family("verified-scope-echo-in-coverage-reason"), options: KNOWN_OPTIONS }),
  reviewfn("family/source-excerpt-echo", "keeps known references in their typed fields and redacts unknown references and credential echoes", "reviewfn.redactHarnessOutput",
    ["diff", "test", "source", "L12", "face"], { build: () => ({ ...knownReferences(), transcript: "excerpt echo" }) },
    [scoped("test", "evidence.2.source"), scoped("L12", "evidence.2.source"), scoped("unknown", "requirements.0.sources.1")],
    [{ path: "evidence.2.source.sourceId" }, { path: "evidence.3.receiptId" }, { path: "evidence.4.artifactDigest" }],
    { source: family("verified-source-excerpt-secret-echo"), options: { ...KNOWN_OPTIONS, report: ["evidence.2.source", "requirements.0.sources.0"] },
      // The excerpt is replaced by the line locator of the passage it quotes (lines 2-3), not any valid locator, in both
      // references that hold it.
      expect: { at: { "evidence.2.source": { sourceId: "source:fixture", anchor: "L2-L3" }, "requirements.0.sources.0": { sourceId: "source:fixture", anchor: "L2-L3" } } } }),

  // REV-46 isolated gate output: display redaction hides overlapping credential values. The two `gate/` cases are written
  // for the corpus from `redactDisplayText`'s documented forms (a marker inside a value, `sk-` values); no test has them.
  reviewfn("family/gate-overlapping-credentials", "retains stdout (with overlapping credentials) after daemon log confirmation", "reviewfn.redactDisplayText", [],
    ["token", "fixture-first-token", "fixture-second"].join(" "), ["fixture-first-token", "fixture-second"], ["token "],
    { source: family("gate-log-overlapping-credential-redaction"), file: ISOLATED_FILE, rev: REV46 }),
  reviewfn("gate/bearer-chain", undefined, "reviewfn.redactDisplayText", [],
    "gate diagnostics\nBearer fixture-value-Bearer fixture-trailing-value\nexit 0", ["fixture-value-Bearer", "fixture-trailing-value"], ["gate diagnostics", "exit 0"],
    { source: "reviewfn:REV-46:display-patterns", file: "reviewfn/core/src/redaction.ts", rev: REV46 }),
  reviewfn("gate/sk-credential", undefined, "reviewfn.redactDisplayText", [],
    { build: () => ["gate detail key", ["sk", "fixture-gate-value"].join("-"), "done"].join(" ") }, [["sk", "fixture-gate-value"].join("-")], ["gate detail key", "done"],
    { source: "reviewfn:REV-46:display-patterns", file: "reviewfn/core/src/redaction.ts", rev: REV46 }),

  // CLI harness transcript: the run's credential as written and under nested JSON string escaping. A functional escaping
  // check on a short transcript; the 4 MB memory and time bound stays with the adapter's own test. The adapter is
  // unchanged since reviewfn-harness-cli 0.1.3, but it runs on the dev core redactor, so the case is `intended`.
  reviewfn("cli/escaped-credential", "redacts a 4 MB escape-dense transcript with nested, overlapping credentials in bounded memory and time", "reviewfn.cliTranscript",
    [["test", '"cred"', "\\value"].join("-")],
    { build: () => {
      const credential = ["test", '"cred"', "\\value"].join("-");
      const nested = [1, 2, 3].map((depth) => Array.from({ length: depth }).reduce<string>((text) => JSON.stringify(text), credential));
      const answer = JSON.stringify({ findings: [], evidence: [], inspectedPaths: ["src/index.ts"], uninspected: [] });
      return `progress line\n${credential}${nested.join("")}\n${answer}\n`;
    } },
    ["cred", "value"], ["progress line", "inspectedPaths"],
    { source: "reviewfn:harness-cli/redaction.test.ts", file: HARNESS_FILE, rev: { repository: "21nCo/superfunctions", ref: "dev@4b023c2c2" }, expect: { terminal: "completed" } }),
];
