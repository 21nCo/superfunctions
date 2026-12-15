import path from 'node:path';

import type { ReportJsonDocument } from './report-json.js';

export function renderReportMarkdown(report: ReportJsonDocument): string {
  const { total, failed, interrupted, httpErrors, sinkPath, partial, outcomeUnavailable } = report.networkSummary;
  const lines = [
    '# Probefn Run Report',
    '',
    `- Session: \`${report.runMetadata.sessionId}\``,
    `- Run: \`${report.runMetadata.runId}\``,
    `- Mode: \`${report.runMetadata.mode}\``,
    report.runMetadata.target
      ? `- Target: \`${report.runMetadata.target.bundleId}\` (${report.runMetadata.target.kind})`
      : `- Browser: \`${report.runMetadata.browser}\``,
    `- Status: \`${report.runMetadata.status}\``,
    `- Artifact root: \`${report.runMetadata.artifactRoot}\``,
    `- Manifest: \`${report.artifactReferences.manifestPath}\``,
    `- Trace: \`${report.tracePath ?? 'missing'}\``,
    '',
    '## Network',
    '',
    `- Total requests: ${total ?? 'unavailable'}`,
    `- Transport and WebSocket handshake failures: ${failed}`,
    `- Requests interrupted at capture end: ${interrupted}`,
    `- HTTP responses with status 400 or more: ${httpErrors}`,
  ];
  if (outcomeUnavailable) {
    lines.push(`- ${outcomeUnavailable} request${outcomeUnavailable === 1 ? '' : 's'} with outcome unavailable.`);
  }
  if (partial) {
    lines.push('- Capture is partial. Some Chromium request records or outcomes may be missing.');
  }
  if (sinkPath) {
    const relativePath = path.posix.relative(report.runMetadata.artifactRoot, sinkPath);
    const href = relativePath.split('/').map(encodeURIComponent).join('/');
    lines.push(`- [Network event log](<${href}>)`);
  }
  lines.push(
    '',
    '## Hypotheses',
    '',
  );

  if (report.hypotheses.length === 0) {
    lines.push(`- Unresolved: ${report.unresolvedReason ?? 'No root-cause hypothesis was generated.'}`);
  } else {
    for (const hypothesis of report.hypotheses) {
      lines.push(`- ${hypothesis.statement} (confidence ${hypothesis.confidence.toFixed(2)})`);
      lines.push(`  evidence events: ${hypothesis.evidenceEventIds.map((eventId: string) => `\`${eventId}\``).join(', ')}`);
      lines.push(`  artifact paths: ${hypothesis.evidenceArtifactPaths.map((artifactPath: string) => `\`${artifactPath}\``).join(', ')}`);
    }
  }

  lines.push('', '## Findings', '');
  if (report.findings.length === 0) {
    lines.push('- None.');
  } else {
    for (const finding of report.findings) {
      lines.push(`- [${finding.severity}] ${finding.summary}`);
    }
  }

  lines.push('', '## Regressions', '');
  if (report.regressions.length === 0) {
    lines.push('- None.');
  } else {
    for (const regression of report.regressions) {
      lines.push(`- ${regression.baselineKey}: ${regression.pixelDiffPercent.toFixed(1)}% pixel drift (\`${regression.diffPath}\`)`);
    }
  }

  lines.push('', '## Checkpoints', '');
  if (report.checkpointIndex.length === 0) {
    lines.push('- None.');
  } else {
    for (const checkpoint of report.checkpointIndex) {
      lines.push(`- \`${checkpoint.checkpointId}\` at \`${checkpoint.manifestPath}\``);
      lines.push(`  URL: \`${checkpoint.url}\``);
      lines.push(`  Viewport: \`${checkpoint.viewport.width}x${checkpoint.viewport.height}\``);
      lines.push(`  Artifacts: ${checkpoint.artifacts.map((artifact: { path: string }) => `\`${artifact.path}\``).join(', ')}`);
    }
  }

  lines.push('', '## Artifact References', '');
  lines.push(`- Manifest: \`${report.artifactReferences.manifestPath}\``);
  for (const trace of report.tracePaths ?? []) lines.push(`- Trace chunk: \`${trace}\``);
  lines.push(`- Trace: \`${report.tracePath ?? 'missing'}\``);

  for (const [label, sinkPath] of Object.entries(report.artifactReferences.eventSinks)) {
    lines.push(`- Event sink (${label}): \`${sinkPath}\``);
  }

  for (const checkpointPath of report.artifactReferences.checkpoints) {
    lines.push(`- Checkpoint manifest: \`${checkpointPath}\``);
  }

  for (const diffPath of report.artifactReferences.diffs) {
    lines.push(`- Diff summary: \`${diffPath}\``);
  }

  return `${lines.join('\n')}\n`;
}
