import type { MdfnDocument, SourceSpan } from "@mdfn/core";
import type { Node as PmNode } from "prosemirror-model";
import { mdfnSchema } from "./schema";

/**
 * Source spans for the top-level blocks of the live ProseMirror document.
 *
 * Spans are not stored in node attributes: they go stale after the first edit
 * and refreshing them would re-create the edited block's DOM (cancelling IME
 * composition). Instead the editor keeps this side table, aligned with the
 * document's top-level children and rebuilt from the controller's projection
 * after every change.
 *
 * A `null` entry is a block with no Markdown source: an empty paragraph, which
 * Markdown cannot represent. It stays in the view until text is typed into it.
 */
export interface SpanTable {
  readonly spans: readonly (SourceSpan | null)[];
  /** Index of each top-level block's node in the controller document, or -1 for blocks with no source. */
  readonly documentIndex: readonly number[];
}

export interface SpanPlan {
  /** Source span for each top-level block of the new document; undefined for blocks with no source. */
  readonly spans: readonly (SourceSpan | undefined)[];
  /** True when no block with source remains, so the whole source must be emptied. */
  readonly clearsSource: boolean;
}

/** An empty top-level paragraph that only exists in the view: Markdown cannot represent it. */
export function isUnsourcedBlock(node: PmNode): boolean {
  return node.type === mdfnSchema.nodes.paragraph && node.content.size === 0;
}

/**
 * Aligns the planned blocks with the controller document's nodes: the blocks the plan gave a
 * span are, in order, the document's nodes. Returns undefined when they do not line up.
 */
export function buildSpanTable(planned: readonly (SourceSpan | undefined)[], document: MdfnDocument): SpanTable | undefined {
  const spans: (SourceSpan | null)[] = [];
  const documentIndex: number[] = [];
  let next = 0;
  for (const span of planned) {
    if (!span) {
      spans.push(null);
      documentIndex.push(-1);
      continue;
    }
    const source = document.content[next]?.source;
    if (!source) return undefined;
    spans.push(source);
    documentIndex.push(next);
    next += 1;
  }
  return next === document.content.length ? { spans, documentIndex } : undefined;
}

/**
 * The table for a view freshly projected from the document: block i is node i.
 * Returns undefined when the projector gave a node no source span.
 */
export function projectionSpanTable(document: MdfnDocument): SpanTable | undefined {
  if (document.content.length === 0) return { spans: [null], documentIndex: [-1] };
  const spans: SourceSpan[] = [];
  for (const node of document.content) {
    if (!node.source) return undefined;
    spans.push(node.source);
  }
  return { spans, documentIndex: spans.map((_span, index) => index) };
}

const sameBlock = (a: PmNode, b: PmNode): boolean => a === b || a.eq(b);

/**
 * Works out the source span of every top-level block after an edit. Blocks
 * outside the changed region keep their span. Inside it, old and new blocks are
 * paired in order: a pair keeps the old span (dirty when the block changed),
 * extra new blocks become zero-width insertions, and extra old blocks are
 * removed by a range that a neighbouring block absorbs.
 */
/** What a transaction says about the top-level blocks, so equal-looking blocks are told apart. */
export interface BlockMapping {
  /** The block at this old index was deleted. */
  readonly deleted: (oldIndex: number) => boolean;
  /** The old block's start maps to the new block's start (nothing was inserted between). */
  readonly startsMatch: (oldIndex: number, newIndex: number) => boolean;
  /** The old block's end maps to the new block's end. */
  readonly endsMatch: (oldIndex: number, newIndex: number) => boolean;
}

const unknownMapping: BlockMapping = { deleted: () => false, startsMatch: () => true, endsMatch: () => true };

export function planSpans(before: PmNode, after: PmNode, table: SpanTable, mapping: BlockMapping = unknownMapping): SpanPlan {
  const isDeleted = mapping.deleted;
  const oldCount = before.childCount;
  const newCount = after.childCount;
  let prefix = 0;
  while (prefix < oldCount && prefix < newCount && !isDeleted(prefix) && mapping.startsMatch(prefix, prefix) && sameBlock(before.child(prefix), after.child(prefix))) prefix += 1;
  let suffix = 0;
  while (
    suffix < oldCount - prefix && suffix < newCount - prefix
    && !isDeleted(oldCount - 1 - suffix) && mapping.endsMatch(oldCount - 1 - suffix, newCount - 1 - suffix) && sameBlock(before.child(oldCount - 1 - suffix), after.child(newCount - 1 - suffix))
  ) suffix += 1;
  const oldEnd = oldCount - suffix;
  const newEnd = newCount - suffix;

  const spans: (SourceSpan | undefined)[] = new Array(newCount).fill(undefined);
  const keep = (span: SourceSpan): SourceSpan => ({ ...span, dirty: false });
  for (let index = 0; index < prefix; index += 1) {
    const span = table.spans[index];
    if (span) spans[index] = keep(span);
  }
  for (let offset = 0; offset < suffix; offset += 1) {
    const span = table.spans[oldEnd + offset];
    if (span) spans[newEnd + offset] = keep(span);
  }

  const oldSourced: number[] = [];
  for (let index = prefix; index < oldEnd; index += 1) if (table.spans[index]) oldSourced.push(index);
  const newSourced: number[] = [];
  for (let index = prefix; index < newEnd; index += 1) if (!isUnsourcedBlock(after.child(index))) newSourced.push(index);

  const previousIndex = (): number => {
    for (let index = prefix - 1; index >= 0; index -= 1) if (table.spans[index]) return index;
    return -1;
  };
  const nextIndex = (): number => {
    for (let index = oldEnd; index < oldCount; index += 1) if (table.spans[index]) return index;
    return -1;
  };

  // Old blocks the transaction deleted never survive; the rest are paired with the new blocks in order.
  let survivors = oldSourced.filter((index) => !isDeleted(index));
  // When the whole source is replaced there is nothing left to anchor on, so reuse the old spans in order.
  if (survivors.length === 0 && newSourced.length > 0 && previousIndex() < 0 && nextIndex() < 0) survivors = oldSourced;
  const paired = Math.min(survivors.length, newSourced.length);
  const pairedNew = new Map<number, number>();
  for (let pair = 0; pair < paired; pair += 1) {
    const oldIndex = survivors[pair];
    const newIndex = newSourced[pair];
    pairedNew.set(oldIndex, newIndex);
    const span = table.spans[oldIndex]!;
    const { raw: _raw, ...rest } = span;
    const changed = !before.child(oldIndex).eq(after.child(newIndex));
    const retyped = before.child(oldIndex).type !== after.child(newIndex).type
      || before.child(oldIndex).attrs.level !== after.child(newIndex).attrs.level;
    spans[newIndex] = changed ? { ...rest, dirty: true, ...(retyped ? { syntax: { ...(span.syntax ?? {}), retyped: true } } : {}) } : keep(span);
  }

  if (newSourced.length > paired) {
    let point: number;
    if (paired > 0) point = table.spans[survivors[paired - 1]]!.to;
    else {
      const previous = previousIndex();
      const next = nextIndex();
      point = previous >= 0 ? table.spans[previous]!.to : next >= 0 ? table.spans[next]!.from : 0;
    }
    for (let extra = paired; extra < newSourced.length; extra += 1) {
      spans[newSourced[extra]] = { from: point, to: point, preservation: "semantic", dirty: true };
    }
  }

  // Every old block that is not paired is removed. Each run of removed blocks is deleted together
  // with the gap before it, by the kept block in front of it (or, at the start, the one after it).
  let clearsSource = false;
  type Kept = { readonly to: number; readonly from: number; readonly holder: number };
  const keptAt = (oldIndex: number, holder: number): Kept => ({ from: table.spans[oldIndex]!.from, to: table.spans[oldIndex]!.to, holder });
  const previous = previousIndex();
  let lastKept: Kept | undefined = previous >= 0 ? keptAt(previous, previous) : undefined;
  let run: number[] = [];
  const attach = (holder: number, range: { readonly from: number; readonly to: number }): void => {
    const target = spans[holder];
    if (target) spans[holder] = { ...target, removes: [...(target.removes ?? []), range] };
  };
  const flush = (nextKept: Kept | undefined): void => {
    if (run.length === 0) return;
    const first = table.spans[run[0]]!;
    const last = table.spans[run[run.length - 1]]!;
    if (lastKept) attach(lastKept.holder, { from: lastKept.to, to: last.to });
    else if (nextKept) attach(nextKept.holder, { from: first.from, to: nextKept.from });
    else clearsSource = true;
    run = [];
  };
  for (const oldIndex of oldSourced) {
    const holder = pairedNew.get(oldIndex);
    if (holder === undefined) run.push(oldIndex);
    else {
      const kept = keptAt(oldIndex, holder);
      flush(kept);
      lastKept = kept;
    }
  }
  const next = nextIndex();
  flush(next >= 0 ? keptAt(next, newEnd + (next - oldEnd)) : undefined);
  return { spans, clearsSource };
}
