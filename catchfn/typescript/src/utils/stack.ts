const schemeCharacter = /[a-z0-9+.-]/i;
const schemeStart = /[a-z]/i;
const nonWhitespace = /\S/;
const maskedUrl = "[REDACTED_URL]";

/** Redact whole URLs before retaining a prefix of the result. */
export function redactStack(stack: string, maxLength = Infinity, maxSourceLength = Infinity): string {
  const parts: string[] = [];
  const sourceLimit = Math.min(stack.length, maxSourceLength);
  let retained = 0;
  let copied = 0;
  let cursor = 0;

  const retain = (text: string, start: number, end: number): void => {
    const length = Math.min(end - start, maxLength - retained);
    if (length <= 0) return;
    parts.push(text.slice(start, start + length));
    retained += length;
  };

  while (cursor < sourceLimit && retained + cursor - copied < maxLength) {
    if (!schemeStart.test(stack[cursor]!)) {
      cursor += 1;
      continue;
    }
    const start = cursor++;
    // A scheme-like run or URL delimiter interrupted by the cutoff may
    // be the start of a URL. Mask it without inspecting discarded text.
    while (cursor < sourceLimit && schemeCharacter.test(stack[cursor]!)) cursor += 1;
    const possibleDelimiter = cursor < sourceLimit && cursor + 3 >= sourceLimit && stack[cursor] === ":" &&
      "://".startsWith(stack.slice(cursor, sourceLimit));
    if (sourceLimit < stack.length &&
        (cursor === sourceLimit || possibleDelimiter)) {
      retain(stack, copied, start);
      retain(maskedUrl, 0, maskedUrl.length);
      return parts.join("");
    }
    // Inline source can contain unescaped spaces, quotation marks and
    // frame-like text. Treat data: conservatively even in a frame label.
    const dataUrl = cursor - start === 4 && stack[cursor] === ":" && stack.slice(start, cursor).toLowerCase() === "data";
    if (!dataUrl && (!stack.startsWith("://", cursor) || !nonWhitespace.test(stack[cursor + 3] ?? ""))) continue;

    cursor += dataUrl ? 1 : 3;
    let parentheses = 0;
    // Literal whitespace can be part of inline data. Mask the remainder of
    // that frame from the scheme, including any inline module source.
    while (cursor < sourceLimit && (dataUrl
      ? stack[cursor] !== "\r" && stack[cursor] !== "\n"
      : nonWhitespace.test(stack[cursor]!))) {
      if (stack[cursor] === "(") parentheses += 1;
      if (stack[cursor] === ")") parentheses -= 1;
      cursor += 1;
    }
    // Keep a single delimiter from a parenthesized frame within the original
    // prefix. Digits within a URL token can be URL content or coordinates.
    const tokenEnded = cursor < sourceLimit || cursor === stack.length;
    const hasFrameClose = tokenEnded && stack[start - 1] === "(" && parentheses < 0 && stack[cursor - 1] === ")";
    retain(stack, copied, start);
    retain(maskedUrl, 0, maskedUrl.length);
    if (hasFrameClose) retain(stack, cursor - 1, cursor);
    copied = cursor;
  }

  retain(stack, copied, sourceLimit);
  return parts.join("");
}
