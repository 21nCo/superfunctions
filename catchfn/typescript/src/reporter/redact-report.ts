import { redactHeaders, redactObject, redactString, redactUrl, type NetworkCollectorOptions } from "../index.js";
import { MAX_ENTRY_BYTES, truncateToBytes } from "../utils/serialization.js";
import { assertAttachmentUrl } from "./attachments.js";
import type { ReportedAttachmentReference, BugIntegrationHint } from "./types.js";

type Fields = Record<string, unknown>;
type HeaderOptions = Pick<NetworkCollectorOptions, "allowedHeaders" | "blockedHeaders">;

const REDACTED = "[REDACTED]";
const URL_FIELD = /url|href/i;
// The reporter's own values: replacing them would break the report, not hide anything.
const KEPT = new Set(["id", "timestamp", "severity"]);
// Fields with a fixed shape. A sensitive one is left out, so the rest keeps the shape WatchFn accepts.
const RECORDS = new Set(["user", "metadata", "deviceInfo", "featureFlags"]);
const LISTS = new Set(["steps", "tags", "breadcrumbs", "consoleLogs", "networkRequests", "attachments"]);
const TIMING_FIELDS = new Map([
  ["breadcrumbs", new Map([["timestamp", "timestamp"]])],
  ["consoleLogs", new Map([["timestamp", "ts"]])],
  ["networkRequests", new Map([["timestamp", "timestamp"], ["duration", "durationMs"], ["durationMs", "duration"]])],
]);
// WatchFn's BotFn store uses these project names when it registers routes.
const GITHUB_PROJECT = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const LINEAR_PROJECT = /^[A-Za-z0-9_-]{1,128}$/;
// Match literal and encoded digits without consuming digits inside other percent escapes.
const URL_DIGIT = String.raw`(?:%3\d|(?<!%|%[\da-f])\d)`;
// These characters match \s before a URL percent-encodes them.
const WHITESPACE = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
const ENCODED_WHITESPACE = Array.from(WHITESPACE, (character) => encodeURIComponent(character)).join("|");
const URL_CARD = new RegExp(String.raw`(?<!%3\d)(?:(?<!\w)|(?<=%[\da-f]{2}))${URL_DIGIT}{4}(?:(?:[\s+-]|%2D|${ENCODED_WHITESPACE})?${URL_DIGIT}{4}){3}(?!\w|%3\d)`, "gi");

export function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function set(target: Fields, key: string, value: unknown): void {
  // An own `__proto__` key stays data.
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Rejects anything but a route, so provider credentials never enter a report. */
export function integrationHint(value: BugIntegrationHint | undefined): BugIntegrationHint | undefined {
  if (value === undefined) return undefined;
  const { target, project } = Object.assign({ __proto__: null }, value);
  const valid = isRecord(value) &&
    Object.keys(value).every((key) => key === "target" || key === "project") &&
    (target === undefined || target === "github" || target === "linear") &&
    (project === undefined || (typeof project === "string" && project.length <= 200 && project === project.trim() &&
      ((target !== "linear" && GITHUB_PROJECT.test(project)) || (target !== "github" && LINEAR_PROJECT.test(project)))));
  if (!valid) throw new TypeError("Invalid issue integration hint; configure provider credentials on the server");
  return { target, project };
}

/** Own enumerable fields that hold something, each read once. */
function fields(source: object): Array<[string, unknown]> {
  return Object.keys(source).flatMap((key): Array<[string, unknown]> => {
    let value: unknown;
    try {
      value = (source as Fields)[key];
    } catch {
      value = "[Unserializable]";
    }
    return value === undefined ? [] : [[key, value]];
  });
}

/**
 * Applies the package's redaction to a whole report. `redactObject` bounds one
 * entry to 10 KB, so each field, breadcrumb and header map is an entry of its
 * own and a long report is not cut. The result shares nothing with the input.
 */
export class ReportRedactor {
  readonly #patterns: RegExp[];

  constructor(sensitiveFields: string[], private readonly headerOptions: HeaderOptions = {}) {
    this.#patterns = sensitiveFields.map((field) => new RegExp(field, "i"));
  }

  isSensitive(name: string): boolean {
    return redactObject({ [name]: "" }, this.#patterns)[name] !== "";
  }

  /** A report, or a part of one, by its field names. */
  report<T extends object>(source: T): T {
    const result: Fields = {};
    for (const [key, value] of fields(source)) {
      if (KEPT.has(key)) {
        set(result, key, typeof value === "number" ? value : String(value));
      } else if (key === "integration") {
        set(result, key, this.#route(value));
      } else if (LISTS.has(key) || RECORDS.has(key)) {
        if (value === null || this.isSensitive(key)) continue;
        if (LISTS.has(key) !== Array.isArray(value) || typeof value !== "object") throw new TypeError(`Bug report ${key} has the wrong type`);
        set(result, key, Array.isArray(value) ? Array.from({ length: value.length }, (_, index) => this.#listEntry(key, value[index])) : this.#record(value, key));
      } else {
        set(result, key, this.isSensitive(key) ? REDACTED : this.#value(key, value, key === "title" || key === "description"));
      }
    }
    return result as T;
  }

  /** A routing hint is sent exactly as given or refused: a masked one could name another destination. */
  #route(hint: unknown): Fields {
    const own = isRecord(hint) ? Object.fromEntries(fields(hint)) : hint;
    const route = fields(integrationHint(own as BugIntegrationHint) ?? {});
    if (["integration", ...route.map(([key]) => key)].some((key) => this.isSensitive(key))) {
      throw new TypeError("Issue integration hint has a sensitive routing field");
    }
    return Object.fromEntries(route);
  }

  #listEntry(list: string, entry: unknown): unknown {
    if (list === "steps" || list === "tags") return redactString(String(entry));
    if (!isRecord(entry)) throw new TypeError(`Bug report ${list} has an invalid entry`);
    if (list === "attachments") return this.#attachment(entry);
    // Only these fields: a hook's own console entry must not carry argument values either.
    if (list === "consoleLogs") return this.#record({ level: entry.level, argumentCount: entry.argumentCount, timestamp: entry.timestamp }, list);
    return this.#record(entry, list);
  }

  #record(source: object, parent?: string): Fields {
    const result: Fields = {};
    const timing = TIMING_FIELDS.get(parent ?? "");
    for (const [key, value] of fields(source)) {
      const headers = parent === "networkRequests" && (key === "requestHeaders" || key === "responseHeaders");
      const alias = timing?.get(key);
      if (this.isSensitive(key) || (alias && alias !== key && this.isSensitive(alias))) {
        if (!headers && !alias) set(result, key, REDACTED);
      } else if (headers) {
        if (!isRecord(value)) throw new TypeError(`Bug report ${key} has the wrong type`);
        set(result, key, this.#headers(value));
      } else {
        set(result, key, this.#value(key, value));
      }
    }
    return result;
  }

  #headers(source: Fields): Fields {
    const has = (list: string[], name: string) => list.some((header) => header.toLowerCase() === name.toLowerCase());
    const { allowedHeaders, blockedHeaders = [] } = this.headerOptions;
    const kept = fields(source)
      .filter(([name]) => !has(blockedHeaders, name) && (!allowedHeaders || has(allowedHeaders, name)))
      .map(([name, value]) => [name, /^referer$/i.test(name) ? this.#url(String(value)) : String(value)] as const);
    return this.#record(redactHeaders(Object.fromEntries(kept)));
  }

  /**
   * An attachment's URL can be a presigned capability and its data URL holds
   * encoded bytes: rewriting either would break it. A sensitive one is left out.
   */
  #attachment(source: Fields): ReportedAttachmentReference {
    const result: Fields = {};
    for (const [key, value] of fields(source)) {
      const exact = key === "url" || key === "dataUrl";
      if (exact) {
        if (typeof value !== "string") throw new TypeError(`Attachment ${key} must be a string`);
        if (this.isSensitive(key)) continue;
        if (key === "url") assertAttachmentUrl(value);
        set(result, key, value);
      } else if (!this.isSensitive(key)) {
        set(result, key, this.#value(key, value));
      } else if (key !== "size") {
        set(result, key, REDACTED);
      }
    }
    return result as unknown as ReportedAttachmentReference;
  }

  #value(field: string, value: unknown, whole = false): unknown {
    if (typeof value === "string") {
      const redacted = URL_FIELD.test(field) ? this.#url(value) : redactString(value);
      return whole ? redacted : (truncateToBytes(redacted, MAX_ENTRY_BYTES) ?? "");
    }
    if (typeof value !== "object" || value === null) return redactObject(value);
    return this.#nestedUrls(field, redactObject(value, this.#patterns));
  }

  /** `redactObject` does not apply `sensitiveFields` to URLs, so its URLs get the stricter pass too. */
  #nestedUrls(field: string, value: unknown): unknown {
    if (typeof value === "string") return URL_FIELD.test(field) ? this.#url(value) : value;
    if (Array.isArray(value)) return value.map((entry) => this.#nestedUrls(field, entry));
    if (!isRecord(value)) return value;
    const result: Fields = {};
    for (const [key, entry] of fields(value)) set(result, key, this.#nestedUrls(key, entry));
    return result;
  }

  /** `redactUrl`, with query and fragment parameters also following the field-name rules. */
  #url(url: string): string {
    // What the URL parser ignores must not hide the scheme or authority from redactUrl.
    // eslint-disable-next-line no-control-regex
    const input = url.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "").replace(/[\t\n\r]/g, "");
    const hash = input.indexOf("#");
    const base = hash < 0 ? input : input.slice(0, hash);
    const fragment = hash < 0 ? "" : input.slice(hash + 1);
    const names = (text: string) => [...new URLSearchParams(text).keys()].filter((name) => this.isSensitive(name));
    const query = base.includes("?") ? names(base.slice(base.indexOf("?") + 1)) : [];
    // A fragment can be parameters (`#state=x`) or a route with a query (`#/page?state=x`).
    const inFragment = [fragment, fragment.slice(fragment.indexOf("?") + 1)].some((part) => part.includes("=") && names(part).length > 0);
    return redactUrl(inFragment ? `${base}#${REDACTED}` : input, query).replace(URL_CARD, "XXXX-XXXX-XXXX-XXXX");
  }
}
