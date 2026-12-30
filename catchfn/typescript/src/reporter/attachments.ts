import { utf8Length } from "../utils/serialization.js";
import type { ReportedAttachmentReference, CatchFnConfig } from "./types.js";

function trimAttachmentPart(text: string, isWhitespace: (character: string) => boolean): string {
  let start = 0;
  let end = text.length;
  while (start < end && isWhitespace(text.charAt(start))) start += 1;
  while (start < end && isWhitespace(text.charAt(end - 1))) end -= 1;
  return text.slice(start, end);
}

export function assertAttachmentUrl(value: string): void {
  try {
    const url = new URL(value);
    if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password) return;
  } catch {
    // The platform's parse error can include the rejected input.
  }
  throw new TypeError("Attachment URL must use HTTP(S) without credentials");
}

/** Percent escapes are bytes, not UTF-8 text: `%FF` is one byte. */
function percentDecode(text: string): Uint8Array<ArrayBuffer> {
  const encoded = new TextEncoder().encode(text);
  const result = new Uint8Array(encoded.length);
  let length = 0;
  for (let index = 0; index < encoded.length; index += 1) {
    const pair = encoded[index] === 0x25 ? String.fromCharCode(...encoded.subarray(index + 1, index + 3)) : "";
    const escape = /^[0-9a-f]{2}$/i.test(pair);
    result[length] = escape ? parseInt(pair, 16) : (encoded[index] as number);
    length += 1;
    if (escape) index += 2;
  }
  return result.slice(0, length);
}

/** Decodes as the URL parser and Fetch's `data:` rules do, so the bytes are the ones a browser opens. */
function decodeDataUrl(dataUrl: string, fallbackType: string): Blob {
  const url = trimAttachmentPart(dataUrl, (character) => character <= " ").replace(/[\t\n\r]/g, "");
  const hash = url.indexOf("#");
  const resource = hash < 0 ? url : url.slice(0, hash);
  const comma = resource.indexOf(",");
  if (!/^data:/i.test(resource) || comma < 0) throw new TypeError("Invalid attachment data URL");
  const trim = (text: string) => trimAttachmentPart(text, (character) => "\t\n\f\r ".includes(character));
  const header = trim(resource.slice("data:".length, comma));
  const base64 = /; *base64$/i.exec(header);
  let bytes = percentDecode(resource.slice(comma + 1));
  if (base64) {
    // Base64 is ASCII, so any other byte is invalid whichever way it is decoded.
    if (bytes.some((byte) => byte > 0x7f)) throw new TypeError("Invalid attachment data URL");
    const text = new TextDecoder().decode(bytes).replace(/[\t\n\f\r ]/g, "");
    try {
      bytes = Uint8Array.from(atob(text), (character) => character.charCodeAt(0));
    } catch {
      throw new TypeError("Invalid attachment data URL");
    }
  }
  return new Blob([bytes], { type: (base64 ? trim(header.slice(0, base64.index)) : header) || fallbackType });
}

// A field adds its JSON key, value and a comma to the attachment.
function fieldBytes(key: string, value: string | number | undefined): number {
  return value === undefined ? 0 : utf8Length(JSON.stringify({ [key]: value })) - 1;
}

/**
 * Decides which attachments stay inline. Data over the inline limit is
 * uploaded; other data stays inline while the payload has room, and is
 * uploaded when an uploader is configured and it has none. `used` is the size
 * of the payload without any inline data.
 */
export async function placeAttachments(
  attachments: ReportedAttachmentReference[],
  used: number,
  { maxPayloadSize, reporter, uploadAttachment }: CatchFnConfig & { maxPayloadSize: number },
  keep: { url: boolean; size: boolean },
): Promise<ReportedAttachmentReference[]> {
  const inlineLimit = reporter?.maxInlineBytes ?? 65_536;
  let total = used;
  const items = attachments.map((attachment) => {
    const blob = attachment.dataUrl ? decodeDataUrl(attachment.dataUrl, attachment.type) : undefined;
    if (!blob || !keep.size) return { entry: attachment, blob };
    total += fieldBytes("size", blob.size) - fieldBytes("size", attachment.size);
    return { entry: { ...attachment, size: blob.size }, blob };
  });

  const upload = async (item: (typeof items)[number]) => {
    if (!uploadAttachment) throw new RangeError("Attachment exceeds inline size limit; configure uploadAttachment");
    const url: unknown = (await uploadAttachment(item.blob as Blob, structuredClone(item.entry)))?.url;
    if (typeof url !== "string" || !url.trim()) throw new TypeError("Attachment upload must return a URL");
    assertAttachmentUrl(url);
    const { dataUrl: _sent, url: previous, ...rest } = item.entry;
    item.entry = keep.url ? { ...rest, url } : rest;
    total += fieldBytes("url", item.entry.url) - fieldBytes("url", previous);
  };
  // Uploads that must happen go first: their URLs take room from inline data.
  for (const item of items) if (item.blob && item.blob.size > inlineLimit) await upload(item);
  const inline = items.flatMap((item) => {
    const { dataUrl } = item.entry;
    return dataUrl ? [{ item, bytes: fieldBytes("dataUrl", dataUrl) }] : [];
  });
  for (const { bytes } of inline) total += bytes;
  if (uploadAttachment) {
    inline.sort((a, b) => a.bytes - b.bytes);
    while (total > maxPayloadSize) {
      const largest = inline.pop();
      if (!largest) break;
      total -= largest.bytes;
      await upload(largest.item);
    }
  }
  return items.map(({ entry }) => entry);
}
