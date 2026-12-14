import type { MdfnDocument, SourceSpan } from "@mdfn/core";
import type { Node as PmNode } from "prosemirror-model";
import { mdfnSchema, quotedBlocks } from "./schema";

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
 * The plan for a change the editor cannot prove maps block for block onto the source: every
 * block with source gets an unplaced, dirty span, so the whole document is serialized again
 * (the same result as rebuilding the document from the view).
 */
export function fallbackPlan(after: PmNode, hadSource: boolean): SpanPlan {
  const spans: (SourceSpan | undefined)[] = [];
  after.forEach((child) => {
    spans.push(isUnsourcedBlock(child) ? undefined : { from: -1, to: -1, preservation: "semantic", dirty: true });
  });
  return { spans, clearsSource: hadSource && spans.every((span) => !span) };
}

/** The spans of the blocks before and after the changed region, which keep their source untouched. */
function untouchedSpans(table: SpanTable, newCount: number, prefix: number, suffix: number, oldEnd: number, newEnd: number): (SourceSpan | undefined)[] {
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
  return spans;
}

/**
 * Where blocks new to a changed region start in the source: right after the block before the
 * region, or else right before the block after it. Undefined when the document has no other
 * block with source.
 */
function insertionPoint(table: SpanTable, prefix: number, oldEnd: number): number | undefined {
  for (let index = prefix - 1; index >= 0; index -= 1) {
    const span = table.spans[index];
    if (span) return span.to;
  }
  for (let index = oldEnd; index < table.spans.length; index += 1) {
    const span = table.spans[index];
    if (span) return span.from;
  }
  return undefined;
}

/**
 * Works out the source span of every top-level block after an edit, but only when the mapping
 * is exact: one changed region (a common prefix and suffix of equal blocks are untouched) whose
 * old and new blocks pair one to one, in order. A pair keeps the old span, dirty when the block
 * changed. Anything else (a block added, removed or moved between sourced and view-only) is
 * serialized as a whole document, as the editor always did before spans.
 */
export function planSpans(before: PmNode, after: PmNode, table: SpanTable): SpanPlan {
  const oldCount = before.childCount;
  const newCount = after.childCount;
  let prefix = 0;
  while (prefix < oldCount && prefix < newCount && sameBlock(before.child(prefix), after.child(prefix))) prefix += 1;
  let suffix = 0;
  while (suffix < oldCount - prefix && suffix < newCount - prefix && sameBlock(before.child(oldCount - 1 - suffix), after.child(newCount - 1 - suffix))) suffix += 1;
  const oldEnd = oldCount - suffix;
  const newEnd = newCount - suffix;

  const oldSourced: number[] = [];
  for (let index = prefix; index < oldEnd; index += 1) if (table.spans[index]) oldSourced.push(index);
  const newSourced: number[] = [];
  for (let index = prefix; index < newEnd; index += 1) if (!isUnsourcedBlock(after.child(index))) newSourced.push(index);
  const hadSource = table.spans.some(Boolean);
  // Pairs of (old index, new index) to patch in place.
  let pairs: [number, number][];
  if (oldSourced.length === newSourced.length) pairs = oldSourced.map((oldIndex, pair) => [oldIndex, newSourced[pair]]);
  else if (oldCount === newCount && Array.from({ length: oldEnd - prefix }, (_unused, offset) => prefix + offset).every((index) => table.spans[index] || isUnsourcedBlock(after.child(index)))) {
    // Same number of blocks, as before source spans: a block that became an empty paragraph is still that block.
    pairs = oldSourced.map((oldIndex) => [oldIndex, oldIndex]);
  } else if (oldSourced.length === 0 && newSourced.length > 0 && insertionPoint(table, prefix, oldEnd) !== undefined) {
    // Only view-only blocks (or none) were replaced by blocks with text: they are new in the source.
    const point = insertionPoint(table, prefix, oldEnd)!;
    const spans = untouchedSpans(table, newCount, prefix, suffix, oldEnd, newEnd);
    for (const index of newSourced) spans[index] = { from: point, to: point, preservation: "semantic", dirty: true, syntax: { retyped: true } };
    return { spans, clearsSource: false };
  } else return fallbackPlan(after, hadSource);

  const spans = untouchedSpans(table, newCount, prefix, suffix, oldEnd, newEnd);
  const keep = (span: SourceSpan): SourceSpan => ({ ...span, dirty: false });
  for (const [oldIndex, newIndex] of pairs) {
    const span = table.spans[oldIndex]!;
    const { raw: _raw, ...rest } = span;
    const changed = !before.child(oldIndex).eq(after.child(newIndex));
    const retyped = before.child(oldIndex).type !== after.child(newIndex).type
      || before.child(oldIndex).attrs.level !== after.child(newIndex).attrs.level;
    spans[newIndex] = changed ? { ...rest, dirty: true, ...(retyped ? { syntax: { ...(span.syntax ?? {}), retyped: true } } : {}) } : keep(span);
  }
  return { spans, clearsSource: false };
}

/**
 * Where each inline atom, image and link sits in its paragraph, in order: what source offsets
 * inside a paragraph depend on. Paragraphs are numbered among those with content, so view-only
 * empty paragraphs do not shift the numbering.
 */
export function inlineSignature(doc: PmNode): string {
  const parts: string[] = [];
  let block = -1;
  doc.descendants((node) => {
    if (!node.isTextblock) return true;
    if (node.content.size === 0) return false;
    block += 1;
    node.forEach((child, offset) => {
      if (child.isText) {
        const link = child.marks.find((mark) => mark.type === mdfnSchema.marks.link);
        if (link) parts.push(`${block}:link@${offset}+${child.nodeSize}:${String(link.attrs.href)}`);
      } else parts.push(`${block}:${child.type.name}@${offset}:${String(child.attrs.raw ?? child.attrs.src ?? "")}`);
    });
    return false;
  });
  return parts.join("\u0000");
}

/** The nesting of a block: container types with their children, every textblock as a leaf. */
function shapeOf(node: PmNode): string {
  if (node.isTextblock || node.isLeaf) return node.type.name;
  const parts: string[] = [];
  const children = node.type === mdfnSchema.nodes.blockquote ? quotedBlocks(node) : node.content.content;
  for (const child of children) parts.push(shapeOf(child));
  return `${node.type.name}(${parts.join(",")})`;
}

/**
 * Whether the edited view still has the structure the source parses to, apart from view-only
 * top-level empty paragraphs and the empty paragraphs of a block quote that has other content
 * (both stay in the view until text is typed into them). An empty paragraph inside a list item
 * has no Markdown, so keeping it would pair the item's other children with the wrong source blocks.
 */
export function sameShapeAsProjection(view: PmNode, projected: PmNode): boolean {
  const shapes = (doc: PmNode): string[] => {
    const result: string[] = [];
    doc.forEach((child) => { if (!isUnsourcedBlock(child)) result.push(shapeOf(child)); });
    return result;
  };
  const a = shapes(view);
  const b = shapes(projected);
  return a.length === b.length && a.every((shape, index) => shape === b[index]);
}
