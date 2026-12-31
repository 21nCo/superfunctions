import { ErrorCodes, foreignContent, html as htmlNames, Token, Tokenizer, TokenizerMode } from 'parse5';
import {
  addressPasswordRedactions, appendRedaction, applyRedactions, isSensitiveAttributeName, snapshotAttributeRedactions,
  snapshotTextRedactions,
  type RedactionRange, type SnapshotCredentialSpan,
} from '@probefn/storage';

const REDACTED = '[REDACTED]';
const FIELD_HINTS = [
  'password', 'passwd', 'token', 'secret', 'otp', 'one-time-code', 'cc-number', 'cc-csc', 'api-key', 'api_key', 'apikey',
];
// toLowerCase() maps the Kelvin sign to k, but a case-insensitive CSS selector does not.
const SELECTOR_HINTS = FIELD_HINTS.flatMap(hint => hint.includes('k') ? [hint, hint.replace('k', '\u212a')] : [hint]);
const FIELD_ATTRIBUTES = ['name', 'id', 'autocomplete'];
const CSRF_NAMES = ['csrf', '_csrf', 'csrf_token', '_token', 'authenticity_token'];

export const sensitiveCheckpointFormSelector = [
  'input[type="password" i]',
  ...CSRF_NAMES.map(name => `input[type="hidden" i][name="${name}" i]`),
  ...FIELD_ATTRIBUTES.flatMap(attribute => SELECTOR_HINTS.map(hint =>
    `:is(input, textarea)[${attribute}*="${hint}" i]`)),
].join(', ');

export interface RedactedText {
  value: string;
  redactionCount: number;
}

const nonRenderedInputTypes = ['checkbox', 'file', 'hidden', 'radio'];
const namingAttributes = new Set(['aria-label', 'title', 'alt', 'placeholder', 'id', 'data-testid', 'data-test-id']);
// Attributes whose whole value a reader sees, so a short copied value is masked there.
const readableAttributes = new Set(['aria-label', 'title', 'alt', 'placeholder', 'value']);
const labelableTags = new Set(['button', 'input', 'meter', 'output', 'progress', 'select', 'textarea']);
const blockTag = /^(?:address|article|aside|blockquote|dd|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|li|main|nav|ol|p|pre|section|table|td|th|ul)$/;
const closesParagraph = /^(?:address|article|aside|blockquote|center|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hgroup|hr|li|listing|main|menu|nav|ol|p|plaintext|pre|search|section|summary|table|ul|xmp)$/;
const normalizeLabel = (value: string) => value.trim().replace(/\s+/g, ' ');
type FormValueRanges = (value: string, allowShort: boolean) => RedactionRange[];
const MAX_SHORT_COPY_LENGTH = 64;
// Sensitive attribute names also hold flags and counts, so only longer values are treated as secrets.
const DISTINCTIVE_ATTRIBUTE_LENGTH = 8;
// Shorter assigned values in markup are mostly counts and flags.
const ASSIGNED_COPY_LENGTH = 4;
// An assignment match runs to the next whitespace. Any of these can end its value in a URL, script or tag.
const ASSIGNED_VALUE_ENDS = [/["'`\\]/, /[&#]/, /;/, /,/, /[<>()[\]{}|]/];
const ASSIGNED_VALUE_OPENING = /^(?:&(?:quot|apos|lt|#\w+);|\\u[\da-f]{4}|\\x[\da-f]{2}|[\\"'`<([{])+/i;
// Unquoted and decoded forms above this length would fill the matcher. A longer value is found only as it was written.
const MAX_DERIVED_FORM_LENGTH = 16 * 1024;
const NEXT_ASSIGNMENTS = [/[&#;]/g, /[&#;,<>()[\]{}|]/g];

/** Find a short value that makes up the whole text, leaving the whitespace around it. */
function shortCopyRanges(text: string, ranges: FormValueRanges): RedactionRange[] | undefined {
  const copy = text.trim();
  if (!copy || copy.length > MAX_SHORT_COPY_LENGTH) return undefined;
  const [range] = ranges(copy, true);
  if (range?.start !== 0 || range.end !== copy.length) return undefined;
  const start = text.indexOf(copy);
  return [{ start, end: start + copy.length }];
}

function isSensitiveFormField({ tagName, attrs }: Token.TagToken, type: string): boolean {
  if (tagName !== 'input' && tagName !== 'textarea') return false;
  if (tagName === 'input' && type === 'password') return true;
  return attrs.some(({ name, value }) => {
    if (!FIELD_ATTRIBUTES.includes(name)) return false;
    const lower = value.toLowerCase();
    return FIELD_HINTS.some(hint => lower.includes(hint))
      || (tagName === 'input' && type === 'hidden' && name === 'name' && CSRF_NAMES.includes(lower));
  });
}

interface CharacterReference extends RedactionRange {
  decoded: string;
}

// Overrides internal methods of the tokenizer, so package.json pins the exact parse5 version.
class CheckpointTokenizer extends Tokenizer {
  readonly attributeOffsets = new WeakMap<Token.Attribute, number>();
  readonly references: CharacterReference[] = [];
  readonly cdataDelimiters: RedactionRange[] = [];
  private referenceStart = 0;
  private decodingReference = false;

  /** The unfinished token, with the attribute value read so far. */
  get pendingToken(): Token.Token | null {
    this._flushRun('');
    return this.currentToken;
  }

  // As before parse5 8.1, a name that opens with an astral character starts at its second code unit.
  protected override _createAttr(firstCharacter: string) {
    super._createAttr(firstCharacter);
    this.attributeOffsets.set(this.currentAttr, this.preprocessor.droppedBufferSize + this.preprocessor.pos);
  }

  // Keep duplicate attributes. The stock tokenizer discards their values.
  protected override _leaveAttrName() {
    (this.currentToken as Token.TagToken).attrs.push(this.currentAttr);
  }

  // As before parse5 8.1, the '<' of a malformed comment that opens with an astral character is text.
  protected override _createCommentToken(offset: number) {
    const { pos, codePointStart } = this.preprocessor;
    super._createCommentToken(offset - (pos - codePointStart));
  }

  protected override _stateMarkupDeclarationOpen(codePoint: number) {
    super._stateMarkupDeclarationOpen(codePoint);
    if (this.state === TokenizerMode.CDATA_SECTION) {
      const end = this.preprocessor.offset + 1;
      this.cdataDelimiters.push({ start: end - '<![CDATA['.length, end });
    }
  }

  protected override _stateCdataSectionEnd(codePoint: number) {
    super._stateCdataSectionEnd(codePoint);
    if (this.state === TokenizerMode.DATA) {
      const end = this.preprocessor.offset + 1;
      this.cdataDelimiters.push({ start: end - ']]>'.length, end });
    }
  }

  // Text before an unfinished tag runs to the end of the page.
  protected override _emitEOFToken() {
    if (this.currentToken) this._emitCurrentCharacterToken(this.getCurrentLocation(0));
    super._emitEOFToken();
  }

  // Source offsets stay valid when the tokenizer drops input it has read; buffer positions do not.
  protected override _startCharacterReference() {
    this.referenceStart = this.preprocessor.offset;
    super._startCharacterReference();
  }

  protected override _stateCharacterReference() {
    this.decodingReference = true;
    super._stateCharacterReference();
    this.decodingReference = false;
  }

  // While a reference is decoded, this receives each of its one or two code points.
  protected override _extendRunWith(text: string, codePointOffset: number) {
    if (this.decodingReference) this.recordReference(text);
    super._extendRunWith(text, codePointOffset);
  }

  // An ampersand that starts no reference is recorded too, with the letters and digits after it in text.
  protected override _flushCodePointConsumedAsCharacterReference(codePoint: number) {
    this.recordReference(String.fromCodePoint(codePoint));
    super._flushCodePointConsumedAsCharacterReference(codePoint);
  }

  private recordReference(text: string) {
    const start = this.referenceStart;
    const end = this.preprocessor.offset + 1;
    const previous = this.references.at(-1);
    if (previous?.start === start) {
      previous.decoded += text;
      previous.end = end;
    } else this.references.push({ start, end, decoded: text });
  }
}

const HTML_TEXT_MODES = new Map<string, typeof TokenizerMode[keyof typeof TokenizerMode]>([
  ['textarea', TokenizerMode.RCDATA], ['title', TokenizerMode.RCDATA], ['script', TokenizerMode.SCRIPT_DATA],
  // This is serialized DOM. Even plaintext has a closing tag.
  ...['style', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext']
    .map(tag => [tag, TokenizerMode.RAWTEXT] as const),
]);

// In a serialized text element body, text nodes and inserted child elements
// look the same. Every control or iframe opener there is a candidate, scanned
// from its own '<' up to the next candidate, whatever markup surrounds it.
const CONTROL_CANDIDATE = /<(?:input|textarea|iframe)[\t\n\f\r />]/gi;
// The tokenizer's appropriate end tag for a textarea's RCDATA body.
const TEXTAREA_END = /<\/textarea[\t\n\f\r />]/gi;

const VOID_HTML_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
]);

interface DecodedSpan {
  value: string;
  sourceStart: number;
  project: ((point: number, endBias: boolean) => number) | undefined;
}

type Field = { values: Set<string>; body: string[] };
type Label = { target: string | undefined; template: number; start: number; end?: number; implicit?: Field | null; nested: boolean };

interface TextScope {
  tag: string;
  end: number;
  previous: number | undefined;
  template: number;
  block: number;
  label: Label | undefined;
}

type JoinedTextSpan = DecodedSpan & {
  sensitive: boolean;
  scope: TextScope | undefined;
  joinedStart: number;
};

interface JoinedText {
  spans: JoinedTextSpan[];
  length: number;
}

interface FallbackText {
  joinedText: JoinedText;
  sourceOffset: number;
  scope: TextScope | undefined;
}

interface ControlFragment {
  kind: 'control';
  // Set when the candidate opens a sensitive textarea: the scan stops at the
  // end of its start tag, where the textarea's body begins.
  textareaBodyStart?: number;
  // The candidate already spans its sensitive textarea through the closing tag.
  textareaScope?: boolean;
}

type HtmlFragment = ControlFragment | { kind: 'fallback'; text: FallbackText };

export interface CheckpointTextCredential {
  prefix: string;
  payload: string;
  fragments: Array<{ value: string; position: 'start' | 'end' | 'whole' }>;
}

export interface CheckpointLiveFormValue {
  start: number;
  value: string;
}

interface HtmlRedactionContext {
  formValues: Set<string>;
  // Hidden inputs and sensitive attributes are not rendered, so their values join
  // the form values only after the scan and do not require a bound capture.
  unrenderedValues: Set<string>;
  liveValues: Map<number, CheckpointLiveFormValue> | undefined;
  inputRange?: RedactionRange;
  sensitiveFields: { present: boolean };
  textCredentials: CheckpointTextCredential[] | undefined;
  // Payloads already recorded without fragments, by prefix.
  knownCredentials: Map<string, Set<string>>;
  depth: number;
  formValueRanges?: FormValueRanges;
  // A srcdoc attribute contains author source rather than serialized DOM children.
  srcdocSource?: boolean;
  // Noscript fallback markup is scanned as it would parse without scripting.
  noscriptFragment?: boolean;
  // A srcdoc found inside a text element body or fallback is scanned as a full
  // document, but its parse errors mask fail-safe instead of failing capture.
  tolerant?: boolean;
}

export function redactCheckpointHtml(
  html: string, formValues: Set<string>, sensitiveFields = { present: false },
  textCredentials?: CheckpointTextCredential[],
  createFormValueRanges?: (values: Set<string>) => FormValueRanges,
  liveValues?: ReadonlyMap<number, CheckpointLiveFormValue>,
): RedactedText {
  const unrenderedValues = new Set<string>();
  const pending = liveValues && new Map(liveValues);
  const context: HtmlRedactionContext = {
    formValues, unrenderedValues, liveValues: pending, sensitiveFields, textCredentials, knownCredentials: new Map(), depth: 0,
  };
  const ranges = scanHtml(html, context);
  if (pending?.size) throw new Error('Checkpoint HTML could not attribute a live control value');
  for (const value of unrenderedValues) formValues.add(value);
  // A bare copy of a credential has no prefix for the first scan to recognize.
  const copiedValues = new Set(formValues);
  for (const { payload } of textCredentials ?? []) copiedValues.add(payload);
  if (!createFormValueRanges || !copiedValues.size) return applyRedactions(html, ranges);
  // Only a sole, unmerged input value edit can precede propagation without hiding part of a copy.
  const { inputRange } = context;
  const masked = ranges.length === 1 && inputRange?.start === ranges[0]!.start && inputRange.end === ranges[0]!.end
    ? applyRedactions(html, ranges) : undefined;
  const source = masked?.value ?? html;
  const propagated = applyRedactions(source, mergeRedactions(masked ? [] : ranges, scanHtml(source, {
    ...context, textCredentials: undefined, formValueRanges: createFormValueRanges(copiedValues),
  })));
  return { ...propagated, redactionCount: propagated.redactionCount + (masked?.redactionCount ?? 0) };
}

// Merge two ordered range lists, coalescing overlaps.
export function mergeRedactions(first: RedactionRange[], second: RedactionRange[]): RedactionRange[] {
  if (!second.length) return first;
  if (!first.length) return second;
  let index = 0;
  const merged: RedactionRange[] = [];
  for (const range of first) {
    while (index < second.length && second[index]!.start < range.start) appendRedaction(merged, second[index++]!);
    appendRedaction(merged, range);
  }
  while (index < second.length) appendRedaction(merged, second[index++]!);
  return merged;
}

function rememberCredential(
  { textCredentials, knownCredentials }: HtmlRedactionContext, prefix: string, payload: string,
  fragments?: CheckpointTextCredential['fragments'],
) {
  if (!textCredentials) return;
  if (!fragments) {
    let payloads = knownCredentials.get(prefix);
    if (payloads?.has(payload)) return;
    if (!payloads) knownCredentials.set(prefix, payloads = new Set());
    payloads.add(payload);
  }
  textCredentials.push({ prefix, payload, fragments: fragments ?? [] });
}

/** The text inside the quotes that open a value, without the closing quote and what follows it. */
function unquote(value: string): string | undefined {
  const quote = /^["'`]/.exec(value)?.[0];
  if (!quote) return undefined;
  let end = 1;
  while (end < value.length && value[end] !== quote) end += value[end] === '\\' ? 2 : 1;
  return end < value.length ? value.slice(1, end) : undefined;
}

function decodePercent(value: string): string {
  return value.replace(/(?:%[0-9a-f]{2})+/gi, run => {
    try { return decodeURIComponent(run); } catch { return run; }
  });
}

/**
 * Every form in which a page can repeat the value of an assignment or, with `delimited`, of an
 * attribute. Where the value ends is not certain in an assignment, so each possible end counts.
 */
function credentialForms(match: string, delimited = false): string[] {
  const forms = new Set([match]);
  const bases = /^[\w.~/-]*\w$/.test(match) ? [] : [match];
  if (bases.length && !delimited && unquote(match) === undefined) {
    const value = match.replace(ASSIGNED_VALUE_OPENING, '');
    for (const end of ASSIGNED_VALUE_ENDS) {
      const index = value.search(end);
      bases.push(index < 0 ? value : value.slice(0, index));
    }
    for (const base of [...bases]) {
      let end = base.length;
      while (end > 0 && /[!-/:-@[-`{-~]/.test(base[end - 1]!)) end--;
      bases.push(base.slice(0, end));
    }
  }
  for (const base of new Set(bases)) {
    for (const text of [base, unquote(base)]) {
      if (!text) continue;
      const spaced = text.includes('+') ? decodePercent(text.replaceAll('+', ' ')) : text;
      for (const decoded of [text, text.replace(/\\(.)/g, '$1'), decodePercent(text), spaced]) {
        for (const form of [decoded, unquote(decoded)]) {
          if (!form) continue;
          forms.add(form);
          const header = /(?:^|[\s:])(?:Basic|Bearer)\s+(([^\s,;]+)[^]*)$/i.exec(form);
          if (header) forms.add(header[1]!).add(header[2]!);
        }
      }
    }
  }
  // Part of a mask is not a credential.
  return [...forms].filter(form => !REDACTED.includes(form) && (form === match || form.length <= MAX_DERIVED_FORM_LENGTH));
}

/**
 * Record one recognized credential, so that copies without its prefix are masked too. Every scan
 * records through this function. Joined text also keeps a short match, and the fragments of a split one.
 */
function recordCredential(
  text: string, { prefixStart, start, end }: SnapshotCredentialSpan, context: HtmlRedactionContext,
  joined?: { fragments?: CheckpointTextCredential['fragments'] | undefined },
) {
  const prefix = text.slice(prefixStart, start).trimEnd();
  const match = text.slice(start, end);
  const assigned = prefix.includes('=');
  if (joined || !assigned) rememberCredential(context, prefix, match, joined?.fragments);
  if (!assigned) return;
  const rememberForms = (name: string, value: string, before: string) => {
    // A short URL parameter is usually a page, tab or count that the page also shows as a label.
    const shortest = /[?&#;]/.test(before) ? DISTINCTIVE_ATTRIBUTE_LENGTH : ASSIGNED_COPY_LENGTH;
    for (const form of credentialForms(value)) {
      if (normalizeLabel(form).length >= shortest) rememberCredential(context, name, form);
    }
  };
  rememberForms(prefix, match, text.charAt(prefixStart - 1));
  if (!match.includes('=')) return;
  // The match can run on into other assignments, such as the following URL parameters.
  for (const separators of NEXT_ASSIGNMENTS) {
    const next: SnapshotCredentialSpan[] = [];
    snapshotTextRedactions(match.replace(separators, ' '), [], undefined, { ranges: next });
    for (const span of next) {
      const name = match.slice(span.prefixStart, span.start).trimEnd();
      if (name.includes('=')) rememberForms(name, match.slice(span.start, span.end), match.charAt(span.prefixStart - 1));
    }
  }
}

/** Find and record the credentials in one decoded attribute, comment or other markup span. */
function scanMarkupCredentials(value: string, context: HtmlRedactionContext): RedactionRange[] {
  if (!context.textCredentials) return snapshotTextRedactions(value);
  const credentials: SnapshotCredentialSpan[] = [];
  const ranges = snapshotTextRedactions(value, [], undefined, { ranges: credentials });
  for (const credential of credentials) recordCredential(value, credential, context);
  return ranges;
}

function assertUnambiguousTextareaBody(body: string) {
  // A serialized child node can contain its own closing tag. Script templates
  // and comparisons can also contain '<', so require a possible node opener.
  if (/<[A-Za-z!?_:\u0080-\u{10FFFF}]/u.test(body)) {
    throw new Error('Checkpoint HTML has an ambiguous sensitive textarea body');
  }
}

// One linear pass over a text element body. Candidates never recurse into
// nested text elements; only an iframe srcdoc is scanned as its own document.
function scanControlCandidates(body: string, context: HtmlRedactionContext): RedactionRange[] {
  // Nested scans reach this function too, so each call owns its regex state.
  const candidates = new RegExp(CONTROL_CANDIDATE);
  const ranges: RedactionRange[] = [];
  let candidate = candidates.exec(body);
  while (candidate) {
    const start = candidate.index;
    candidates.lastIndex = start + 1;
    candidate = candidates.exec(body);
    let end = candidate?.index ?? body.length;
    const fragment: ControlFragment = { kind: 'control' };
    let candidateRanges = scanHtml(body.slice(start, end), context, fragment);
    if (fragment.textareaBodyStart !== undefined) {
      const bodyStart = start + fragment.textareaBodyStart;
      const textareaEnd = new RegExp(TEXTAREA_END);
      textareaEnd.lastIndex = bodyStart;
      const close = textareaEnd.exec(body);
      if (!context.srcdocSource) assertUnambiguousTextareaBody(body.slice(bodyStart, close?.index));
      end = close ? close.index + close[0].length : body.length;
      candidateRanges = scanHtml(body.slice(start, end), context, { kind: 'control', textareaScope: true });
      candidates.lastIndex = end;
      candidate = candidates.exec(body);
    }
    for (const range of candidateRanges) {
      appendRedaction(ranges, { start: start + range.start, end: start + range.end });
    }
  }
  return ranges;
}

function scanHtml(html: string, context: HtmlRedactionContext, fragment?: HtmlFragment): RedactionRange[] {
  if (context.depth > 16) {
    if (context.tolerant) {
      scanMarkupCredentials(html, context);
      return html ? [{ start: 0, end: html.length }] : [];
    }
    throw new Error('Checkpoint HTML exceeds the embedded document depth limit');
  }
  // Fragments and tolerant documents never reject capture on a parse error.
  const lenient = Boolean(fragment || context.tolerant);

  const edits: RedactionRange[] = [];
  const textEdits: RedactionRange[] = [];
  const fallback = fragment?.kind === 'fallback' ? fragment.text : undefined;
  const controlsOnly = fragment?.kind === 'control';
  const joinedTextRun = fallback?.joinedText ?? { spans: [], length: 0 };
  const textRun = joinedTextRun.spans;
  const sourceOffset = fallback?.sourceOffset ?? 0;
  const textScopes: TextScope[] = [];
  const lastScopeByTag = new Map<string, number>();
  const labels: Label[] = [];
  const ids = new Map<string, Field | undefined>();
  const names: Array<RedactionRange & { field: Field | Label; value: string }> = [];
  const assignment = /[ \t\n\f\r]*=[ \t\n\f\r]*(?:"([^"]*)"|'([^']*)'|([^ \t\n\f\r>]*))/dy;
  let offset = 0;
  let referenceIndex = 0;
  let cdataIndex = 0;
  const textareas: Array<Field | undefined> = [];
  let sensitiveTextareas = 0;
  let textStart = -1;
  let textEnd = -1;
  let textElement: { tag: string; start: number; forwardText: boolean } | undefined;
  let truncatedFieldStart: number | undefined;

  function addSpanEdits(target: RedactionRange[], span: DecodedSpan, ranges: readonly RedactionRange[]) {
    const { project, sourceStart } = span;
    for (const { start, end } of ranges) {
      appendRedaction(target, {
        start: project ? project(start, false) : sourceStart + start,
        end: project ? project(end, true) : sourceStart + end,
      });
    }
  }

  // Decode character references while retaining source offsets for edits.
  // Each projection consumes positions in increasing order.
  function decodeSpan(start: number, end: number, wholeValue?: string): DecodedSpan {
    const references = tokenizer.references;
    if (controlsOnly) {
      // This pass skips ordinary text and only decodes the spans it inspects.
      while (referenceIndex < references.length && references[referenceIndex]!.start < start) referenceIndex++;
    }
    if (referenceIndex === references.length || references[referenceIndex]!.start >= end) {
      return { value: html.slice(start, end), sourceStart: start, project: undefined };
    }
    const chunks: string[] = [];
    const mapping: Array<{ start: number; end: number; source: CharacterReference }> = [];
    let sourceOffset = start;
    let decodedOffset = 0;
    while (referenceIndex < references.length && references[referenceIndex]!.start < end) {
      const reference = references[referenceIndex++]!;
      if (reference.start < start || reference.end > end) throw new Error('Invalid HTML character reference span');
      if (wholeValue !== undefined) continue;
      chunks.push(html.slice(sourceOffset, reference.start), reference.decoded);
      decodedOffset += reference.start - sourceOffset;
      mapping.push({ start: decodedOffset, end: decodedOffset + reference.decoded.length, source: reference });
      decodedOffset += reference.decoded.length;
      sourceOffset = reference.end;
    }
    if (wholeValue !== undefined) return { value: wholeValue, sourceStart: start, project: undefined };
    chunks.push(html.slice(sourceOffset, end));
    let index = 0;
    let delta = start;
    const project = (point: number, endBias: boolean) => {
      let entry = mapping[index];
      while (entry && point >= entry.end) {
        delta = entry.source.end - entry.end;
        entry = mapping[++index];
      }
      return entry && point > entry.start ? (endBias ? entry.source.end : entry.source.start) : point + delta;
    };
    return { value: chunks.join(''), sourceStart: start, project };
  }

  function scanSpan(start: number, end: number, scan?: (value: string) => RedactionRange[]) {
    if (end <= start || (controlsOnly && !scan)) return;
    const span = decodeSpan(start, end);
    addSpanEdits(edits, span, scan ? scan(span.value) : context.formValueRanges?.(span.value, false) ?? scanMarkupCredentials(span.value, context));
  }

  function resolveLabel(label: Label): Field | undefined {
    const field = label.target === undefined ? label.implicit : ids.get(label.target);
    if (field?.values.size && label.nested) throw new Error('Checkpoint HTML has nested labels around a sensitive control');
    return field ?? undefined;
  }

  function matchesValue(field: Field | undefined, text: string): boolean {
    const value = normalizeLabel(text);
    return Boolean(value && value !== REDACTED && field?.values.has(value));
  }

  function closeTextScopes(first: number) {
    while (textScopes.length > first) {
      const { tag, previous, label } = textScopes.at(-1)!;
      textScopes.pop()!.end = joinedTextRun.length;
      if (tag === 'label' && label) label.end = textRun.length;
      if (previous === undefined) lastScopeByTag.delete(tag);
      else lastScopeByTag.set(tag, previous);
    }
  }

  function closeImpliedTextScopes(tag: string) {
    const latest = (...tags: string[]) => Math.max(...tags.map(name => lastScopeByTag.get(name) ?? -1));
    const closeWithin = (boundary: number, ...tags: string[]) => {
      const first = latest(...tags);
      if (first <= boundary) return;
      flushText();
      closeTextScopes(first);
    };
    // Author-supplied srcdoc can omit end tags that serialized DOM would include.
    if (closesParagraph.test(tag)) {
      closeWithin(latest('template', 'button', 'table', 'td', 'th', 'caption', 'applet', 'marquee', 'object'), 'p');
    }
    if (tag === 'li') closeWithin(latest('template', 'ol', 'ul', 'table'), 'li');
    if (tag === 'dt' || tag === 'dd') closeWithin(latest('template', 'dl', 'table'), 'dt', 'dd');
    if (/^(?:caption|col|colgroup|tbody|td|tfoot|th|thead|tr)$/.test(tag)) {
      closeWithin(latest('template', 'table'), 'td', 'th');
    }
  }

  // The whole attribute is masked, so text that repeats it has no prefix to recognize.
  function rememberAttribute(name: string, value: string) {
    if (!isSensitiveAttributeName(name)) return;
    for (const form of credentialForms(value, true)) {
      if (normalizeLabel(form).length >= DISTINCTIVE_ATTRIBUTE_LENGTH) context.unrenderedValues.add(form);
    }
  }

  // Scan joined text with markup edges as possible word boundaries. Both the
  // source edits and propagation use the same scope-limited credential spans.
  function scanTextRun() {
    if (!textRun.length) return;
    const { textCredentials } = context;
    const joinedLength = joinedTextRun.length;
    const edges = new Set<number>();
    const blockStarts = [0];
    const spanAt = textRun.length > 1 ? new Uint32Array(joinedLength) : undefined;
    const joinedText = textRun.map(({ value, joinedStart, scope }, index) => {
      if (index > 0) edges.add(joinedStart);
      if (index > 0 && (scope?.block ?? 0) !== (textRun[index - 1]!.scope?.block ?? 0)) blockStarts.push(joinedStart);
      if (spanAt) {
        if (value.length === 1) spanAt[joinedStart] = index;
        else spanAt.fill(index, joinedStart, joinedStart + value.length);
      }
      return value;
    }).join('');
    const credentials: SnapshotCredentialSpan[] | undefined = textCredentials && [];
    const limit = spanAt && ((prefixStart: number, payloadStart: number) => {
      const scope = textRun[spanAt[prefixStart]!]!.scope;
      if (scope && scope.end <= payloadStart) {
        const payloadScope = textRun[spanAt[payloadStart]!]!.scope;
        return payloadScope?.end ?? joinedLength;
      }
      return scope?.end ?? joinedLength;
    });
    const propagate = context.formValueRanges;
    const ranges = propagate ? blockStarts.flatMap((start, index) => {
      const block = joinedText.slice(start, blockStarts[index + 1]);
      return (shortCopyRanges(block, propagate) ?? propagate(block, false))
        .map(range => ({ start: start + range.start, end: start + range.end }));
    })
      : snapshotTextRedactions(joinedText, [], edges, { ranges: credentials, ...(limit && { limit }) });
    for (const credential of credentials ?? []) {
      let fragments: CheckpointTextCredential['fragments'] | undefined;
      if (spanAt) {
        const first = spanAt[credential.start]!;
        const last = spanAt[credential.end - 1]!;
        if (first !== last) {
          fragments = [];
          for (let index = first; index <= last; index++) {
            const { value, joinedStart } = textRun[index]!;
            const start = Math.max(0, credential.start - joinedStart);
            const end = Math.min(value.length, credential.end - joinedStart);
            const position = start > 0 ? 'end' : end < value.length ? 'start' : 'whole';
            fragments.push({ value: value.slice(start, end), position });
          }
        }
      }
      recordCredential(joinedText, credential, context, { fragments });
    }
    const addTextEdits = (span: JoinedTextSpan, spanRanges: RedactionRange[]) => {
      const { value, sensitive } = span;
      if (sensitive && value !== REDACTED) {
        addSpanEdits(textEdits, span, [{ start: 0, end: value.length }]);
        return;
      }
      const ranges = propagate ? spanRanges : mergeRedactions(spanRanges, addressPasswordRedactions(value));
      addSpanEdits(textEdits, span, ranges);
    };
    if (!spanAt) {
      addTextEdits(textRun[0]!, ranges);
      return;
    }
    let index = 0;
    const local: SnapshotCredentialSpan[] = [];
    const joined: RedactionRange[] = [];
    for (const span of textRun) {
      const { value, joinedStart } = span;
      const end = joinedStart + value.length;
      joined.length = 0;
      let range = ranges[index];
      while (range && range.start < end) {
        joined.push({ start: Math.max(0, range.start - joinedStart), end: Math.min(end, range.end) - joinedStart });
        if (range.end > end) break;
        range = ranges[++index];
      }
      local.length = 0;
      // A node-local match can end where the joined text has no word boundary.
      const copied = propagate && !joined.length ? shortCopyRanges(value, propagate) : undefined;
      const spanMatches = snapshotTextRedactions(value, copied ?? joined, undefined, textCredentials && { ranges: local });
      let joinedIndex = 0;
      for (const credential of local) {
        while (joined[joinedIndex] && joined[joinedIndex]!.end <= credential.start) joinedIndex++;
        const covering = joined[joinedIndex];
        if (!covering || covering.start > credential.start || covering.end < credential.end) {
          recordCredential(value, credential, context, {});
        }
      }
      addTextEdits(span, spanMatches);
    }
  }

  function scanText(start: number, end: number, scan = scanSpan) {
    const delimiters = tokenizer.cdataDelimiters;
    let delimiter = delimiters[cdataIndex];
    while (delimiter && delimiter.start < end) {
      scan(start, delimiter.start);
      start = delimiter.end;
      if (start > end) return;
      delimiter = delimiters[++cdataIndex];
    }
    scan(start, end);
  }

  function flushText() {
    if (textStart === -1) return;
    scanText(offset, textStart);
    scanText(textStart, textEnd, (start, end) => {
      if (end <= start) return;
      const sensitive = sensitiveTextareas > 0;
      if (controlsOnly && !sensitive) return;
      const span = decodeSpan(start, end);
      const { value, project } = span;
      if (sensitive) context.formValues.add(value);
      textareas.at(-1)?.body.push(value);
      if (controlsOnly) {
        if (value !== REDACTED) addSpanEdits(textEdits, span, [{ start: 0, end: value.length }]);
        return;
      }
      textRun.push({
        value, sensitive, sourceStart: start + sourceOffset,
        project: project && fallback ? (point, endBias) => sourceOffset + project(point, endBias) : project,
        scope: textScopes.at(-1) ?? fallback?.scope, joinedStart: joinedTextRun.length,
      });
      joinedTextRun.length += value.length;
    });
    offset = textEnd;
    textStart = -1;
  }

  function appendText({ location }: Token.CharacterToken) {
    if (!location || textElement?.forwardText) return;
    if (textStart !== -1 && textEnd !== location.startOffset) flushText();
    if (textStart === -1) textStart = location.startOffset;
    textEnd = location.endOffset;
  }

  function tag(token: Token.TagToken, sensitive: boolean, type: string, field?: Field, label?: Label) {
    flushText();
    const { startOffset, endOffset } = token.location!;
    scanText(offset, startOffset);
    offset = startOffset;
    for (const attr of token.attrs) {
      const nameEnd = tokenizer.attributeOffsets.get(attr)! + attr.name.length;
      assignment.lastIndex = nameEnd;
      const match = assignment.exec(html);
      const range = match?.indices?.[1] ?? match?.indices?.[2] ?? match?.indices?.[3];
      if (!range) {
        if (attr.value) throw new Error('Invalid checkpoint HTML attribute span');
        continue;
      }
      const [start, end] = range;
      // The equals sign and opening quote delimit markup. The decoded value
      // is scanned separately, with the attribute name as its assignment key.
      if (!context.formValueRanges) scanSpan(offset, nameEnd);
      if (sensitive && attr.name === 'value' && context.formValueRanges) {
        decodeSpan(start, end, attr.value);
      } else if (sensitive && attr.name === 'value') {
        // The full source span is masked. Reuse the tokenizer's decoded value
        // unless it normalized literal CR or NUL from the serialized input.
        const wholeValue = /[\r\u0000]/.test(html.slice(start, end)) ? undefined : attr.value;
        const { value } = decodeSpan(start, end, wholeValue);
        if (value && value !== REDACTED) field?.values.add(normalizeLabel(value));
        scanMarkupCredentials(value, context);
        if (type === 'hidden') context.unrenderedValues.add(value);
        if (value && (fragment || !nonRenderedInputTypes.includes(type))) context.formValues.add(value);
        if (value && value !== REDACTED) appendRedaction(edits, { start, end });
        if (!fragment && context.depth === 0 && token.tagName === 'input') context.inputRange = { start, end };
      } else {
        scanSpan(start, end, value => {
          if (field && namingAttributes.has(attr.name)) names.push({ start, end, field, value });
          if (label?.target !== undefined && attr.name === 'for') names.push({ start, end, field: label, value });
          if (token.tagName === 'iframe' && attr.name === 'srcdoc') {
            return scanHtml(value, { ...context, depth: context.depth + 1, srcdocSource: true, tolerant: lenient });
          }
          const propagate = context.formValueRanges;
          if (propagate) return (readableAttributes.has(attr.name) && shortCopyRanges(value, propagate)) || propagate(value, false);
          rememberAttribute(attr.name, value);
          // A sensitive name masks the whole value, which can still contain a recognized credential.
          const credentials = mergeRedactions(scanMarkupCredentials(value, context), addressPasswordRedactions(value));
          return snapshotAttributeRedactions(attr.name, value, credentials);
        });
      }
      offset = end;
    }
    if (!context.formValueRanges) scanSpan(offset, endOffset);
    offset = endOffset;
  }

  // A serialized text element can contain literal markup from DOM children.
  // Inspect its control candidates within the outer tokenizer's boundary.
  // Noscript fallback text also joins the surrounding run. Other text keeps
  // its outer character scan.
  function scanTextElement(end: number) {
    const { tag, start, forwardText } = textElement!;
    textElement = undefined;
    const body = html.slice(start, end);
    const maskedBody = tag === 'textarea' && textareas.at(-1);
    if (maskedBody && !context.srcdocSource) assertUnambiguousTextareaBody(body);
    flushText();
    let ranges = !maskedBody && body.includes('<') ? scanControlCandidates(body, context) : [];
    if (body && forwardText) {
      const text: FallbackText = { joinedText: joinedTextRun, sourceOffset: start, scope: textScopes.at(-1) };
      ranges = mergeRedactions(scanHtml(body, {
        ...context, depth: context.depth + 1, noscriptFragment: true,
      }, { kind: 'fallback', text }), ranges);
    }
    for (const range of ranges) {
      appendRedaction(edits, { start: start + range.start, end: start + range.end });
    }
    if (forwardText) offset = end;
  }

  function declaration(token: Token.CommentToken | Token.DoctypeToken) {
    flushText();
    const { startOffset, endOffset } = token.location!;
    scanText(offset, startOffset);
    const raw = html.slice(startOffset, endOffset);
    if ('data' in token) {
      const opening = raw.startsWith('<!--') ? 4 : 0;
      const closing = raw.endsWith('-->') ? 3 : raw.endsWith('--!>') ? 4 : raw.endsWith('>') ? 1 : 0;
      scanSpan(startOffset + opening, endOffset - closing);
    } else {
      let cursor = startOffset;
      for (const quote of raw.matchAll(/"[^"]*"|'[^']*'/g)) {
        const start = startOffset + quote.index;
        const end = start + quote[0].length;
        scanSpan(cursor, start);
        scanSpan(start + 1, end - 1);
        cursor = end;
      }
      scanSpan(cursor, raw.endsWith('>') ? endOffset - 1 : endOffset);
    }
    offset = endOffset;
  }

  // Only foreign-content boundaries affect tokenization. Skip HTML tree
  // construction, which can revisit tokens and take quadratic time.
  const foreign: Array<{
    tag: string;
    ns: htmlNames.NS;
    integration: htmlNames.NS.HTML | htmlNames.NS.MATHML | undefined;
    scopeStart: number;
    previous: number | undefined;
  }> = [];
  const foreignTags = new Map<string, number>();
  const popForeign = () => {
    const entry = foreign.pop()!;
    if (entry.previous === undefined) foreignTags.delete(entry.tag);
    else foreignTags.set(entry.tag, entry.previous);
  };
  const updateForeignNode = () => {
    const parent = foreign.at(-1);
    // CDATA depends on the node's namespace, even at an integration point.
    tokenizer.inForeignNode = Boolean(parent && parent.ns !== htmlNames.NS.HTML);
  };
  const exitForeign = () => {
    let current = foreign.at(-1);
    while (current && current.ns !== htmlNames.NS.HTML && !current.integration) {
      popForeign();
      current = foreign.at(-1);
    }
  };
  const tokenizer = new CheckpointTokenizer({ sourceCodeLocationInfo: true }, {
    onStartTag(token) {
      // A candidate inspects its own tag; later markup belongs to no control.
      if (controlsOnly && token.location!.startOffset !== 0) return;
      if (context.srcdocSource && textScopes.length && !tokenizer.inForeignNode) closeImpliedTextScopes(token.tagName);
      const type = token.attrs.find(attr => attr.name === 'type')?.value.toLowerCase() ?? '';
      const sensitive = isSensitiveFormField(token, type);
      const field: Field | undefined = sensitive && !context.formValueRanges ? { values: new Set(), body: [] } : undefined;
      if (field && !fragment && context.depth === 0 && context.liveValues?.size) {
        const { startOffset, endOffset } = token.location!;
        const live = context.liveValues.get(endOffset);
        if (live?.start === startOffset) {
          context.liveValues.delete(endOffset);
          field.values.add(normalizeLabel(live.value));
          context.formValues.add(live.value);
        }
      }
      const outerScope = textScopes.at(-1);
      const template = outerScope?.template ?? 0;
      const enclosing = outerScope?.label;
      let label: Label | undefined;
      if (token.tagName === 'label' && !controlsOnly && !context.formValueRanges) {
        flushText();
        const target = token.attrs.find(attr => attr.name === 'for')?.value;
        label = { target: target === undefined ? undefined : `${template}:${target}`, template, start: textRun.length, nested: Boolean(enclosing) };
        if (enclosing) enclosing.nested = true;
        labels.push(label);
      }
      const id = token.attrs.find(attr => attr.name === 'id')?.value;
      const labelable = labelableTags.has(token.tagName) && (token.tagName !== 'input' || type !== 'hidden');
      const key = `${template}:${id}`;
      // An explicit label resolves to the first element with that ID in its tree.
      if (id && !controlsOnly && !context.formValueRanges && !ids.has(key)) ids.set(key, labelable ? field : undefined);
      if (enclosing && enclosing.implicit === undefined && labelable) enclosing.implicit = field ?? null;
      tag(token, sensitive, type, field, label);
      if (sensitive && (fragment || token.tagName === 'textarea' || !nonRenderedInputTypes.includes(type))) {
        context.sensitiveFields.present = true;
      }
      if (fragment?.kind === 'control' && sensitive && token.tagName === 'textarea' && !fragment.textareaScope) {
        // The caller rescans this candidate through the textarea's closing tag.
        fragment.textareaBodyStart = token.location!.endOffset;
        tokenizer.pause();
        return;
      }
      let parent = foreign.at(-1);
      const entersSvg = parent?.ns === htmlNames.NS.MATHML && parent.tag === 'annotation-xml'
        && token.tagName === 'svg';
      const usesMathMlIntegration = parent?.integration === htmlNames.NS.MATHML
        && token.tagName !== 'mglyph' && token.tagName !== 'malignmark';
      let inHtml = !parent || parent.ns === htmlNames.NS.HTML
        || parent.integration === htmlNames.NS.HTML || usesMathMlIntegration || entersSvg;
      if (!inHtml && foreignContent.causesExit(token)) {
        exitForeign();
        parent = foreign.at(-1);
        inHtml = true;
      }
      let namespace = parent?.ns;
      if (inHtml) {
        if (token.tagName === 'svg') namespace = htmlNames.NS.SVG;
        else if (token.tagName === 'math') namespace = htmlNames.NS.MATHML;
        else namespace = parent ? htmlNames.NS.HTML : undefined;
      }
      // Document tags dispatched through an integration point do not open a scope.
      if (parent && inHtml && ['html', 'head', 'body'].includes(token.tagName)) return;
      const inHtmlNamespace = !namespace || namespace === htmlNames.NS.HTML;
      const opensScope = inHtmlNamespace ? !VOID_HTML_TAGS.has(token.tagName) : !token.selfClosing;
      if (opensScope && !controlsOnly) {
        const { tagName } = token;
        const previous = lastScopeByTag.get(tagName);
        lastScopeByTag.set(tagName, textScopes.length);
        textScopes.push({
          tag: tagName, end: Infinity, previous, template: tagName === 'template' ? token.location!.startOffset + 1 : template,
          block: blockTag.test(tagName) ? token.location!.startOffset + 1 : outerScope?.block ?? 0,
          label: tagName === 'template' ? undefined : label ?? enclosing,
        });
      }
      // Track source text through the closing tag, even if a foreign-content
      // breakout removes the textarea from the parser's open elements.
      if (token.tagName === 'textarea' && opensScope) {
        textareas.push(field);
        if (field) sensitiveTextareas += 1;
      }
      if (namespace && opensScope) {
        const previous = foreignTags.get(token.tagName);
        foreignTags.set(token.tagName, foreign.length);
        const adjusted = namespace === htmlNames.NS.SVG
          ? foreignContent.SVG_TAG_NAMES_ADJUSTMENT_MAP.get(token.tagName) : undefined;
        const id = adjusted ? htmlNames.getTagID(adjusted) : token.tagID;
        const integration = foreignContent.isIntegrationPoint(id, namespace, token.attrs, htmlNames.NS.HTML)
          ? htmlNames.NS.HTML : foreignContent.isIntegrationPoint(id, namespace, token.attrs, htmlNames.NS.MATHML)
            ? htmlNames.NS.MATHML : undefined;
        const scopeStart = parent && (parent.ns === htmlNames.NS.HTML) === (namespace === htmlNames.NS.HTML)
          ? parent.scopeStart : foreign.length;
        foreign.push({ tag: token.tagName, ns: namespace, integration, previous, scopeStart });
      }
      updateForeignNode();
      if (!inHtmlNamespace) return;
      const mode = token.tagName === 'noscript' && context.noscriptFragment ? undefined : HTML_TEXT_MODES.get(token.tagName);
      tokenizer.state = mode ?? TokenizerMode.DATA;
      // Fragments never recurse into nested text element bodies. The outer
      // candidate pass already covers every control opener inside them.
      if (mode && !fragment) {
        textElement = { tag: token.tagName, start: token.location!.endOffset, forwardText: token.tagName === 'noscript' };
      }
    },
    onEndTag(token) {
      if (controlsOnly && token.tagName !== 'textarea') return;
      if (textElement?.tag === token.tagName) scanTextElement(token.location!.startOffset);
      const type = token.attrs.find(attr => attr.name === 'type')?.value.toLowerCase() ?? '';
      tag(token, isSensitiveFormField(token, type), type);
      const textScope = lastScopeByTag.get(token.tagName);
      if (textScope !== undefined) closeTextScopes(textScope);
      if (token.tagName === 'textarea') {
        const field = textareas.pop();
        if (field) {
          sensitiveTextareas -= 1;
          field.values.add(normalizeLabel(field.body.join('')));
        }
      }
      if (token.tagName === 'br' || token.tagName === 'p') exitForeign();
      const index = foreignTags.get(token.tagName);
      if (index !== undefined) {
        // An end tag that crosses an open HTML/foreign boundary can be ignored
        // or reprocessed by the tree builder. Do not guess the next namespace.
        if (!lenient && index < foreign.at(-1)!.scopeStart) {
          throw new Error('Checkpoint HTML has a misnested foreign-content end tag');
        }
        while (foreign.length > index) popForeign();
      }
      updateForeignNode();
    },
    onCharacter: appendText,
    onWhitespaceCharacter: appendText,
    onNullCharacter: appendText,
    onComment: declaration,
    onDoctype: declaration,
    onEof() {},
    onParseError(error) {
      if (error.code !== ErrorCodes.eofInTag) return;
      // A serialized text element can end inside a tag in its fragment.
      // Mask the rest of an unfinished form control instead of guessing.
      if (!lenient) throw new Error('Checkpoint HTML has an unterminated tag');
      const pending = tokenizer.pendingToken;
      if (pending?.type !== Token.TokenType.START_TAG) return;
      const field = ['input', 'textarea'].includes(pending.tagName);
      // A candidate masks only its own unfinished tag. A tolerant document
      // masks after any unfinished tag's name.
      if (controlsOnly ? pending.location!.startOffset !== 0 : fragment && !field) return;
      truncatedFieldStart = pending.location!.startOffset + 1 + pending.tagName.length;
      if (field) context.sensitiveFields.present = true;
      const sensitive = isSensitiveFormField(pending, pending.attrs.find(attr => attr.name === 'type')?.value.toLowerCase() ?? '');
      for (const { name, value } of pending.attrs) {
        if (sensitive && name === 'value' && value) context.formValues.add(value);
        rememberAttribute(name, value);
        scanMarkupCredentials(value, context);
      }
    },
  });
  tokenizer.write(html, true);
  if (textElement) scanTextElement(html.length);
  flushText();
  if (truncatedFieldStart !== undefined) {
    scanText(offset, truncatedFieldStart);
    if (truncatedFieldStart < html.length) appendRedaction(edits, { start: truncatedFieldStart, end: html.length });
    offset = html.length;
  }
  scanText(offset, html.length);
  for (const field of textareas) if (field) field.values.add(normalizeLabel(field.body.join('')));
  const namingEdits = names.filter(({ field, value }) =>
    matchesValue('values' in field ? field : resolveLabel(field), value));
  for (const label of labels) {
    const field = resolveLabel(label);
    if (!field) continue;
    const parts = textRun.slice(label.start, label.end).filter(part => !part.sensitive && (part.scope?.template ?? 0) === label.template);
    if (matchesValue(field, parts.map(part => part.value).join(''))) {
      for (const part of parts) if (part.value.trim()) part.sensitive = true;
    }
  }
  if (fallback) {
    for (const scope of textScopes) scope.end = joinedTextRun.length;
    return mergeRedactions(edits, namingEdits);
  }
  if (!controlsOnly) scanTextRun();
  // Both lists are ordered. An edit from a bounded fragment can overlap an
  // edit in the outer text scan, including a sensitive textarea body.
  return mergeRedactions(mergeRedactions(edits, namingEdits), textEdits);
}
