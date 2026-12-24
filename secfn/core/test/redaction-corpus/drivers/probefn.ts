import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { isProbefnError } from "../../../../../probefn/packages/contracts/src/errors.js";
import { createCheckpoint } from "../../../../../probefn/packages/core/src/checkpoints.js";
import { ArtifactStore } from "../../../../../probefn/packages/storage/src/artifact-store.js";
import { redactSensitiveData } from "../../../../../probefn/packages/storage/src/redaction.js";
import { diffSemanticLayouts, type SemanticDiffInput } from "../../../../../probefn/packages/visual-baselines/src/semantic-diff.js";
import { flatten, type Driver } from "../evaluate.js";

/** A `probefn.createCheckpoint` input: the three snapshots a capture source returns. */
export interface CheckpointInput {
  dom: unknown;
  accessibility: unknown;
  layout: unknown;
}

/** A `probefn.diffSemanticLayouts` input: the baseline and current layout elements. */
export interface ComparatorInput {
  baseline: SemanticDiffInput["baselineLayout"]["elements"];
  current: SemanticDiffInput["currentLayout"]["elements"];
}

const ARTIFACT_ROOT = ".artifacts";
const RUN_ID = "run_corpus";
const CHECKPOINT = "corpus";

/** Writes one checkpoint through the dev checkpoint writer and reads back every persisted text artifact. */
export async function checkpoint(input: CheckpointInput, write = writeCheckpoint): Promise<{ value?: Record<string, unknown>; output: string; details: Record<string, unknown> }> {
  const repoRoot = await mkdtemp(path.join(tmpdir(), "secfn-corpus-probefn-"));
  try {
    return await write(repoRoot, input);
  } catch (error) {
    // A rejected capture is reported with its code and retryability. A reader sees the public error (its details
    // included) and any file the writer left behind before cleanup.
    if (!isProbefnError(error)) throw error;
    const leftover = await leftoverFiles(repoRoot);
    return { output: [flatten({ code: error.code, message: error.message, details: error.details }), ...leftover].join("\n"), details: { error: error.code, retryable: error.retryable } };
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
}

/**
 * The text of every file under the checkpoint's repository root except the published screenshot: a rejected write can
 * leave a snapshot under a staged or temporary name (`.probefn-tmp-*`, `dom.json.tmp-<uuid>`), not only as `*.json`.
 */
async function leftoverFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const screenshot = path.join(root, new ArtifactStore({ repoRoot: root, artifactRoot: ARTIFACT_ROOT }).getCheckpointPaths(RUN_ID, CHECKPOINT).screenshotPath);
  const files = entries.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name)).filter((file) => file !== screenshot);
  return Promise.all(files.map((file) => readFile(file, "utf8")));
}

async function writeCheckpoint(repoRoot: string, input: CheckpointInput): Promise<{ value: Record<string, unknown>; output: string; details: Record<string, unknown> }> {
  const artifactStore = new ArtifactStore({ repoRoot, artifactRoot: ARTIFACT_ROOT });
  const result = await createCheckpoint({
    repoRoot, artifactStore, sessionId: "sess_corpus", runId: RUN_ID, browser: "chromium", name: CHECKPOINT,
    delta: { newConsoleErrors: 0, newPageErrors: 0, newNetworkFailures: 0 },
    source: {
      url: () => "http://127.0.0.1:4173/",
      viewportSize: () => ({ width: 1440, height: 900 }),
      screenshot: async () => Buffer.from("png"),
      domSnapshot: async () => input.dom,
      accessibilitySnapshot: async () => input.accessibility,
      layoutSnapshot: async () => input.layout,
    },
    now: () => "2026-01-01T00:00:00Z",
  });
  const paths = artifactStore.getCheckpointPaths(RUN_ID, CHECKPOINT);
  const read = async (relative: string) => readFile(path.join(repoRoot, relative), "utf8");
  const files = { dom: await read(paths.domPath), accessibility: await read(paths.axPath), layout: await read(paths.layoutPath), manifest: await read(result.manifestPath) };
  // What a reader of the persisted files sees: every string in them, decoded from JSON.
  const value = Object.fromEntries(Object.entries(files).map(([name, text]) => [name, JSON.parse(text)]));
  // The manifest's redaction count, which the dev writer does not record yet.
  return { value, output: flatten(value), details: { redactionCount: (value.manifest as { redactionCount?: number }).redactionCount ?? null } };
}

/**
 * ProbeFn on dev. `probefn.redactSensitiveData` is `@probefn/storage`'s redactor, unchanged since `probefn-cli` 0.1.0
 * bundled it; it reports its redaction count and paths. `probefn.createCheckpoint` is the dev checkpoint writer, which
 * persists DOM, accessibility and layout snapshots as captured; it reports the manifest's redaction count, or a
 * rejection's code and retryability. The checkpoint cases hand the writer the snapshots a capture source returns, so
 * capture-path behavior (live-value sampling, iframe retries) stays with ProbeFn's own checks. `probefn.diffSemanticLayouts`
 * is the dev visual-baseline comparator; it reports each finding's ID, severity and category, and which
 * elements its evidence cites.
 */
export const probefnDriver: Driver = {
  product: "probefn",
  mode: "redact",
  entries: ["probefn.redactSensitiveData", "probefn.createCheckpoint", "probefn.diffSemanticLayouts"],
  implementation: "ProbeFn on dev: @probefn/storage redaction (bundled in probefn-cli 0.1.0), core checkpoint writer, visual-baselines semantic diff",
  available: async () => true,
  run: async (testCase, input) => {
    if (testCase.entry === "probefn.redactSensitiveData") {
      try {
        const result = redactSensitiveData(input);
        return { output: flatten(result.value), value: result.value, details: { redactionCount: result.redactionCount, redactedPaths: result.redactedPaths } };
      } catch (error) {
        if (!isProbefnError(error)) throw error;
        return { output: flatten({ code: error.code, message: error.message, details: error.details }), details: { error: error.code, retryable: error.retryable } };
      }
    }
    if (testCase.entry === "probefn.createCheckpoint") return checkpoint(input as CheckpointInput);
    const { baseline, current } = input as ComparatorInput;
    const findings = diffSemanticLayouts({
      baselineKey: "corpus", baselineLayout: { elements: baseline }, currentLayout: { elements: current },
      baselineLayoutPath: "baseline/layout.json", currentLayoutPath: "current/layout.json", diffPath: "diff.png",
    });
    const reported = findings.map(({ findingId, severity, category }) => ({ findingId, severity, category }));
    const evidence = findings.map(({ category, evidenceReferences }) => ({ category, evidenceReferences }));
    return { output: flatten(findings), value: findings, details: { findings: reported, evidence, findingCount: reported.length, distinctFindingIds: new Set(reported.map((finding) => finding.findingId)).size === reported.length } };
  },
};
