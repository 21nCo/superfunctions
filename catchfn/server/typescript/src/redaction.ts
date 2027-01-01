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

/** `redactUrl`, also for the query parameters whose name is a sensitive field name. */
function redactReportUrl(value: string): string {
  // What the URL parser ignores must not hide the scheme or authority from redactUrl.
  // eslint-disable-next-line no-control-regex
  const input = value.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '').replace(/[\t\n\r]/g, '');
  const base = 'https://catchfn.invalid/';
  const absolute = /^[a-z][a-z0-9+.-]*:/i.test(input);
  let url: URL;
  try {
    // Without a base, "https:user@host" has the user information a browser would see.
    url = absolute ? new URL(input) : new URL(input, base);
  } catch {
    return '[REDACTED_URL]';
  }
  const redacted = redactUrl(
    // redactUrl reads its input against a base of its own: only a relative URL goes in as written.
    !absolute && url.origin === 'https://catchfn.invalid' ? input : url.href,
    [...url.searchParams.keys()].filter(isSensitive),
  );
  // redactUrl also normalizes: a URL with nothing to redact stays as it was sent.
  return URL.canParse(redacted, base) && new URL(redacted, base).href === url.href ? value : redacted;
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
  if (typeof value === 'string') return redactString(/url|href/i.test(field) ? redactReportUrl(value) : value);
  if (value === null || typeof value === 'boolean' || Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map((entry) => redactValue(entry, field, depth + 1));
  if (typeof value === 'object' && isPlainObject(value)) {
    const headers = HEADER_FIELDS.has(field) ? { ...value, ...redactHeaders(value as Record<string, string>) } : value;
    return redactRecord(headers, depth + 1);
  }
  // No JSON value (a Date, an Error, NaN): store the form the collectors give it.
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
