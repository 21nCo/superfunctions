import { createFinding, type DesignAuditBundle, type DesignFinding } from './shared.js';

export function analyzeClippingFallback(
  bundle: DesignAuditBundle,
): DesignFinding[] {
  const findings: DesignFinding[] = [];
  for (const [index, element] of (bundle.styles?.elements ?? []).entries()) {
    if (element.visible === false) {
      continue;
    }

    if (
      ((element.overflowX === 'hidden')
        && (element.textOverflow !== 'clip' || element.scrollWidth > element.clientWidth + 1))
      || ((element.overflowY === 'hidden')
        && element.scrollHeight > element.clientHeight + 1)
    ) {
      findings.push(createFinding({
        findingId: 'df_clip',
        severity: 'medium',
        category: 'clipping',
        summary: `${element.name || element.text || element.id || element.role} has clipped content in its rendered box.`,
        // Style rows have no element ID, and masked rows can share a summary.
        evidenceReferences: [`${bundle.checkpointPath}:styles.elements[${index}]`],
        unstable: bundle.unstable,
      }));
    }
  }

  return findings;
}
