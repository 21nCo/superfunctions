import type { CodeAnchor, Evidence } from "../types.js";
import { code, escape, joinMarkdownLines } from "./markdown.js";
import { slotCollapseTargets } from "./slot-identity.js";
import { PANEL_CANCELED_REASON, type PanelFinding, type PanelFindingSeverity, type PanelReport, type PanelSlot, type SlotRun } from "./types.js";

const SEVERITIES: readonly PanelFindingSeverity[] = ["critical", "high", "medium", "low"];
const SEVERITY_TITLES: Readonly<Record<PanelFindingSeverity, string>> = { critical: "Critical (P0)", high: "High (P1)", medium: "Medium (P2)", low: "Low (P3)" };
const ON_BASE_LABELS = { present: "also present on base", absent: "new in this change", not_checked: "not checked against base" } as const;
/** Findings without a code anchor are listed after every file. */
const NO_FILE = "Not anchored to a file";

/** Whether `value` is a panel report document (by its `kind`), as opposed to a 0.1 review report. */
export function isPanelReport(value: unknown): value is PanelReport {
  return typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "reviewfn-panel";
}

/** Whether the panel run that produced `report` was canceled; such a report records the cancellation as a coverage reason. */
export function panelReportCanceled(report: Pick<PanelReport, "coverageReasons">): boolean {
  return report.coverageReasons.includes(PANEL_CANCELED_REASON);
}

/**
 * Why a slot run ended as it did, for the slot table: the void reasons of a `void` run, and for a `collapsed` run the
 * earlier completed slot in its stage whose identity it shares. Other terminals carry no recorded reason.
 */
function slotRunReason(run: SlotRun, report: PanelReport, targets: Map<string, string>): string {
  if (run.terminal === "void") return `void: ${run.voidReasons.join(", ")}`;
  if (run.terminal !== "collapsed") return "";
  const counted = report.slotRuns.find(other => other.terminal === "completed" && other.slotId !== run.slotId && other.slotId === targets.get(run.slotId));
  return counted ? `collapsed: same identity as ${counted.slotId}, which counts toward quorum` : "collapsed: same identity as an earlier completed slot";
}

function anchorText(anchor: CodeAnchor): string {
  const line = anchor.startLine === undefined ? anchor.symbol ?? "unknown" : anchor.endLine !== undefined && anchor.endLine !== anchor.startLine ? `${anchor.startLine}-${anchor.endLine}` : String(anchor.startLine);
  return `${code(`${anchor.path}:${line}`)} at ${code(anchor.commit)}`;
}

function verificationText(finding: PanelFinding): string {
  const verification = finding.verification;
  if (!verification) return "unverified";
  const evidence = verification.evidenceIds.length ? `; evidence ${verification.evidenceIds.map(escape).join(", ")}` : "";
  return `${verification.verdict} by ${escape(verification.slotId)}: ${escape(verification.reason)}${evidence}`;
}

function originsText(finding: PanelFinding): string {
  return finding.origins.map(origin => `${escape(origin.slotId)} (${escape(origin.lens)} lens)`).join(", ");
}

/** Where a piece of evidence points: its code anchor, source anchor, test receipt or artifact digest. */
function evidenceLocation(evidence: Evidence): string {
  const location = evidence.code ? anchorText(evidence.code)
    : evidence.source ? `source ${escape(`${evidence.source.sourceId}#${evidence.source.anchor}`)}`
    : evidence.receiptId ? `receipt ${escape(evidence.receiptId)}`
    : evidence.artifactDigest ? `artifact ${code(evidence.artifactDigest)}` : "no location recorded";
  return evidence.sourceExclusionReason ? `${location}; source exclusion: ${escape(evidence.sourceExclusionReason)}` : location;
}

/** One line per item, and a blank line for a hole in the array. */
function* itemLines<T>(items: readonly T[], line: (item: T) => string): Generator<string> {
  for (let index = 0; index < items.length; index++) yield index in items ? line(items[index]) : "";
}

/**
 * One nested line per cited evidence ID (a finding's own, or its verification's, which backs the verdict and the
 * on-base label), resolved against the report's evidence, so an unanchored finding can still be located.
 */
function evidenceLines(ids: string[], evidence: Map<string, Evidence>): Generator<string> {
  return itemLines(ids, id => {
    const item = evidence.get(id);
    return item ? `    - ${escape(id)} (${item.kind}): ${escape(item.description)}; ${evidenceLocation(item)}` : `    - ${escape(id)}: not in this report's evidence`;
  });
}

function* findingLines(finding: PanelFinding, evidence: Map<string, Evidence>): Generator<string> {
  const onBase = ON_BASE_LABELS[finding.verification?.onBase ?? "not_checked"];
  yield `- **${escape(finding.title)}** (${escape(finding.category)}; ${onBase})`;
  yield `  - Origins: ${originsText(finding)}`;
  yield `  - Verification: ${verificationText(finding)}`;
  // Evidence the finding cites itself is expanded once, under its Evidence line.
  yield* evidenceLines((finding.verification?.evidenceIds ?? []).filter(id => !finding.evidenceIds.includes(id)), evidence);
  yield `  - Trigger: ${escape(finding.trigger)}`;
  yield `  - Impact: ${escape(finding.impact)}`;
  yield `  - Fix: ${escape(finding.direction)}`;
  yield `  - Evidence: ${finding.evidenceIds.map(escape).join(", ") || "none"}; ${escape(finding.basis)}`;
  yield* evidenceLines(finding.evidenceIds, evidence);
  if (finding.anchor) yield `  - Anchor: ${anchorText(finding.anchor)}`;
}

/** Group `findings` by severity (critical first), then by file in code-point order, findings without a file last. */
function* groupedFindings(findings: PanelFinding[], evidence: Map<string, Evidence>): Generator<string> {
  for (const severity of SEVERITIES) {
    const matching = findings.filter(finding => finding.severity === severity);
    if (!matching.length) continue;
    yield* [`### ${SEVERITY_TITLES[severity]}`, ""];
    // `undefined` keys findings without an anchor, so no anchored path can be mistaken for them.
    const files = new Map<string | undefined, PanelFinding[]>();
    for (const finding of matching) files.set(finding.anchor?.path, [...(files.get(finding.anchor?.path) ?? []), finding]);
    const ordered: Array<string | undefined> = [...files.keys()].filter((file): file is string => file !== undefined).sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
    if (files.has(undefined)) ordered.push(undefined);
    for (const file of ordered) {
      yield* [`#### ${file === undefined ? NO_FILE : code(file)}`, ""];
      for (const finding of files.get(file)!) yield* findingLines(finding, evidence);
      yield "";
    }
  }
}

function* setAsideLines(finding: PanelFinding, evidence: Map<string, Evidence>): Generator<string> {
  const reference = finding.suppressionReference;
  yield `- **${escape(finding.title)}** (${finding.severity}; ${finding.disposition})`;
  yield `  - Reason: ${escape(finding.dispositionReason ?? "no reason recorded")}`;
  yield `  - Origins: ${originsText(finding)}`;
  yield `  - Verification: ${verificationText(finding)}`;
  yield* evidenceLines(finding.verification?.evidenceIds ?? [], evidence);
  if (reference) yield `  - Suppressed by: ${escape(`${reference.sourceId}#${reference.anchor}`)}`;
  if (finding.anchor) yield `  - Anchor: ${anchorText(finding.anchor)}`;
}

/**
 * Render a panel report as Markdown: the run summary, every slot's terminal state with void and collapse reasons, the
 * requirements summary, reported findings grouped by severity then file (each with its origins, verification verdict,
 * on-base label and the location of every piece of evidence it or its verification cites), and dropped and suppressed findings with their
 * reasons in a collapsed section. Advisory only.
 * Every free-text field, including harness-supplied categories, passes through `escape` or `code`; schema enums (stage,
 * terminal, severity, disposition, verdicts and coverage) are shown as-is, so callers render only reports that
 * pass `panelStructureIssues` or come from the coordinator.
 */
export function renderPanelMarkdownReport(report: PanelReport): string {
  return joinMarkdownLines(panelMarkdownLines(report));
}

/** The lines of `renderPanelMarkdownReport`, one at a time, so a report can be measured without building the whole copy. */
export function* panelMarkdownLines(report: PanelReport): Generator<string> {
  const slots = new Map(report.slots.map(slot => [slot.id, slot]));
  const runs = new Map(report.slotRuns.map(run => [run.slotId, run]));
  // The collapse targets of every counting run, in policy order, once per report.
  const targets = slotCollapseTargets(report.slots.flatMap(slot => { const run = runs.get(slot.id); return run && ["completed", "collapsed"].includes(run.terminal) ? [{ ...run, stage: slot.stage }] : []; }));
  const reported = report.findings.filter(finding => finding.disposition === "reported");
  const setAside = report.findings.filter(finding => finding.disposition !== "reported");
  const evidence = new Map(report.evidence.map(item => [item.id, item]));
  const count = (disposition: PanelFinding["disposition"]) => report.findings.filter(finding => finding.disposition === disposition).length;
  yield* [
    "# ReviewFn panel report",
    "",
    `- Run: ${code(report.runId)}`,
    `- Reviewed head: ${code(report.change.headCommit)}`,
    `- Base: ${code(report.change.baseCommit)} (merge base ${code(report.change.mergeBaseCommit)})`,
    ...(report.changeDetail?.since ? [`- Incremental since: ${code(report.changeDetail.since)}`] : []),
    `- Coverage: **${report.coverage}**`,
    `- Verdict: **${report.verdict ?? "no valid assessment"}** (advisory)`,
    `- Findings: ${count("reported")} reported, ${count("dropped")} dropped, ${count("suppressed")} suppressed`,
    `- Panel policy: ${code(report.panelPolicyDigest)}`,
    "",
  ];
  if (report.coverageReasons.length) {
    yield* ["## Coverage limits", ""];
    yield* itemLines(report.coverageReasons, reason => `- ${escape(reason)}`);
    yield "";
  }
  yield* ["## Slots", "", "| Slot | Stage | Lens | Harness | Model | Terminal | Reason |", "| --- | --- | --- | --- | --- | --- | --- |"];
  for (const slot of report.slots) {
    const run = runs.get(slot.id);
    const harness = run ? `${run.identity.harnessAdapter} ${run.identity.harnessVersion}` : `${slot.harness.adapter} ${slot.harness.version}`;
    const unverified = run?.identity.modelVerified === false ? " (unverified)" : "";
    const model = run ? `${run.identity.provider}/${run.identity.model}${unverified}` : `${slot.inference.provider}/${slot.inference.model}`;
    const reason = run ? [slotRunReason(run, report, targets), ...(run.limitations?.length ? [`limitations: ${run.limitations.join(", ")}`] : [])].filter(Boolean).join("; ") : "";
    yield `| ${escape(slot.id)} | ${slot.stage} | ${escape(slot.lens)} | ${escape(harness)} | ${escape(model)} | ${run?.terminal ?? "not run"} | ${escape(reason)} |`;
  }
  yield "";
  const requirements = report.requirementsReport;
  if (requirements) {
    yield* ["## Requirements", "", `Requirements slot execution **${requirements.execution}**, coverage **${requirements.coverage}**.`, ""];
    if (requirements.requirements.length) {
      yield* ["| Requirement | Assessment | Evidence / gap |", "| --- | --- | --- |"];
      for (const requirement of requirements.requirements) {
        const assessment = requirements.assessments.find(item => item.requirementId === requirement.id);
        const detail = assessment ? [...assessment.evidenceIds, ...assessment.gaps.map(gap => `gap: ${gap}`)].join("; ") : "missing assessment";
        yield `| ${escape(`${requirement.id}: ${requirement.statement}`)} | ${assessment?.status ?? "missing"} | ${escape(detail)} |`;
      }
      yield "";
    } else yield* ["No requirements were extracted.", ""];
  }
  yield* ["## Findings", ""];
  if (!reported.length) yield* ["No findings were reported.", ""];
  else yield* groupedFindings(reported, evidence);
  if (setAside.length) {
    yield* ["## Dropped and suppressed findings", "", "<details>", `<summary>${setAside.length} finding(s) set aside, with reasons</summary>`, ""];
    for (const finding of setAside) yield* setAsideLines(finding, evidence);
    yield* ["", "</details>", ""];
  }
  yield* ["## Verification", ""];
  if (!report.gateReceipts.length) yield "No tests were run.";
  else for (const receipt of report.gateReceipts) yield `- ${escape(receipt.command.join(" "))}: ${receipt.exitCode === 0 && !receipt.timedOut && !receipt.canceled ? "passed" : "did not pass"} in ${receipt.runtimeMs} ms (receipt ${escape(receipt.id)})`;
  yield* ["", "_Advisory ReviewFn panel output; it cannot merge or push code._", ""];
}
