import { redactHeaders, redactObject, redactString, redactUrl, safeSerialize } from 'catchfn';

const REDACTED = '[REDACTED]';
const MAX_DEPTH = 100;
/** In characters. The overlap is longer than any sensitive word. */
const NAME_PART = 1000;
const NAME_OVERLAP = 50;
const HEADER_FIELDS = new Set(['requestHeaders', 'responseHeaders']);
/** An attachment's own URL can be a presigned capability, which redaction would break. */
const ATTACHMENT_FIELDS = new Set(['url', 'dataUrl']);

type Fields = Record<string, unknown>;

export class ReportDepthError extends Error {}

/** `redactObject` drops a name over its 10 KB limit, so a long one is checked in overlapping parts. */
function isSensitive(name: string): boolean {
  const characters = name.length > NAME_PART ? [...name] : [name];
  for (let start = 0; start === 0 || start + NAME_OVERLAP < characters.length; start += NAME_PART - NAME_OVERLAP) {
    const part = characters.slice(start, start + NAME_PART).join('');
    if (redactObject({ [part]: '' })[part] !== '') return true;
  }
  return false;
}

const isPlainObject = (value: object): value is Fields => {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/** What the URL parser ignores must not hide the scheme or authority from redactUrl. */
function asParsed(value: string): string {
  // Without a pattern anchored at the end, which takes quadratic time on long runs of spaces.
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) <= 0x20) start += 1;
  while (end > start && value.charCodeAt(end - 1) <= 0x20) end -= 1;
  return value.slice(start, end).replace(/[\t\n\r]/g, '');
}

/** Names are decoded only to judge them: ordinary parameters can hold bytes that decoding would lose. */
function redactQuery(query: string): string {
  return query.split('&').map((part) => {
    const [name] = part.split('=', 1);
    const decoded = new URLSearchParams(`name=${name}`).get('name')!;
    // `redactUrl` also takes a parameter named just `key` for a secret.
    return isSensitive(decoded) || decoded.toLowerCase() === 'key' ? `${name}=${encodeURIComponent(REDACTED)}` : part;
  }).join('&');
}

/**
 * `redactUrl`, also for the query parameters whose name is a sensitive field name. The query
 * is replaced here, in one pass: `redactUrl` writes the whole URL again for every parameter.
 */
function redactReportUrl(value: string): string {
  const input = asParsed(value);
  const base = 'https://catchfn.invalid/';
  const absolute = /^[a-z][a-z0-9+.-]*:/i.test(input);
  let url: URL;
  try {
    // Without a base, "https:user@host" has the user information a browser would see.
    url = absolute ? new URL(input) : new URL(input, base);
  } catch {
    return '[REDACTED_URL]';
  }
  // As it was sent: `url.search` has other characters percent-encoded.
  const sent = /^[^?#]*\?([^#]*)/.exec(input)?.[1] ?? '';
  const query = redactQuery(sent);
  url.search = '';
  const redacted = redactUrl(
    // redactUrl reads its input against a base of its own: only a relative URL goes in as written.
    !absolute && url.origin === 'https://catchfn.invalid' ? input.split(/[?#]/, 1)[0] + url.hash : url.href,
  );
  // redactUrl also normalizes: a URL with nothing to redact stays as it was sent.
  if (query === sent && URL.canParse(redacted, base) && new URL(redacted, base).href === url.href) return value;
  const fragment = redacted.indexOf('#');
  const end = fragment < 0 ? redacted.length : fragment;
  return redacted.slice(0, end) + (query && `?${query}`) + redacted.slice(end);
}

function redactRecord(source: Fields, depth: number, kept?: Set<string>): Fields {
  return Object.fromEntries(
    Object.entries(source)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => {
        if (kept?.has(key)) return [key, value];
        return [key, isSensitive(key) ? REDACTED : redactValue(value, key, depth)];
      }),
  );
}

function redactValue(value: unknown, field: string, depth: number): unknown {
  if (depth > MAX_DEPTH) throw new ReportDepthError('Bug report is nested too deeply');
  if (typeof value === 'string') return redactString(/url|href|referr?er/i.test(field) ? redactReportUrl(value) : value);
  if (value === null || typeof value === 'boolean' || Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map((entry) => redactValue(entry, field, depth + 1));
  if (typeof value === 'object' && isPlainObject(value)) {
    const headers = HEADER_FIELDS.has(field) ? { ...value, ...redactHeaders(value as Record<string, string>) } : value;
    return redactRecord(headers, depth + 1);
  }
  // No JSON value (a Date, an Error): store the form the collectors give it.
  return redactValue(safeSerialize(value), field, depth + 1);
}

/**
 * Applies `catchfn`'s redaction to a whole report. `redactObject` bounds one entry
 * to 10 KB and five levels, so it decides field by field and nothing is cut here.
 */
export function redactReport(report: Fields): Fields {
  const { attachments, ...rest } = report;
  const result = redactRecord(rest, 1);
  if (Array.isArray(attachments)) {
    result.attachments = attachments.map((entry) => redactRecord(entry as Fields, 2, ATTACHMENT_FIELDS));
  } else if (attachments !== undefined) {
    result.attachments = attachments;
  }
  return result;
}

/** One id policy: what is stored, looked up and returned is the redacted id. */
export const redactId = redactString;
