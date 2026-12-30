import { types } from 'node:util';
import {
  applyRedactions, isSensitiveDataKey, redactSnapshotText, snapshotTextRedactions, type RedactionRange,
} from '@probefn/storage';

import { mergeRedactions, type CheckpointTextCredential, type RedactedText } from './checkpoint-html.js';
import { compileEscapedCheckpointPattern, compileLiteralCheckpointPattern } from './checkpoint-long-pattern.js';

const REDACTED = '[REDACTED]';
const { isRawJSON } = JSON as typeof JSON & { isRawJSON?: (value: unknown) => boolean };

// DOM and AX wrappers and the layout and styles shapes produced by page-model.ts.
export const CHECKPOINT_SNAPSHOT_SCHEMA_KEYS: ReadonlySet<string> = new Set([
  'html', 'snapshot',
  'url', 'viewport', 'document', 'elements', 'root', 'body',
  'elementId', 'role', 'name', 'text', 'visible', 'disabled', 'bounds', 'selectorHints', 'id', 'testId',
  'x', 'y', 'width', 'height', 'scrollWidth', 'scrollHeight', 'clientWidth', 'clientHeight',
  'fontFamily', 'color', 'backgroundColor', 'outlineStyle', 'outlineWidth', 'outlineColor',
  'boxShadow', 'borderColor', 'borderWidth', 'fontSize', 'lineHeight', 'whiteSpace',
  'overflowX', 'overflowY', 'textOverflow', 'focusable', 'focusIndicatorVisible',
]);

type SnapshotRedactor = (
  text: string, key: string, parent: Record<string, unknown>,
) => RedactedText & { replaceElementId?: true };
type ValueRedactor = (text: string, allowShort?: boolean) => RedactedText;

export function serializeCheckpointSnapshot(
  snapshot: unknown,
  redactText: SnapshotRedactor,
  redactSensitiveKeys = false,
  redactPropertyName: (key: string) => RedactedText = redactSnapshotText,
): { contents: string; redactionCount: number } {
  let redactionCount = 0;
  let elementIds = 0;
  const replacedElementIds = new Set<number>();
  const json = JSON.stringify(snapshot, function (this: Record<string, unknown>, key, value: unknown) {
    // Fixed schema keys are public even if a captured value happens to match one.
    const redactKey = CHECKPOINT_SNAPSHOT_SCHEMA_KEYS.has(key) ? redactSnapshotText : redactPropertyName;
    if (redactKey(key).redactionCount) {
      throw new Error('Checkpoint snapshot contains a credential in a property name');
    }
    if (redactSensitiveKeys && isSensitiveDataKey(key, false)) {
      if (value !== REDACTED) redactionCount += 1;
      return REDACTED;
    }
    if (isRawJSON?.(value)) throw new Error('Checkpoint snapshot contains an opaque JSON value');
    const text = types.isStringObject(value) ? String.prototype.valueOf.call(value) : value;
    if (typeof text !== 'string') return value;
    const redacted = redactText(text, key, this);
    redactionCount += redacted.redactionCount;
    if (key === 'elementId') {
      if (redacted.replaceElementId) replacedElementIds.add(elementIds);
      elementIds += 1;
    }
    return redacted.value;
  }, 2);
  const contents = replacedElementIds.size ? assignRedactedElementIds(json, replacedElementIds) : json;
  return { contents: `${contents}\n`, redactionCount };
}

function assignRedactedElementIds(json: string, replacements: ReadonlySet<number>): string {
  const retained = new Set<string>();
  const pending: Array<{ elementId: string }> = [];
  let index = 0;
  // Inspect the emitted string values in traversal order. This includes IDs
  // supplied by custom snapshot serializers without calling those serializers twice.
  const snapshot: unknown = JSON.parse(json, function (this: { elementId: string }, key, value: unknown) {
    if (key === 'elementId' && typeof value === 'string') {
      if (replacements.has(index++)) pending.push(this);
      else retained.add(value);
    }
    return value;
  });
  let sequence = 0;
  for (const element of pending) {
    let id: string;
    do {
      id = `el_${REDACTED}_${++sequence}`;
    } while (retained.has(id));
    element.elementId = id;
  }
  return JSON.stringify(snapshot, null, 2);
}

// Bounds the matcher's arrays to about 88 MiB, whatever the page puts in its controls.
const MAX_MATCHER_LENGTH = 4 * 1024 * 1024;

function createMatcher() {
  const patterns = new Map<string, number>();
  let totalLength = 0;
  return {
    add(pattern: string, length: number) {
      if (!patterns.has(pattern)) totalLength += pattern.length;
      patterns.set(pattern, Math.max(patterns.get(pattern) ?? 0, length));
    },
    compile() {
      if (!patterns.size) return undefined;
      // Patterns share the states of a common beginning, so the limit applies to states.
      const capacity = Math.min(totalLength, MAX_MATCHER_LENGTH) + 1;

      // The arrays reserve at most 22 bytes per code unit across distinct
      // patterns, including the build queue. A shared map indexes only
      // additional children at branching states.
      const firstChild = new Uint32Array(capacity);
      const sibling = new Uint32Array(capacity);
      const edge = new Uint16Array(capacity);
      const fallback = new Uint32Array(capacity);
      const lengths = new Uint32Array(capacity);
      const branches = new Map<number, number>();
      const child = (state: number, code: number): number => {
        const first = firstChild[state]!;
        if (!first || edge[first] === code) return first;
        return sibling[first] ? branches.get(state * 0x10000 + code) ?? 0 : 0;
      };
      const transition = (state: number, code: number): number => {
        let next = child(state, code);
        while (!next && state) {
          state = fallback[state]!;
          next = child(state, code);
        }
        return next;
      };

      let size = 1;
      for (const [pattern, length] of patterns) {
        let state = 0;
        for (let index = 0; index < pattern.length; index++) {
          const code = pattern.charCodeAt(index);
          let next = child(state, code);
          if (!next) {
            if (size > MAX_MATCHER_LENGTH) throw new Error('Checkpoint values exceed the redaction matcher limit');
            next = size++;
            edge[next] = code;
            const first = firstChild[state]!;
            if (first) {
              sibling[next] = sibling[first]!;
              sibling[first] = next;
              branches.set(state * 0x10000 + code, next);
            } else firstChild[state] = next;
          }
          state = next;
        }
        lengths[state] = length;
      }

      // Build failure links in breadth-first order so each suffix already
      // knows its longest match.
      const queue = new Uint32Array(size - 1);
      let tail = 0;
      for (let state = firstChild[0]!; state; state = sibling[state]!) queue[tail++] = state;
      for (let index = 0; index < tail; index++) {
        const state = queue[index]!;
        for (let next = firstChild[state]!; next; next = sibling[next]!) {
          const match = transition(fallback[state]!, edge[next]!);
          fallback[next] = match;
          lengths[next] = Math.max(lengths[next]!, lengths[match]!);
          queue[tail++] = next;
        }
      }
      return { transition, length: (state: number) => lengths[state]! };
    },
  };
}

const DISTINCTIVE_VALUE_LENGTH = 8;
// A copied PIN or one-time code. Shorter values also occur as ordinary counts and labels.
const FIELD_COPY_LENGTH = 4;
const LARGE_VALUE_LENGTH = 64 * 1024;
const MAX_LARGE_VALUES = 4;
const NEEDS_JSON_ESCAPE = /["\\\u0000-\u001f\uD800-\uDFFF]/;
const ARIA_INVISIBLE = /[\u200b\u00ad]/;
const WHITESPACE = /\s/;
const SPACE_CODE = ' '.charCodeAt(0);

function normalizeAriaText(value: string): string {
  return value.replace(/[\u200b\u00ad]/g, '').trim().replace(/\s+/g, ' ');
}

const PERCENT_RUN = /(?:%[0-9a-f]{2})+/gi;

/** Decode percent-encoded UTF-8, keeping the source offset of every decoded code unit. */
function decodeUrlText(text: string, plusAsSpace: boolean): { value: string; starts: Uint32Array } {
  const source = plusAsSpace ? text.replaceAll('+', ' ') : text;
  const starts = new Uint32Array(source.length + 1);
  const chunks: string[] = [];
  let length = 0;
  let offset = 0;
  const keep = (end: number) => {
    chunks.push(source.slice(offset, end));
    while (offset < end) starts[length++] = offset++;
  };
  for (const { 0: run, index } of source.matchAll(PERCENT_RUN)) {
    keep(index);
    while (offset < index + run.length) {
      const byteAt = (position: number) => Number.parseInt(source.slice(position + 1, position + 3), 16);
      const lead = byteAt(offset);
      const size = lead < 0x80 ? 1 : lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 0;
      const end = offset + size * 3;
      let codePoint = size === 1 ? lead : size ? lead & (0x7f >> size) : -1;
      if (end > index + run.length) codePoint = -1;
      for (let next = offset + 3; codePoint >= 0 && next < end; next += 3) {
        const byte = byteAt(next);
        codePoint = (byte & 0xc0) === 0x80 ? codePoint * 64 + (byte & 0x3f) : -1;
      }
      if (codePoint < 0 || codePoint > 0x10ffff) {
        // Leave a sequence that is not UTF-8 as it is written.
        keep(offset + 3);
        continue;
      }
      const decoded = String.fromCodePoint(codePoint);
      chunks.push(decoded);
      for (let unit = 0; unit < decoded.length; unit++) starts[length++] = offset;
      offset = end;
    }
  }
  keep(source.length);
  starts[length] = source.length;
  return { value: chunks.join(''), starts };
}

function shortFragmentLength(text: string, fragments: ReadonlySet<string>, edge: 'start' | 'end'): number {
  if (!fragments.size) return 0;
  for (let length = Math.min(DISTINCTIVE_VALUE_LENGTH - 1, text.length); length > 0; length--) {
    const boundary = edge === 'start' ? length : text.length - length;
    const adjacent = edge === 'start' ? text[boundary] : text[boundary - 1];
    if (adjacent !== undefined && adjacent !== ' ') continue;
    if (fragments.has(edge === 'start' ? text.slice(0, boundary) : text.slice(boundary))) return length;
  }
  return 0;
}

// Layout, ARIA and DOM can join the same text nodes differently. Long values
// are distinctive enough to find anywhere. A short value must occupy an entire
// field, follow its credential prefix, or match its observed text-node edge.
// Long values are also found where a URL carries them percent-encoded.
export function createCheckpointValueRanges(
  formValues: Set<string>, textCredentials: readonly CheckpointTextCredential[] = [],
  { literalMarkers = false, captureMarker }: { literalMarkers?: boolean; captureMarker?: string } = {},
): (text: string, allowShort?: boolean) => RedactionRange[] {
  const longValues = createMatcher();
  const shortContexts = createMatcher();
  const exactShortValues = new Set<string>();
  const startFragments = new Set<string>();
  const endFragments = new Set<string>();
  const knownValues = new Set<string>();
  const variants = new Set<string>();
  const knownContexts = new Map<string, Set<string>>();
  let maxShortLength = 0;

  const addLongValue = (raw: string, normalizedAria: string) => {
    if (knownValues.has(raw)) return;
    knownValues.add(raw);
    const normalized = ARIA_INVISIBLE.test(raw) ? raw.trim().replace(/\s+/g, ' ') : normalizedAria;
    for (const variant of [raw, normalized, normalizedAria]) {
      if (variant && variant !== REDACTED) variants.add(variant);
    }
  };

  const addContext = (prefix: string, payload: string) => {
    let payloads = knownContexts.get(prefix);
    if (payloads?.has(payload)) return;
    if (!payloads) knownContexts.set(prefix, payloads = new Set());
    payloads.add(payload);
    shortContexts.add(prefix + payload, payload.length);
    if (prefix) shortContexts.add(prefix + ' ' + payload, payload.length);
    maxShortLength = Math.max(maxShortLength, payload.length);
  };

  for (const value of formValues) {
    const normalized = normalizeAriaText(value);
    if (normalized.length >= DISTINCTIVE_VALUE_LENGTH) addLongValue(value, normalized);
    else if (normalized.length >= FIELD_COPY_LENGTH) exactShortValues.add(normalized);
  }
  for (const { prefix, payload, fragments } of textCredentials) {
    const normalized = normalizeAriaText(payload);
    if (normalized.length >= DISTINCTIVE_VALUE_LENGTH) addLongValue(payload, normalized);
    else if (normalized) {
      exactShortValues.add(normalized);
      // An empty prefix means the intrinsic prefix (such as ghp_) is part
      // of the payload and will be removed with it.
      addContext(normalizeAriaText(prefix), normalized);
    }

    for (const { value, position } of fragments) {
      const normalizedFragment = normalizeAriaText(value);
      if (normalizedFragment.length >= DISTINCTIVE_VALUE_LENGTH) addLongValue(value, normalizedFragment);
      else if (normalizedFragment) {
        const matches = position === 'start' ? startFragments : position === 'end' ? endFragments : exactShortValues;
        matches.add(normalizedFragment);
        maxShortLength = Math.max(maxShortLength, normalizedFragment.length);
      }
    }
    if (fragments.length > 1) {
      const separated = normalizeAriaText(fragments.map(({ value }) => value).join(' '));
      if (normalized === separated || !separated) continue;
      if (normalized.length >= DISTINCTIVE_VALUE_LENGTH) addLongValue(separated, separated);
      else if (prefix) {
        exactShortValues.add(separated);
        addContext(normalizeAriaText(prefix), separated);
      }
    }
  }

  // Cap the independent scans so the number of captured form values does
  // not multiply scan time. The shared matcher handles the other values.
  const large: ReturnType<typeof compileLiteralCheckpointPattern>[] = [];
  let largeValues = 0;
  for (const value of variants) {
    if (value.length >= LARGE_VALUE_LENGTH && largeValues < MAX_LARGE_VALUES) {
      largeValues++;
      large.push(compileLiteralCheckpointPattern(value));
      const escaped = NEEDS_JSON_ESCAPE.test(value) ? compileEscapedCheckpointPattern(value) : undefined;
      if (escaped) large.push(escaped);
    } else {
      longValues.add(value, value.length);
      if (NEEDS_JSON_ESCAPE.test(value)) {
        const escaped = JSON.stringify(value).slice(1, -1);
        longValues.add(escaped, escaped.length);
      }
    }
  }
  const long = longValues.compile();
  const short = shortContexts.compile();
  const hasShortValues = Boolean(short || exactShortValues.size || startFragments.size || endFragments.size);
  // Browser captures keep their own substitutions distinct from literal page text.
  const boundary = captureMarker ?? (literalMarkers ? '' : REDACTED);

  const scan = (text: string, allowShort: boolean): RedactionRange[] => {
    const normalized = allowShort && hasShortValues ? normalizeAriaText(text) : '';
    if (exactShortValues.has(normalized)) {
      return [{ start: 0, end: text.length }];
    }
    const initialLength = shortFragmentLength(normalized, startFragments, 'start');
    const finalLength = shortFragmentLength(normalized, endFragments, 'end');
    const matchContext = normalized ? short : undefined;
    if (!long && !large.length && !matchContext && !initialLength && !finalLength) return [];
    let matches: RedactionRange[] = [];
    let longState = 0;
    let shortState = 0;
    let marker = boundary ? text.indexOf(boundary) : -1;
    let normalizedIndex = 0;
    let previousSpace = false;
    const sourceOffsets = matchContext || initialLength || finalLength ? new Uint32Array(maxShortLength) : undefined;
    for (let index = 0; (long || sourceOffsets) && index < text.length; index++) {
      if (index === marker) {
        index += boundary.length - 1;
        marker = text.indexOf(boundary, index + 1);
        longState = 0;
        shortState = 0;
        // Keep offsets aligned with the normalized field across existing masks.
        normalizedIndex += boundary.length;
        previousSpace = false;
        continue;
      }
      const char = text[index]!;
      const end = index + 1;
      if (long) longState = long.transition(longState, text.charCodeAt(index));
      let start = end - (long?.length(longState) ?? 0);
      if (sourceOffsets && !ARIA_INVISIBLE.test(char)) {
        const space = WHITESPACE.test(char);
        if (!space || (normalizedIndex > 0 && !previousSpace)) {
          sourceOffsets[normalizedIndex % maxShortLength] = index;
          normalizedIndex++;
          if (matchContext) shortState = matchContext.transition(shortState, space ? SPACE_CODE : text.charCodeAt(index));
          const length = Math.max(
            matchContext?.length(shortState) ?? 0,
            normalizedIndex === initialLength ? initialLength : 0,
            normalizedIndex === normalized.length ? finalLength : 0,
          );
          if (length) start = Math.min(start, sourceOffsets[(normalizedIndex - length) % maxShortLength]!);
        }
        previousSpace = space;
      }
      if (start === end) continue;
      while (matches.length && start < matches[matches.length - 1]!.end) {
        start = Math.min(start, matches.pop()!.start);
      }
      matches.push({ start, end });
    }
    for (const scanLarge of large) {
      const escapedMatches: RedactionRange[] = [];
      let start = 0;
      for (let marker = boundary ? text.indexOf(boundary) : -1; marker !== -1; marker = text.indexOf(boundary, start)) {
        scanLarge(text, start, marker, escapedMatches);
        start = marker + boundary.length;
      }
      scanLarge(text, start, text.length, escapedMatches);
      matches = mergeRedactions(matches, escapedMatches);
    }
    return matches;
  };
  const hasLongValues = Boolean(long || large.length);
  const hasSpacedValues = [...variants].some(value => value.includes(' '));

  return (text, allowShort = true) => {
    let matches = scan(text, allowShort);
    if (!hasLongValues) return matches;
    const encoded = /%[0-9a-f]{2}/i.test(text);
    // A query can write a space as a plus sign, which is a literal plus elsewhere.
    for (const plusAsSpace of [false, true]) {
      if (plusAsSpace ? !hasSpacedValues || !text.includes('+') : !encoded) continue;
      const { value, starts } = decodeUrlText(text, plusAsSpace);
      matches = mergeRedactions(matches, scan(value, false).map(({ start, end }) => ({ start: starts[start]!, end: starts[end]! })));
    }
    return matches;
  };
}

export function createCheckpointValueRedactor(
  formValues: Set<string>, textCredentials: readonly CheckpointTextCredential[] = [],
  options?: Parameters<typeof createCheckpointValueRanges>[2],
): ValueRedactor {
  const ranges = createCheckpointValueRanges(formValues, textCredentials, options);
  const marker = options?.captureMarker;
  if (!marker) return (text, allowShort) => redactSnapshotText(text, ranges(text, allowShort));
  // A credential pattern can match a mask that the capture already applied.
  return (text, allowShort) => applyRedactions(text, snapshotTextRedactions(text, ranges(text, allowShort))
    .filter(({ start, end }) => text.slice(start, end) !== marker));
}

const SNAPSHOT_TEXT_FIELDS = new Set(['name', 'text', 'label', 'value']);

export function createSnapshotRedactor(redactText: ValueRedactor, kind: 'ax' | 'layout' | 'styles'): SnapshotRedactor {
  return (text, key, element) => {
    if (kind === 'ax' && (key === 'snapshot' || key === '')) {
      return redactAriaSnapshot(text, redactText);
    }
    const redacted = redactText(text, SNAPSHOT_TEXT_FIELDS.has(key));
    if (kind !== 'ax' && key === 'elementId') {
      const hints = element.selectorHints as { id?: string; testId?: string } | undefined;
      // Slugging loses separators. Inspect the original inputs before writing a derived ID.
      const selectorId = hints?.testId || hints?.id || element.testId || element.id;
      const source = selectorId || element.name || element.text;
      if (redacted.redactionCount
        || (typeof source === 'string' && redactText(source, !selectorId).redactionCount)
        || (typeof element.role === 'string' && redactText(element.role, false).redactionCount)) {
        return { value: REDACTED, redactionCount: 1, replaceElementId: true };
      }
    }
    return redacted;
  };
}

// Playwright renders one YAML row per role. Only recognized role and property
// names can be treated as syntax, since custom sources can supply these rows.
const ARIA_ROW = /^ *-[ \t]+/;
const ARIA_QUOTED_KEY = /^(?:'(?:[^']|'')*'|"(?:[^"\\]|\\.)*")(?=:(?:[ \t]|$)|$)/;
const ARIA_ROLE = /^[\w/-]+(?= |:(?:[ \t]|$)|$)/;
const ARIA_NAME = / "(?:[^"\\]|\\.)*"| \/[^\n]*?\/(?= \[|:(?:[ \t]|$)|$)/y;
const ARIA_KEY_SEPARATOR = /:(?:[ \t]|$)/;
const UNSUPPORTED_ARIA_SCALAR_START = /^(?:[>|\[\]{\}&*!#,%@`]|[-?:](?:[ \t]|$))/;
const PLAYWRIGHT_ARIA_ROLES = new Set([
  'alert', 'alertdialog', 'application', 'article', 'banner', 'blockquote', 'button', 'caption',
  'cell', 'checkbox', 'code', 'columnheader', 'combobox', 'complementary', 'contentinfo',
  'definition', 'deletion', 'dialog', 'directory', 'document', 'emphasis', 'feed', 'figure', 'form',
  'generic', 'grid', 'gridcell', 'group', 'heading', 'img', 'insertion', 'link', 'list', 'listbox',
  'listitem', 'log', 'main', 'mark', 'marquee', 'math', 'meter', 'menu', 'menubar', 'menuitem',
  'menuitemcheckbox', 'menuitemradio', 'navigation', 'none', 'note', 'option', 'paragraph',
  'presentation', 'progressbar', 'radio', 'radiogroup', 'region', 'row', 'rowgroup', 'rowheader',
  'scrollbar', 'search', 'searchbox', 'separator', 'slider', 'spinbutton', 'status', 'strong',
  'subscript', 'superscript', 'switch', 'tab', 'table', 'tablist', 'tabpanel', 'term', 'textbox',
  'time', 'timer', 'toolbar', 'tooltip', 'tree', 'treegrid', 'treeitem',
  'iframe', 'text', '/url', '/placeholder', '/children',
]);
const PLAYWRIGHT_ARIA_STATE = /^(?:checked(?:=mixed)?|disabled|expanded|active|level=(?:[1-9]\d*|[1-9]e\+\d+|[1-9]\.\d+e\+\d+)|pressed(?:=mixed)?|selected|ref=e\d+|ref=f\d+e\d+|cursor=pointer)$/;

function ariaStateEnd(line: string, start: number): number {
  let depth = 1;
  for (let index = start; index < line.length; index++) {
    if (line[index] === '[') depth++;
    if (line[index] === ']' && --depth === 0) return index;
  }
  throw new Error('Checkpoint accessibility snapshot has an unterminated state span');
}

function ariaNameAt(line: string, offset: number): string | undefined {
  const namePattern = new RegExp(ARIA_NAME);
  namePattern.lastIndex = offset;
  const name = namePattern.exec(line)?.[0];
  if (!name && line.startsWith(' "', offset)) {
    throw new Error('Checkpoint accessibility snapshot has an unterminated name');
  }
  return name;
}

function ariaKeyEnd(body: string): number {
  const quoted = ARIA_QUOTED_KEY.exec(body)?.[0];
  if (quoted) return quoted.length;
  if (/^['"]/.test(body)) throw new Error('Checkpoint accessibility snapshot has a malformed quoted key');

  let offset = ARIA_ROLE.exec(body)?.[0].length ?? 0;
  if (offset) {
    offset += ariaNameAt(body, offset)?.length ?? 0;
    while (body.startsWith(' [', offset)) offset = ariaStateEnd(body, offset + 2) + 1;
  }
  const separator = body.slice(offset).search(ARIA_KEY_SEPARATOR);
  return separator === -1 ? body.length : offset + separator;
}

function redactAriaSnapshot(
  snapshot: string,
  redactText: ValueRedactor,
): RedactedText {
  let redactionCount = 0;
  const value = snapshot.split(/\r?\n/).map(line => {
    if (!line.trim()) return line;
    const row = ARIA_ROW.exec(line)?.[0];
    if (!row || /[\r\u0085\u2028\u2029]/.test(line)) {
      throw new Error('Checkpoint accessibility snapshot must contain single-line rows');
    }
    const body = line.slice(row.length);
    const rawKey = body.slice(0, ariaKeyEnd(body));
    if (!rawKey) throw new Error('Checkpoint accessibility snapshot has an empty row key');
    const suffix = body.slice(rawKey.length);
    const key = decodeAriaScalar(rawKey);
    const role = ARIA_ROLE.exec(key)?.[0];
    const knownRole = role !== undefined && PLAYWRIGHT_ARIA_ROLES.has(role);
    const redacted = knownRole ? redactAriaKey(key, role, redactText) : redactText(key, false);
    let writtenKey = rawKey;
    if (redacted.redactionCount) {
      if (rawKey.startsWith('"')) writtenKey = quoteAriaScalar(redacted.value);
      else if (rawKey.startsWith("'") || !knownRole) writtenKey = "'" + redacted.value.replace(/'/g, "''") + "'";
      else writtenKey = redacted.value;
    }
    redactionCount += redacted.redactionCount;
    const separator = /^:[ \t]+/.exec(suffix)?.[0];
    if (separator) {
      const raw = suffix.slice(separator.length);
      const textValue = knownRole && role !== '/url' && role !== '/children';
      const result = redactText(decodeAriaScalar(raw), textValue || SNAPSHOT_TEXT_FIELDS.has(key));
      redactionCount += result.redactionCount;
      return row + writtenKey + separator + (result.redactionCount ? quoteAriaScalar(result.value) : raw);
    }
    return row + writtenKey + suffix;
  }).join('\n');
  return { value, redactionCount };
}

function redactAriaKey(key: string, role: string, redactText: ValueRedactor): RedactedText {
  let value = role;
  let offset = role.length;
  let redactionCount = 0;
  const name = ariaNameAt(key, offset);
  if (name) {
    const result = redactText(decodeAriaScalar(name.slice(1)));
    value += result.redactionCount ? ' ' + quoteAriaScalar(result.value) : name;
    redactionCount += result.redactionCount;
    offset += name.length;
  }
  while (key.startsWith(' [', offset)) {
    const end = ariaStateEnd(key, offset + 2);
    const state = key.slice(offset + 2, end);
    if (PLAYWRIGHT_ARIA_STATE.test(state)) value += key.slice(offset, end + 1);
    else {
      if (state.includes('\\')) {
        throw new Error('Checkpoint accessibility snapshot has an escaped unknown state');
      }
      const result = redactText(state, false);
      value += ` [${result.value}]`;
      redactionCount += result.redactionCount;
    }
    offset = end + 1;
  }
  const tail = key.slice(offset);
  if (tail.trim()) throw new Error('Checkpoint accessibility snapshot has an invalid role suffix');
  return { value: value + tail, redactionCount };
}

const YAML_SCALAR_ESCAPES: Readonly<Record<string, string>> = {
  '0': '\0', a: '\x07', v: '\v', e: '\x1b', ' ': ' ', '\t': '\t',
  N: '\u0085', _: '\u00a0', L: '\u2028', P: '\u2029',
};

function decodeAriaScalar(raw: string): string {
  if (UNSUPPORTED_ARIA_SCALAR_START.test(raw)) {
    throw new Error('Checkpoint accessibility snapshot has an unsupported YAML scalar');
  }
  if (!/^['"]/.test(raw)) return raw;
  const quoted = raw.trimEnd();
  if (/^'(?:[^']|'')*'$/.test(quoted)) return quoted.slice(1, -1).replace(/''/g, "'");
  if (raw.startsWith('"')) {
    try {
      // Normalize YAML escapes that JSON does not accept before parsing.
      const json = quoted.replace(/\\(?:x([0-9a-fA-F]{2})|U([0-9a-fA-F]{8})|([0aev \tN_LP])|.)/g,
        (escape, byte: string | undefined, wide: string | undefined, short: string | undefined) => {
          if (short !== undefined) return JSON.stringify(YAML_SCALAR_ESCAPES[short]).slice(1, -1);
          const hex = byte ?? wide;
          if (hex !== undefined) return JSON.stringify(String.fromCodePoint(Number.parseInt(hex, 16))).slice(1, -1);
          return escape;
        });
      return JSON.parse(json) as string;
    } catch {
      throw new Error('Checkpoint accessibility snapshot has an invalid quoted scalar');
    }
  }
  throw new Error('Checkpoint accessibility snapshot has an invalid quoted scalar');
}

function quoteAriaScalar(value: string): string {
  // Keep YAML controls and line separators within this scalar's single row.
  return JSON.stringify(value).replace(/[\u007f-\u009f\u2028\u2029]/g,
    char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
