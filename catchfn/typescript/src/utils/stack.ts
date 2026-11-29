const schemeCharacter = /[a-z0-9+.-]/i;
const schemeStart = /[a-z]/i;
const nonWhitespace = /\S/;
const maskedUrl = "[REDACTED_URL]";

/** Redact whole URLs before retaining a prefix of the result. */
export function redactStack(stack: string, maxLength = Infinity, maxSourceLength = Infinity): string {
  const parts: string[] = [];
  let retained = 0;
  let copied = 0;
  let cursor = 0;

  const retain = (text: string, start: number, end: number): void => {
    const length = Math.min(end - start, maxLength - retained);
    if (length <= 0) return;
    parts.push(text.slice(start, start + length));
    retained += length;
  };

  while (cursor < stack.length && cursor < maxSourceLength && retained + cursor - copied < maxLength) {
    if (!schemeStart.test(stack[cursor]!)) {
      cursor += 1;
      continue;
    }
    const start = cursor++;
    // Scan a possible scheme once, even when a long run has no ://.
    while (cursor < stack.length && schemeCharacter.test(stack[cursor]!)) cursor += 1;
    let dataUrl = false;
    if (cursor - start === 4 && stack[cursor] === ":" && stack.slice(start, cursor).toLowerCase() === "data") {
      let content = cursor + 1;
      while (stack[content] === " " || stack[content] === "\t") content += 1;
      const next = stack[content];
      // A function name can end in "data:" immediately before its separate
      // parenthesized location. A URL itself can contain quoted or spaced
      // MIME parameters, so avoid interpreting its header.
      dataUrl = next !== undefined && next !== "(" && next !== "\r" && next !== "\n";
    }
    if (!dataUrl && (!stack.startsWith("://", cursor) || !nonWhitespace.test(stack[cursor + 3] ?? ""))) continue;

    cursor += dataUrl ? 1 : 3;
    let parentheses = 0;
    // Literal whitespace can be part of inline data. Mask the remainder of
    // that frame from the scheme, including any inline module source.
    while (cursor < stack.length && (dataUrl
      ? stack[cursor] !== "\r" && stack[cursor] !== "\n"
      : nonWhitespace.test(stack[cursor]!))) {
      if (stack[cursor] === "(") parentheses += 1;
      if (stack[cursor] === ")") parentheses -= 1;
      cursor += 1;
    }
    // Keep a single delimiter from a parenthesized frame within the original
    // prefix. Digits within a URL token can be URL content or coordinates.
    const hasFrameClose = stack[start - 1] === "(" && parentheses < 0 && stack[cursor - 1] === ")" && cursor <= maxSourceLength;
    retain(stack, copied, start);
    retain(maskedUrl, 0, maskedUrl.length);
    if (hasFrameClose) retain(stack, cursor - 1, cursor);
    copied = cursor;
  }

  retain(stack, copied, Math.min(stack.length, maxSourceLength));
  return parts.join("");
}
