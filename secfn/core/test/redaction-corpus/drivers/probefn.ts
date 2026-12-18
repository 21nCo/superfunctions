import { mkdtemp, readFile, rm } from "node:fs/promises";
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

/** Writes one checkpoint through the dev checkpoint writer and reads back every persisted text artifact. */
async function checkpoint(input: CheckpointInput): Promise<{ value: Record<string, unknown>; output: string }> {
  const repoRoot = await mkdtemp(path.join(tmpdir(), "secfn-corpus-probefn-"));
  try {
    const artifactStore = new ArtifactStore({ repoRoot, artifactRoot: ".artifacts" });
    const result = await createCheckpoint({
      repoRoot, artifactStore, sessionId: "sess_corpus", runId: "run_corpus", browser: "chromium", name: "corpus",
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
    const paths = artifactStore.getCheckpointPaths("run_corpus", "corpus");
    const read = async (relative: string) => readFile(path.join(repoRoot, relative), "utf8");
    const files = { dom: await read(paths.domPath), accessibility: await read(paths.axPath), layout: await read(paths.layoutPath), manifest: await read(result.manifestPath) };
    // What a reader of the persisted files sees: every string in them, decoded from JSON.
    const value = Object.fromEntries(Object.entries(files).map(([name, text]) => [name, JSON.parse(text)]));
    return { value, output: flatten(value) };
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
}

/**
 * ProbeFn on dev. `probefn.redactSensitiveData` is `@probefn/storage`'s redactor, unchanged since `probefn-cli` 0.1.0
 * bundled it; it reports its redaction count and paths. `probefn.createCheckpoint` is the dev checkpoint writer, which
 * persists DOM, accessibility and layout snapshots as captured. `probefn.diffSemanticLayouts` is the dev visual-baseline
 * comparator; it reports its finding IDs.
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
    return { output: flatten(findings), value: findings, details: { findingIds: findings.map((finding) => finding.findingId) } };
  },
};
