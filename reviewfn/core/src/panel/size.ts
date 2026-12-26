import { types } from "node:util";

import { markdownChunks } from "./markdown.js";
import { panelMarkdownLines } from "./render.js";
import type { PanelReport } from "./types.js";

/** The largest file ReviewFn stores or reads back, and so the limit of each stored report copy on its own. */
export const PANEL_REPORT_COPY_MAX_BYTES = 32 * 1024 * 1024;

export interface CopySize {
  /** The copy's exact UTF-8 size when it fits; otherwise the bytes counted when it passed the limit. */
  readonly bytes: number;
  readonly fits: boolean;
}

export interface PanelReportSize {
  readonly json: CopySize;
  /**
   * Absent when the JSON copy does not fit. That copy holds all of the report's text, so a report whose JSON fits also
   * bounds what rendering any one Markdown line can take.
   */
  readonly markdown?: CopySize;
  readonly maxBytes: number;
  /** Whether both copies fit: the larger one decides. */
  readonly fits: boolean;
}

/** Add up `chunks`, stopping at the first that passes `maxBytes`, so an oversized copy is never built in full. */
function measure(chunks: Iterable<string>, maxBytes: number): CopySize {
  let bytes = 0;
  for (const chunk of chunks) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > maxBytes) return { bytes, fits: false };
  }
  return { bytes, fits: true };
}

const STRING_SLICE = 64 * 1024;

/** The pieces of `JSON.stringify(text)`. Escapes can make text six times longer, so long text is escaped in slices. */
function* jsonStringChunks(text: string): Generator<string> {
  yield '"';
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + STRING_SLICE, text.length);
    // Keep a surrogate pair in one slice: a lone half is escaped, a pair is not.
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    yield JSON.stringify(text.slice(start, end)).slice(1, -1);
    start = end;
  }
  yield '"';
}

const sourceOf = (value: unknown): string | undefined => typeof value === "function" ? Function.prototype.toString.call(value) : undefined;

/** Whether `prototype` is that of an object literal, in this realm or another. */
function isLiteralPrototype(prototype: object): boolean {
  const creator: unknown = Object.getOwnPropertyDescriptor(prototype, "constructor")?.value;
  return sourceOf(creator) === sourceOf(Object) && (creator as ObjectConstructor).prototype === prototype;
}

/** Whether JSON.stringify would call a `toJSON` method of `value`, or run a getter or a proxy to look for a member. */
function hasJsonHook(value: object): boolean {
  let hook: PropertyDescriptor | undefined;
  for (let owner: object | null = value; owner !== null; owner = Object.getPrototypeOf(owner)) {
    // A proxy in the prototype chain can synthesize the hook, the next prototype or an array's missing item.
    if (types.isProxy(owner)) return true;
    hook ??= Object.getOwnPropertyDescriptor(owner, "toJSON");
  }
  return hook !== undefined && (!("value" in hook) || typeof hook.value === "function");
}

/** Whether `value` is an array, or an object literal of any realm, without a hook. Its members are checked as they are read. */
function isPlainObject(value: object): boolean {
  if (types.isProxy(value)) return false;
  const { isRawJSON } = JSON as { isRawJSON?: (value: unknown) => boolean };
  if (types.isBoxedPrimitive(value) || isRawJSON?.(value) || hasJsonHook(value)) return false;
  if (Array.isArray(value)) return true;
  const prototype: object | null = Object.getPrototypeOf(value);
  return prototype === null || isLiteralPrototype(prototype);
}

/**
 * Refuse a value that JSON.stringify would convert or drop: the JSON copy would not hold what the Markdown copy renders,
 * and its size would not bound the text to render.
 */
function assertPlain(plain: boolean): void {
  if (!plain) throw new TypeError("A panel report must be plain JSON data to be measured.");
}

/** Read an own member without running a getter. A hole in an array reads as undefined. */
function ownMember(value: object, key: string | number): unknown {
  const member = Object.getOwnPropertyDescriptor(value, key);
  assertPlain(member ? member.enumerable === true && "value" in member : !(key in value));
  return member?.value;
}

/** Whether `value`, apart from its members, is plain inside the objects in `parents`: one that contains itself is refused. */
function isPlain(value: unknown, parents: ReadonlySet<object>): boolean {
  return typeof value === "object" && value !== null ? !parents.has(value) && isPlainObject(value) : !["function", "symbol", "bigint"].includes(typeof value);
}

/**
 * The pieces of `JSON.stringify(value, null, 2)` for a `value` the caller has checked. Each member is read only when the
 * pieces before it have been taken, and checked before any piece for it; its own keys are listed only after its name has
 * been taken. `parents` holds the objects around `value`.
 */
function* jsonChunks(value: unknown, indent = "\n", parents = new Set<object>()): Generator<string> {
  if (typeof value === "string") {
    yield* jsonStringChunks(value);
    return;
  }
  if (typeof value !== "object" || value === null) {
    yield JSON.stringify(value);
    return;
  }
  parents.add(value);
  const inner = `${indent}  `;
  const isArray = Array.isArray(value);
  const keys = isArray ? undefined : Object.keys(value);
  // JSON.stringify drops a member that is not enumerable.
  assertPlain(!keys || Object.getOwnPropertyNames(value).length === keys.length);
  const length = isArray ? value.length : keys!.length;
  let empty = true;
  yield isArray ? "[" : "{";
  for (let index = 0; index < length; index++) {
    const key = keys ? keys[index] : index;
    const member = ownMember(value, key);
    assertPlain(isPlain(member, parents));
    if (member === undefined && !isArray) continue;
    yield empty ? inner : `,${inner}`;
    empty = false;
    if (!isArray) {
      yield* jsonStringChunks(String(key));
      yield ": ";
    }
    yield* jsonChunks(member ?? null, inner, parents);
  }
  parents.delete(value);
  if (!empty) yield indent;
  yield isArray ? "]" : "}";
}

/** The JSON report copy: indented, with a final newline. */
function* panelReportJsonChunks(report: PanelReport): Generator<string> {
  assertPlain(isPlain(report, new Set()));
  yield* jsonChunks(report);
  yield "\n";
}

/**
 * Measure both stored copies of `report` as they are written, including escapes, indentation and the metadata every
 * report has, against one limit. The Markdown and JSON copies escape different characters and Markdown repeats cited
 * evidence, so neither size can be derived from the other. Throws a TypeError for a report that is not plain JSON data.
 */
export function measurePanelReport(report: PanelReport, maxBytes: number = PANEL_REPORT_COPY_MAX_BYTES): PanelReportSize {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > PANEL_REPORT_COPY_MAX_BYTES) throw new RangeError(`The report copy limit must be a whole number of bytes from 1 to ${PANEL_REPORT_COPY_MAX_BYTES}.`);
  const json = measure(panelReportJsonChunks(report), maxBytes);
  if (!json.fits) return { json, maxBytes, fits: false };
  const markdown = measure(markdownChunks(panelMarkdownLines(report)), maxBytes);
  return { json, markdown, maxBytes, fits: markdown.fits };
}
