/** The default of `maxBodyBytes`: 1 MiB. */
export const DEFAULT_MAX_BODY_BYTES = 1_048_576;

const FIRST_BUFFER_BYTES = 65_536;
const MEDIA_TYPE_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;
const MEDIA_TYPE_PARAMETER_RE = /^([!#$%&'*+\-.^_`|~0-9a-z]+)=(?:([!#$%&'*+\-.^_`|~0-9a-z]+)|"([^"\\]*)")$/;

/** Strips HTTP optional whitespace (space and tab) only; trim() would also remove field data such as U+00A0. */
export function trimOptionalWhitespace(value: string): string {
  const isOptional = (index: number) => value[index] === " " || value[index] === "\t";
  let start = 0;
  let end = value.length;
  while (start < end && isOptional(start)) start += 1;
  while (end > start && isOptional(end - 1)) end -= 1;
  return value.slice(start, end);
}

/** How a body of a declared content type is handled; undefined when the validator does not support the type. */
export function bodyKindOf(mediaType: string): "json" | "unread" | undefined {
  if (!MEDIA_TYPE_RE.test(mediaType)) return undefined;
  if (mediaType === "application/json" || mediaType.endsWith("+json")) return "json";
  return mediaType === "application/octet-stream" ? "unread" : undefined;
}

/**
 * The media type of a Content-Type header in lower case; undefined when it is malformed or names a charset other than
 * UTF-8. A quoted parameter value that holds a `;`, a quote or a backslash counts as malformed.
 */
export function readContentType(header: string): string | undefined {
  const [mediaType = "", ...parameters] = header.toLowerCase().split(";").map(trimOptionalWhitespace);
  for (const parameter of parameters) {
    if (parameter === "") continue;
    const match = MEDIA_TYPE_PARAMETER_RE.exec(parameter);
    if (!match || (match[1] === "charset" && (match[2] ?? match[3]) !== "utf-8")) return undefined;
  }
  return MEDIA_TYPE_RE.test(mediaType) ? mediaType : undefined;
}

/**
 * Reads a body of at most `limit` bytes. A stream is counted as it is read, whatever `declaredLength` says, and cancelled
 * at the chunk that passes the limit; one whose declared length is over the limit is cancelled before any read.
 */
export async function readBodyBytes(
  body: unknown,
  limit: number,
  declaredLength: number,
): Promise<Uint8Array | "too_large" | "unreadable"> {
  if (body === undefined || body === null) return new Uint8Array();
  if (typeof body === "string" || body instanceof Uint8Array) {
    // A UTF-16 unit takes at least one byte, so a longer text is refused without encoding it.
    if (body.length > limit) return "too_large";
    const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
    return bytes.length > limit ? "too_large" : bytes;
  }

  let reader: ReadableStreamDefaultReader<unknown>;
  try {
    reader = (body as ReadableStream<unknown>).getReader();
  } catch {
    return "unreadable";
  }
  const refuse = <T>(outcome: T): T => {
    // The source's own cancel handler may be slow or fail, so it is not waited for.
    void reader.cancel().catch(() => undefined);
    return outcome;
  };
  if (declaredLength > limit) return refuse("too_large" as const);
  let buffer = new Uint8Array(Math.min(limit, FIRST_BUFFER_BYTES));
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return buffer.subarray(0, size);
      if (!(value instanceof Uint8Array)) return refuse("unreadable" as const);
      const next = size + value.length;
      if (next > limit) return refuse("too_large" as const);
      if (next > buffer.length) {
        const grown = new Uint8Array(Math.min(limit, Math.max(next, 2 * buffer.length)));
        grown.set(buffer.subarray(0, size));
        buffer = grown;
      }
      buffer.set(value, size);
      size = next;
    }
  } catch {
    return refuse("unreadable" as const);
  }
}
