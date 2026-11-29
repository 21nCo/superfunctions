const schemeCharacter = /[a-z0-9+.-]/i;
const schemeStart = /[a-z]/i;
const nonWhitespace = /\S/;
const maskedUrl = "[REDACTED_URL]";

/** Distinguish a bare inline location from a function name before a separate location. */
function hasDataPayload(line: string, start: number): boolean {
  let quoted = false;
  for (let index = start; index < line.length; index += 1) {
    const character = line[index];
    if (character === "\r" || character === "\n") return false;
    if (quoted && character === "\\") {
      index += 1;
      continue;
    }
    if (character === '"') quoted = !quoted;
    if (!quoted && character === ",") return true;
    if (!quoted && character === "(") return false;
  }
  return false;
}

/** Redact whole URLs before retaining a prefix of the result. */
export function redactStack(stack: string, maxLength = Infinity, maxSourceLength = Infinity): string {
  const parts: string[] = [];
  let retained = 0;
  let copied = 0;
  let cursor = 0;
  let bareLocation = -1;

  const retain = (text: string, start: number, end: number): void => {
    const length = Math.min(end - start, maxLength - retained);
    if (length <= 0) return;
    parts.push(text.slice(start, start + length));
    retained += length;
  };

  while (cursor < stack.length && cursor < maxSourceLength && retained + cursor - copied < maxLength) {
    const character = stack[cursor]!;
    if (character === "\r" || character === "\n") bareLocation = -1;
    else if (bareLocation === -1 && character !== " " && character !== "\t") {
      bareLocation = stack.startsWith("at ", cursor) ? cursor + 3 : cursor;
      while (stack[bareLocation] === " " || stack[bareLocation] === "\t") bareLocation += 1;
    }
    if (!schemeStart.test(character)) {
      cursor += 1;
      continue;
    }
    const start = cursor++;
    // Scan a possible scheme once, even when a long run has no ://.
    while (cursor < stack.length && schemeCharacter.test(stack[cursor]!)) cursor += 1;
    const dataScheme = cursor - start === 4 && stack[cursor] === ":" && stack.slice(start, cursor).toLowerCase() === "data";
    // Only inspect a bare header once per line. In parenthesized and Firefox
    // frames the preceding delimiter already identifies the location.
    const dataUrl = dataScheme && (stack[start - 1] === "(" || stack[start - 1] === "@" ||
      (start === bareLocation && hasDataPayload(stack, cursor + 1)));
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
