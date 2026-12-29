interface PositionedElement {
  bounds: { x: number; y: number; width: number; height: number };
}

const MAX_DISTANCE_CANDIDATES = 50_000;

/** Pair each row at most once, including rows whose public identities coincide. */
export function pairElementsByBounds<Left extends PositionedElement, Right extends PositionedElement>(
  left: readonly Left[],
  right: readonly Right[],
  leftIdentity: (element: Left) => string,
  rightIdentity: (element: Right) => string,
): Map<Left, Right> {
  const pairs = new Map<Left, Right>();
  const rightGroups = groupRows(right, rightIdentity);
  for (const [identity, leftGroup] of groupRows(left, leftIdentity)) {
    const rightGroup = rightGroups.get(identity);
    if (!rightGroup) continue;

    // Match identical geometry first. A removed row must not take a later
    // survivor's exact match, even when both used the same redacted selector.
    const byBounds = groupRows([...rightGroup].reverse(), ({ bounds }) =>
      boundsKey(bounds));
    const remainingLeft: Left[] = [];
    const remainingRight = new Set(rightGroup);
    for (const row of leftGroup) {
      const exact = byBounds.get(boundsKey(row.bounds))?.pop();
      if (exact) {
        pairs.set(row, exact);
        remainingRight.delete(exact);
      } else remainingLeft.push(row);
    }
    pairNearest(remainingLeft, remainingRight, pairs);
  }
  return pairs;
}

function groupRows<Row>(rows: readonly Row[], identity: (row: Row) => string): Map<string, Row[]> {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const key = identity(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

function boundsKey({ x, y, width, height }: PositionedElement['bounds']): string {
  return `${x},${y},${width},${height}`;
}

function comparePosition(a: PositionedElement, b: PositionedElement): number {
  return a.bounds.y - b.bounds.y || a.bounds.x - b.bounds.x;
}

function pairNearest<Left extends PositionedElement, Right extends PositionedElement>(
  left: readonly Left[], right: Set<Right>, pairs: Map<Left, Right>,
): void {
  if (left.length * right.size > MAX_DISTANCE_CANDIDATES) {
    // Large groups follow visual order after exact matches. Stable sorting
    // keeps document order when origins coincide.
    const fromRows = [...left].sort(comparePosition);
    const toRows = [...right].sort(comparePosition);
    const count = Math.min(fromRows.length, toRows.length);
    for (let index = 0; index < count; index++) {
      pairs.set(fromRows[index]!, toRows[index]!);
    }
    return;
  }

  const candidates: Array<{ from: Left; to: Right; distance: number }> = [];
  for (const from of left) {
    const { x, y, width, height } = from.bounds;
    for (const to of right) {
      const bounds = to.bounds;
      candidates.push({ from, to, distance: Math.abs(x - bounds.x) + Math.abs(y - bounds.y)
        + Math.abs(width - bounds.width) + Math.abs(height - bounds.height) });
    }
  }
  // Stable sorting breaks equal distances by left, then right document order.
  candidates.sort((a, b) => a.distance - b.distance);
  let remaining = Math.min(left.length, right.size);
  for (const { from, to } of candidates) {
    if (pairs.has(from) || !right.delete(to)) continue;
    pairs.set(from, to);
    if (--remaining === 0) break;
  }
}
