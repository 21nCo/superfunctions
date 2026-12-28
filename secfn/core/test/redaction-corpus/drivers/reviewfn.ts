import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isDeepStrictEqual } from "node:util";

import {
  createSlotIdDigest, DEFAULT_CONFIG, DEFAULT_POLICY, lensOutputSchema, redactDisplayText, redactHarnessEvents, redactHarnessOutput,
  verifyHarnessReferences, type CodeAnchor, type CommandRunner, type HarnessOutput, type KnownHarnessReferences, type NormalizedRunEvent,
  type ReviewFnConfig, type SlotHarnessInput,
} from "../../../../../reviewfn/core/src/index.js";
import { sourceReferenceChecker } from "../../../../../reviewfn/core/src/context/source-references.js";
import { CliHarnessAdapter } from "../../../../../reviewfn/harness-cli/src/adapter.js";
import { flatten, readPath, type Driver } from "../evaluate.js";

const SOURCE_CONTEXT = JSON.parse(readFileSync(new URL("../../../../../reviewfn/core/test/fixtures/rev37-source-context.json", import.meta.url), "utf8"));

/**
 * `context.options` of a ReviewFn case. `known` lists references the run recorded independently; `sources` checks
 * source references against the REV-45 source-context fixture. `verify` runs the run's own reference checks first:
 * `files` maps each path at `commit` to its content, and `abort` cancels them (`first-probe`: the first probe aborts
 * and answers yes; `pending-anchor`/`pending-path`: that probe never settles and the run aborts while it waits).
 * `slots` redacts several outputs with one shared ID digest, reports them as a list and reports how their IDs link.
 * `report` names output paths whose redacted values are reported as `details.at`. `leaks` reports every output leaf
 * (value or key) that still holds `text` outside the `allowed` paths, as `details.leaks`.
 */
export interface ReviewFnOptions {
  known?: { paths?: string[]; scopes?: string[]; receiptIds?: string[]; artifactDigests?: string[]; sources?: true };
  verify?: { commit: string; files: Record<string, string>; abort?: "first-probe" | "pending-anchor" | "pending-path" };
  slots?: true;
  report?: string[];
  leaks?: { text: string; allowed: string[] };
}

type Checks = { anchor: (anchor: CodeAnchor) => Promise<boolean>; path: (path: string) => Promise<boolean> };

/** The REV-45 anchor check: the symbol anywhere in the file, or a single cited line without a symbol. */
function referenceChecks(verify: NonNullable<ReviewFnOptions["verify"]>): { anchor: (anchor: CodeAnchor) => boolean; path: (path: string) => boolean } {
  const files = new Map(Object.entries(verify.files));
  return {
    anchor: ({ commit, path, startLine, endLine, symbol }) => commit === verify.commit && files.has(path)
      && (symbol ? files.get(path)!.includes(symbol) : startLine !== undefined && endLine === undefined),
    path: (path) => files.has(path),
  };
}

function abortingChecks(verify: NonNullable<ReviewFnOptions["verify"]>, controller: AbortController): Checks {
  const checks = referenceChecks(verify);
  if (verify.abort === "first-probe") {
    return { anchor: async () => { controller.abort(); return true; }, path: async () => { controller.abort(); return true; } };
  }
  const pending = verify.abort === "pending-anchor" ? "anchor" : verify.abort === "pending-path" ? "path" : undefined;
  const stall = () => { queueMicrotask(() => controller.abort()); return new Promise<boolean>(() => {}); };
  return {
    anchor: async (anchor) => pending === "anchor" ? stall() : checks.anchor(anchor),
    path: async (path) => pending === "path" ? stall() : checks.path(path),
  };
}

/**
 * Which references in the redacted output still pass the run's checks: a redacted spelling must never pass one.
 * `verifiedPaths` is the de-duplicated union; the inspected paths and uninspected scopes are also listed on their own,
 * so a scope that starts or stops passing shows even when an inspected path spells the same.
 */
export function verifiedDetails(output: HarnessOutput, verify: NonNullable<ReviewFnOptions["verify"]>, sources: KnownHarnessReferences["source"], receiptIds?: ReadonlySet<string>): Record<string, unknown> {
  const checks = referenceChecks(verify);
  const anchors = [...output.evidence.map((item) => item.code), ...output.findings.map((finding) => finding.anchor)].filter((anchor): anchor is CodeAnchor => Boolean(anchor));
  const references = [...output.requirements.flatMap((item) => item.sources), ...output.evidence.flatMap((item) => item.source ? [item.source] : []),
    ...output.assessments.flatMap((item) => item.waiverReference ? [item.waiverReference] : [])];
  return {
    verifiedAnchors: anchors.filter(checks.anchor).length,
    verifiedPaths: [...new Set([...output.inspectedPaths, ...output.uninspected.map((item) => item.scope)])].filter(checks.path),
    verifiedInspectedPaths: output.inspectedPaths.filter(checks.path),
    verifiedUninspectedScopes: output.uninspected.map((item) => item.scope).filter(checks.path),
    ...(sources ? { verifiedSources: references.filter((reference) => sources(reference)).length } : {}),
    ...(receiptIds ? { verifiedReceipts: output.evidence.filter((item) => item.receiptId !== undefined && receiptIds.has(item.receiptId)).length } : {}),
  };
}

async function redactOutput(raw: HarnessOutput, secrets: string[], options: ReviewFnOptions): Promise<{ value: HarnessOutput; details?: Record<string, unknown> }> {
  const source = options.known?.sources ? sourceReferenceChecker(SOURCE_CONTEXT, DEFAULT_POLICY) : undefined;
  const known: KnownHarnessReferences = {
    ...(options.known?.paths ? { paths: new Set(options.known.paths) } : {}),
    ...(options.known?.scopes ? { scopes: new Set(options.known.scopes) } : {}),
    ...(options.known?.receiptIds ? { receiptIds: new Set(options.known.receiptIds) } : {}),
    ...(options.known?.artifactDigests ? { artifactDigests: new Set(options.known.artifactDigests) } : {}),
    ...(source ? { source, sourceContent: (id: string) => SOURCE_CONTEXT.sources.find((item: { id: string }) => item.id === id)?.content } : {}),
  };
  if (!options.verify) return { value: redactHarnessOutput(raw, secrets, known) };
  const controller = new AbortController();
  const verified = await verifyHarnessReferences(raw, secrets, abortingChecks(options.verify, controller), options.verify.abort ? controller.signal : undefined);
  const value = redactHarnessOutput(raw, secrets, { ...known, ...verified });
  return { value, details: verifiedDetails(value, options.verify, source, known.receiptIds) };
}

/** Every output leaf (string value, or key) that holds `text`, by dot path, except the allowed paths. */
function leaks(value: unknown, text: string, allowed: readonly string[]): string[] {
  const found: string[] = [];
  const walk = (current: unknown, path: string[]): void => {
    if (typeof current === "string") {
      if (current.includes(text) && !allowed.includes(path.join("."))) found.push(path.join("."));
    } else if (current && typeof current === "object") {
      for (const [key, child] of Object.entries(current)) {
        if (key.includes(text)) found.push(`${[...path, key].join(".")} (key)`);
        walk(child, [...path, key]);
      }
    }
  };
  walk(value, []);
  return found;
}

/**
 * How redacted slot IDs link (REV-45): IDs stay distinct, no stored ID holds the raw ID's unkeyed SHA-256, a dangling
 * evidence reference never resolves, and another slot's reference resolves to the same redacted requirement ID.
 * `linksIntact` checks each known link by position; `linkCountsIntact` checks that no link list gained or lost a link.
 */
export function slotDetails(raw: HarnessOutput[], output: HarnessOutput[]): Record<string, unknown> {
  const rawIds = new Set(raw.flatMap((slot) => [...slot.evidence.map((item) => item.id), ...slot.requirements.map((item) => item.id), ...slot.findings.map((item) => item.fingerprint)]));
  const digests = [...rawIds].map((id) => createHash("sha256").update(JSON.stringify(id)).digest("hex"));
  const stored = JSON.stringify(output);
  const [first] = output;
  const evidenceIds = new Set(first!.evidence.map((item) => item.id));
  const dangling = raw[0]!.findings.flatMap((finding, index) => finding.evidenceIds.flatMap((id, position) => rawIds.has(id) ? [] : [first!.findings[index]!.evidenceIds[position]!]));
  const [raw0] = raw;
  // Each raw ID's redacted spelling in the first slot, by position; every link must point at its target's spelling.
  const requirementOf = new Map(raw0!.requirements.map((item, index) => [item.id, first!.requirements[index]!.id]));
  const evidenceOf = new Map(raw0!.evidence.map((item, index) => [item.id, first!.evidence[index]!.id]));
  const linked = (map: Map<string, string>, rawIds: readonly string[], ids: readonly string[]) => rawIds.every((id, index) => !map.has(id) || map.get(id) === ids[index]);
  const linksIntact = raw0!.requirements.every((item, index) => linked(requirementOf, item.dependencies, first!.requirements[index]!.dependencies))
    && raw0!.assessments.every((item, index) => requirementOf.get(item.requirementId) === first!.assessments[index]!.requirementId
      && linked(evidenceOf, item.evidenceIds, first!.assessments[index]!.evidenceIds))
    && raw0!.findings.every((item, index) => linked(requirementOf, item.requirementIds, first!.findings[index]!.requirementIds)
      && linked(evidenceOf, item.evidenceIds, first!.findings[index]!.evidenceIds));
  const linkLists = ({ requirements, assessments, findings }: HarnessOutput) => [
    requirements.map((item) => item.dependencies.length), assessments.map((item) => item.evidenceIds.length),
    findings.map((item) => item.requirementIds.length), findings.map((item) => item.evidenceIds.length),
  ];
  return {
    distinctEvidenceIds: evidenceIds.size === first!.evidence.length,
    distinctRequirementIds: new Set(first!.requirements.map((item) => item.id)).size === first!.requirements.length,
    distinctFingerprints: new Set(first!.findings.map((item) => item.fingerprint)).size === first!.findings.length,
    linksIntact,
    linkCountsIntact: isDeepStrictEqual(output.map(linkLists), raw.map(linkLists)),
    unkeyedDigestExposed: digests.some((digest) => stored.includes(digest)),
    danglingResolved: dangling.some((id) => evidenceIds.has(id)),
    ...(output.length > 1 ? { linkedAcrossSlots: output[1]!.findings[0]?.requirementIds[0] === first!.requirements[0]?.id } : {}),
  };
}

/** Facts an option asks for besides the redacted text. */
function optionDetails(value: unknown, options: ReviewFnOptions): Record<string, unknown> {
  return {
    ...(options.report ? { at: Object.fromEntries(options.report.map((path) => [path, readPath(value, path) ?? null])) } : {}),
    ...(options.leaks ? { leaks: leaks(value, options.leaks.text, options.leaks.allowed) } : {}),
  };
}

/** The CLI adapter's configuration from `reviewfn/harness-cli/test/redaction.test.ts`, with a runner that returns `stdout`. */
async function cliTranscript(stdout: string, credential: string): Promise<HarnessOutput> {
  const runner: CommandRunner = async (_command, args) => args.includes("--version")
    ? { code: 0, signal: null, stdout: "fake-cli version 1.2.3\n", stderr: "", timedOut: false, canceled: false }
    : { code: 0, signal: null, stdout, stderr: "", timedOut: false, canceled: false };
  const launch = [process.execPath, "fake-cli.mjs"];
  const config: ReviewFnConfig = {
    ...DEFAULT_CONFIG,
    harness: { adapter: "cli", version: "1", executable: "/usr/bin/env", profile: "fake", profileDefinition: { argv: [...launch], promptVia: "stdin", outputVia: "stdout-last-json", envAllowlist: [], modelReport: "none", capabilities: { structuredOutput: false, sandbox: "tree-verified-only" }, versionArgv: [...launch, "--version"] } },
    inference: { provider: "fixture", model: "fixture-model", auth: "api-key", credentialEnv: "REVIEW_AUTH" },
  };
  const input: SlotHarnessInput = {
    runId: "run", workspace: tmpdir(),
    change: { repositoryId: "repo", host: "local", targetBranch: "main", baseCommit: "a".repeat(40), headCommit: "b".repeat(40), mergeBaseCommit: "a".repeat(40), diffDigest: "c".repeat(64), changedPaths: ["src/index.ts"], capturedAt: "2026-01-01T00:00:00.000Z" },
    context: { version: 1, sources: [], selection: { candidates: [], selected: [], rule: "none" }, limits: { maxSources: 1, maxBytes: 1, maxDepth: 1 }, incompleteReasons: [], digest: "d".repeat(64) },
    policy: { ...DEFAULT_POLICY, limits: { ...DEFAULT_POLICY.limits, maxOutputBytes: 8_000_000, harnessTimeoutMs: 60_000 } },
    configuration: config, testReceipts: [], prompt: "Review the change.", outputSchema: lensOutputSchema,
  };
  const output = await new CliHarnessAdapter({ environment: { PATH: process.env.PATH, REVIEW_AUTH: credential }, runner }).run(input);
  return output as unknown as HarnessOutput;
}

/**
 * ReviewFn report redaction on dev: `reviewfn/core/src/redaction.ts` with REV-45 (typed slot evidence) and REV-46
 * (isolated gate output), and the CLI harness adapter's transcript redaction. `@superfunctions/reviewfn-core` 0.1.3
 * predates both, so every ReviewFn case is `intended` and this floor is what dev hides.
 */
export const reviewfnDriver: Driver = {
  product: "reviewfn",
  mode: "redact",
  entries: ["reviewfn.redactHarnessOutput", "reviewfn.redactHarnessEvents", "reviewfn.redactDisplayText", "reviewfn.cliTranscript"],
  implementation: "ReviewFn on dev (reviewfn/core/src/redaction.ts with REV-45 and REV-46; reviewfn/harness-cli/src/adapter.ts); unreleased after @superfunctions/reviewfn-core 0.1.3",
  available: async () => process.platform !== "win32",
  run: async (testCase, input) => {
    const secrets = testCase.context?.knownSecrets ?? [];
    const options = (testCase.context?.options ?? {}) as ReviewFnOptions;
    if (testCase.entry === "reviewfn.redactDisplayText") {
      const value = redactDisplayText(input as string);
      return { output: value, value };
    }
    if (testCase.entry === "reviewfn.redactHarnessEvents") {
      const value = redactHarnessEvents(input as NormalizedRunEvent[], secrets);
      return { output: flatten(value), value };
    }
    if (testCase.entry === "reviewfn.cliTranscript") {
      const output = await cliTranscript(input as string, secrets[0]!);
      return { output: flatten(output.transcript), value: output, details: { terminal: output.terminal } };
    }
    if (options.slots) {
      const digest = createSlotIdDigest();
      const value = (input as HarnessOutput[]).map((slot) => redactHarnessOutput(slot, secrets, {}, digest));
      return { output: flatten(value), value, details: { ...slotDetails(input as HarnessOutput[], value), ...optionDetails(value, options) } };
    }
    const { value, details } = await redactOutput(input as HarnessOutput, secrets, options);
    const all = { ...details, ...optionDetails(value, options) };
    return { output: flatten(value), value, ...(Object.keys(all).length ? { details: all } : {}) };
  },
};
