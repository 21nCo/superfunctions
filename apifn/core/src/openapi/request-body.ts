/** The default of `maxBodyBytes`: 1 MiB. */
export const DEFAULT_MAX_BODY_BYTES = 1_048_576;

/** The size of the parts a stream is collected in. */
const PART_BYTES = 65_536;
const MEDIA_TYPE_RE = /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/;
/** One parameter of a media type, which may be empty, with the spaces around it. */
const PARAMETER_RE = /;[ \t]*(?:([!#$%&'*+\-.^_`|~0-9a-z]+)=([!#$%&'*+\-.^_`|~0-9a-z]+|"(?:[^"\\]|\\.)*"))?[ \t]*/y;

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
export function bodyKindOf(declared: string): "json" | "unread" | undefined {
  if (!MEDIA_TYPE_RE.test(declared)) return undefined;
  const mediaType = declared.toLowerCase();
  if (mediaType === "application/json" || mediaType.endsWith("+json")) return "json";
  return mediaType === "application/octet-stream" ? "unread" : undefined;
}

/** The media type of a Content-Type header in lower case; undefined when it is malformed or its charset is not UTF-8. */
export function readContentType(header: string): string | undefined {
  const text = header.toLowerCase();
  const end = text.includes(";") ? text.indexOf(";") : text.length;
  PARAMETER_RE.lastIndex = end;
  while (PARAMETER_RE.lastIndex < text.length) {
    const match = PARAMETER_RE.exec(text);
    if (!match || (match[1] === "charset" && match[2]!.replace(/\\(.)|"/g, "$1") !== "utf-8")) return undefined;
  }
  const mediaType = trimOptionalWhitespace(text.slice(0, end));
  return MEDIA_TYPE_RE.test(mediaType) ? mediaType : undefined;
}

/** A Uint8Array of any realm. */
const isBytes = (value: unknown): value is Uint8Array =>
  ArrayBuffer.isView(value) && (value as Uint8Array)[Symbol.toStringTag] === "Uint8Array";

/**
 * Reads a body of at most `limit` bytes into an array of its own. A stream is counted as it is read and cancelled at the
 * chunk that passes the limit, or before any read when `declaredTooLarge`. Never more than the limit and one chunk or
 * part of the body is held.
 */
export async function readBodyBytes(
  body: unknown,
  limit: number,
  declaredTooLarge: boolean,
): Promise<Uint8Array | "too_large" | "unreadable"> {
  if (body === undefined || body === null) return new Uint8Array();
  if (typeof body === "string" || isBytes(body)) {
    // A UTF-16 unit takes at least one byte, so a longer text is refused without encoding it.
    if (body.length > limit) return "too_large";
    const bytes = typeof body === "string" ? new TextEncoder().encode(body) : new Uint8Array(body);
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
  if (declaredTooLarge) return refuse("too_large" as const);
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!isBytes(value)) return refuse("unreadable" as const);
      if (size + value.length > limit) return refuse("too_large" as const);
      for (let from = 0; from < value.length; ) {
        const offset = size % PART_BYTES;
        if (offset === 0) parts.push(new Uint8Array(PART_BYTES));
        const piece = value.subarray(from, from + PART_BYTES - offset);
        parts[parts.length - 1]!.set(piece, offset);
        from += piece.length;
        size += piece.length;
      }
    }
  } catch {
    return refuse("unreadable" as const);
  }
  const bytes = new Uint8Array(size);
  for (let at = 0; at < size; at += PART_BYTES) bytes.set(parts.shift()!.subarray(0, size - at), at);
  return bytes;
}
