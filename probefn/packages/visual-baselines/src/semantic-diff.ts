import { redactSnapshotText } from '@probefn/storage';

export type RegressionSeverity = 'low' | 'medium' | 'high' | 'critical';
export type RegressionCategory =
  | 'missing-element'
  | 'moved-element'
  | 'layout-change'
  | 'pixel-drift';

export interface RegressionFinding {
  findingId: string;
  severity: RegressionSeverity;
  category: RegressionCategory;
  summary: string;
  evidenceReferences: string[];
  baselineKey: string;
}

export interface SemanticDiffInput {
  baselineKey: string;
  baselineLayout: {
    elements: LayoutElement[];
  };
  currentLayout: {
    elements: LayoutElement[];
  };
  baselineLayoutPath: string;
  currentLayoutPath: string;
  diffPath: string;
  currentCheckpointRedacted?: boolean;
}

interface LayoutElement {
  elementId: string;
  role: string;
  name: string;
  text: string;
  visible: boolean;
  disabled: boolean;
  bounds: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  selectorHints: {
    id?: string;
    testId?: string;
    role?: string;
    name?: string;
  };
}

export function diffSemanticLayouts(input: SemanticDiffInput): RegressionFinding[] {
  const baselineElements = filterSemanticCandidates(input.baselineLayout.elements);
  const currentElements = filterSemanticCandidates(input.currentLayout.elements);
  const protectFindings = input.currentCheckpointRedacted ||
    input.baselineLayout.elements.some(hasProtectedFields) || input.currentLayout.elements.some(hasProtectedFields);
  // Masking can collapse different controls onto one identity, so protected
  // identities never match through the shared mask. They are paired one-to-one
  // by their remaining selectors instead.
  const currentByIdentity = new Map(
    currentElements
      .filter((element) => !protectFindings || !isProtected(semanticIdentity(element)))
      .map((element) => [semanticIdentity(element), element]),
  );
  const maskedPairs = protectFindings ? pairMaskedSelectors(baselineElements, currentElements, currentByIdentity) : undefined;

  const findings: RegressionFinding[] = [];

  for (const [index, baselineElement] of baselineElements.entries()) {
    const identity = semanticIdentity(baselineElement);
    const currentElement = currentByIdentity.get(identity) ?? maskedPairs?.get(baselineElement);
    const label = describeRegressionElement(baselineElement);
    // An uncorroborated legacy value can be an opaque credential. Use only
    // structural evidence when comparison involves redacted layout data.
    const usePublicMetadata = !protectFindings || (currentElement !== undefined &&
      !isProtected(identity) && !isProtected(baselineElement.elementId) &&
      semanticIdentity(currentElement) === identity && describeRegressionElement(currentElement) === label &&
      currentElement.elementId === baselineElement.elementId);
    const segment = usePublicMetadata ? normalizeFindingSegment(identity) : `row_${index + 1}`;
    const summaryLabel = usePublicMetadata ? label : `Element ${index + 1}`;
    if (!currentElement) {
      findings.push(createMissingFinding(input, baselineElement, segment, summaryLabel, usePublicMetadata));
      continue;
    }
    const evidenceReference = usePublicMetadata
      ? `${input.currentLayoutPath}:${currentElement.elementId}`
      : input.currentLayoutPath;

    const positionShift = Math.max(
      Math.abs(baselineElement.bounds.x - currentElement.bounds.x),
      Math.abs(baselineElement.bounds.y - currentElement.bounds.y),
    );
    if (positionShift > 24) {
      findings.push({
        findingId: `rf_moved_${segment}`,
        severity: positionShift > 48 ? 'high' : 'medium',
        category: 'moved-element',
        summary: `${summaryLabel} moved by ${positionShift}px relative to the baseline.`,
        evidenceReferences: [input.diffPath, evidenceReference],
        baselineKey: input.baselineKey,
      });
    }

    const sizeDelta = Math.max(
      Math.abs(baselineElement.bounds.width - currentElement.bounds.width),
      Math.abs(baselineElement.bounds.height - currentElement.bounds.height),
    );
    if (sizeDelta > 24) {
      findings.push({
        findingId: `rf_layout_${segment}`,
        severity: sizeDelta > 48 ? 'high' : 'medium',
        category: 'layout-change',
        summary: `${summaryLabel} changed size by ${sizeDelta}px relative to the baseline.`,
        evidenceReferences: [input.diffPath, evidenceReference],
        baselineKey: input.baselineKey,
      });
    }
  }

  return dedupeFindings(findings);
}

function isProtected(value: string | undefined): boolean {
  return typeof value === 'string' && (value.toLowerCase().includes('[redacted]') || redactSnapshotText(value).redactionCount > 0);
}

function hasProtectedFields(element: LayoutElement): boolean {
  const { id, testId } = element.selectorHints ?? {};
  return [element.elementId, element.role, element.name, element.text, id, testId].some(isProtected);
}

function publicLabelIdentity(element: LayoutElement): string | undefined {
  const label = (element.name || element.text || '').trim();
  if (!label || isProtected(label) || isProtected(element.role)) return undefined;
  return JSON.stringify([element.role, label.toLowerCase()]);
}

function indexUniqueLabels(elements: LayoutElement[]): Map<string, LayoutElement | undefined> {
  return indexUniqueBy(elements, publicLabelIdentity);
}

function canPairMaskedSelector(baseline: LayoutElement, current: LayoutElement): boolean {
  const selectors = (['id', 'testId'] as const).map(key => [baseline.selectorHints[key], current.selectorHints[key]]);
  return selectors.some(pair => pair.some(value => value?.toLowerCase().includes('[redacted]'))) &&
    selectors.every(([left, right]) => !left || !right || left === right || isProtected(left) || isProtected(right));
}

function indexUniqueBy(
  elements: LayoutElement[],
  keyOf: (element: LayoutElement) => string | undefined,
): Map<string, LayoutElement | undefined> {
  const index = new Map<string, LayoutElement | undefined>();
  for (const element of elements) {
    const key = keyOf(element);
    if (key) index.set(key, index.has(key) ? undefined : element);
  }
  return index;
}

function publicTestId(element: LayoutElement): string | undefined {
  const testId = element.selectorHints.testId;
  return testId && !isProtected(testId) ? testId : undefined;
}

function stationaryIdentity({ elementId, role, bounds }: LayoutElement): string | undefined {
  // A masked name can generate this same ID for a different element in the next capture.
  if (!elementId || /^el_redacted(?:_|$)/i.test(elementId) || isProtected(elementId) || isProtected(role)) return undefined;
  return JSON.stringify([elementId, role, bounds.x, bounds.y, bounds.width, bounds.height]);
}

function canPairLegacyLabel(baseline: LayoutElement, current: LayoutElement): boolean {
  if (baseline.selectorHints.id !== current.selectorHints.id || baseline.selectorHints.testId !== current.selectorHints.testId) return false;
  const fields = (['name', 'text'] as const).filter(key => baseline[key] !== current[key]);
  return fields.length > 0 && fields.every(key =>
    baseline[key].trim() && current[key].trim().toLowerCase() === '[redacted]');
}

function pairMaskedSelectors(
  baseline: LayoutElement[],
  current: LayoutElement[],
  currentByIdentity: Map<string, LayoutElement>,
): Map<LayoutElement, LayoutElement> {
  const pairs = new Map<LayoutElement, LayoutElement>();
  const matched = new Set(baseline.map(row => currentByIdentity.get(semanticIdentity(row))));
  // An unchanged public test ID is a stronger match than a label, which can be
  // empty or shared when the primary ID is masked.
  const passes = [
    [indexUniqueBy(baseline, publicTestId), indexUniqueBy(current, publicTestId), canPairMaskedSelector],
    [indexUniqueLabels(baseline), indexUniqueLabels(current), canPairMaskedSelector],
    [indexUniqueBy(baseline, stationaryIdentity), indexUniqueBy(current, stationaryIdentity), canPairLegacyLabel],
  ] as const;
  for (const [baselineIndex, currentIndex, canPair] of passes) {
    for (const [key, row] of baselineIndex) {
      const candidate = currentIndex.get(key);
      if (row && candidate && !pairs.has(row) && !currentByIdentity.has(semanticIdentity(row)) &&
        !matched.has(candidate) && canPair(row, candidate)) {
        pairs.set(row, candidate);
        matched.add(candidate);
      }
    }
  }
  // Reserve stationary rows before falling back to document order for rows
  // that still share one protected identity.
  for (const exactBounds of [true, false]) {
    const queues = new Map<string, { rows: number[]; next: number }>();
    for (const [index, row] of current.entries()) {
      if (matched.has(row)) continue;
      for (const testId of [publicTestId(row) ?? '', null]) {
        for (const label of [publicLabelIdentity(row) ?? '', null]) {
          const key = fallbackKey(row, exactBounds, testId, label);
          const queue = queues.get(key);
          if (queue) queue.rows.push(index);
          else queues.set(key, { rows: [index], next: 0 });
        }
      }
    }
    for (const row of baseline) {
      if (pairs.has(row) || currentByIdentity.has(semanticIdentity(row))) continue;
      let first = Infinity;
      for (const [testId, label] of compatibleSelectors(row)) {
        const queue = queues.get(fallbackKey(row, exactBounds, testId, label));
        if (!queue) continue;
        // Each row leaves a queue once, so pairing stays linear for one shared mask.
        while (queue.next < queue.rows.length && matched.has(current[queue.rows[queue.next]!])) queue.next++;
        first = Math.min(first, queue.rows[queue.next] ?? Infinity);
      }
      const candidate = current[first];
      if (!candidate) continue;
      pairs.set(row, candidate);
      matched.add(candidate);
    }
  }
  return pairs;
}

// In a fallback key an empty selector means the row has no public one, and null accepts any row.
function fallbackKey(row: LayoutElement, exactBounds: boolean, testId: string | null, label: string | null): string {
  const { x, y, width, height } = row.bounds;
  return JSON.stringify([semanticIdentity(row), exactBounds ? [x, y, width, height] : null, testId, label]);
}

/** Public selectors must agree when both rows have them. The same test ID outweighs a changed label. */
function compatibleSelectors(row: LayoutElement): Array<[testId: string | null, label: string | null]> {
  const testId = publicTestId(row);
  const label = publicLabelIdentity(row);
  const labels = label ? [label, ''] : [null];
  if (!testId) return labels.map(value => [null, value]);
  return [[testId, null], ...labels.map((value): [string, string | null] => ['', value])];
}

function filterSemanticCandidates(elements: LayoutElement[]): LayoutElement[] {
  return elements.filter((element) => {
    if (!element.visible || element.disabled) {
      return false;
    }

    if (element.selectorHints.id || element.selectorHints.testId) {
      return true;
    }

    if (['button', 'link', 'textbox', 'combobox'].includes(element.role)) {
      return true;
    }

    const label = `${element.name} ${element.text}`.trim();
    return label.length > 0 && label.length <= 80;
  });
}

function semanticIdentity(element: LayoutElement): string {
  return (
    element.selectorHints.id ||
    element.selectorHints.testId ||
    `${element.role}:${(element.name || element.text).trim().toLowerCase()}`
  );
}

function createMissingFinding(
  input: SemanticDiffInput,
  element: LayoutElement,
  segment: string,
  summaryLabel: string,
  usePublicMetadata: boolean,
): RegressionFinding {
  const identity = semanticIdentity(element);
  const label = describeRegressionElement(element);
  const isPrimaryCta =
    identity.includes('primary-cta') ||
    label.toLowerCase() === 'primary cta';

  return {
    findingId: isPrimaryCta ? 'rf_missing_cta' : `rf_missing_${segment}`,
    severity: isPrimaryCta ? 'critical' : 'high',
    category: 'missing-element',
    summary: isPrimaryCta
      ? 'Primary CTA is absent in the current checkpoint but present in the baseline.'
      : `${summaryLabel} is absent in the current checkpoint but present in the baseline.`,
    evidenceReferences: [input.diffPath, usePublicMetadata ? `${input.baselineLayoutPath}:${element.elementId}` : input.baselineLayoutPath],
    baselineKey: input.baselineKey,
  };
}

function describeRegressionElement(element: LayoutElement): string {
  return (
    element.selectorHints.id ||
    element.selectorHints.testId ||
    element.name ||
    element.text ||
    element.role
  )
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (character: string) => character.toUpperCase())
    .replace(/\bCta\b/g, 'CTA');
}

function normalizeFindingSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase();
}

function dedupeFindings(findings: RegressionFinding[]): RegressionFinding[] {
  const seen = new Set<string>();
  return findings.filter((finding) => {
    const signature = `${finding.category}:${finding.summary}`;
    if (seen.has(signature)) {
      return false;
    }

    seen.add(signature);
    return true;
  });
}
