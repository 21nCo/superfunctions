import { nonnegativeInteger } from "./platform.js";

const schemeCharacter = /[a-z0-9+.-]/i;
const schemeStart = /[a-z]/i;
const nonWhitespace = /\S/;

/** Start of the last one or two colon-prefixed decimal fields in a frame. */
function positionStart(text: string, end: number): number {
  let start = end;
  for (let field = 0; field < 2; field += 1) {
    let cursor = start;
    while (cursor > 0) {
      const code = text.charCodeAt(cursor - 1);
      if (code < 48 || code > 57) break;
      cursor -= 1;
    }
    if (cursor === start || text[cursor - 1] !== ":") break;
    if (start - cursor > 16 || nonnegativeInteger(Number(text.slice(cursor, start))) === undefined) return end;
    start = cursor - 1;
  }
  return start;
}

/** Redact whole URLs before retaining a prefix of the result. */
export function redactStack(stack: string, maxLength = Infinity): string {
  const parts: string[] = [];
  let redactedLength = 0;
  let copied = 0;
  let cursor = 0;
  let lineStart = 0;
  while (cursor < stack.length && redactedLength + cursor - copied < maxLength) {
    const current = stack[cursor]!;
    if (!schemeStart.test(current)) {
      cursor += 1;
      if (current === "\n" || current === "\r") lineStart = cursor;
      continue;
    }
    const start = cursor++;
    // Scan a possible scheme once, even when a long run has no ://.
    while (cursor < stack.length && schemeCharacter.test(stack[cursor]!)) cursor += 1;
    if (!stack.startsWith("://", cursor) || !nonWhitespace.test(stack[cursor + 3] ?? "")) continue;

    cursor += 3;
    let parentheses = 0;
    let hasPath = false;
    let ambiguous = false;
    while (cursor < stack.length && nonWhitespace.test(stack[cursor]!)) {
      const character = stack[cursor];
      if (character === "(") parentheses += 1;
      if (character === ")") parentheses -= 1;
      if (character === "/") hasPath = true;
      if (character === "?" || character === "#" || character === "@" || character === "%" ||
          (character === ":" && stack.startsWith("://", cursor))) ambiguous = true;
      cursor += 1;
    }
    // A V8 frame can append closing parentheses. Keep balanced pairs in the URL.
    let urlEnd = cursor;
    while (parentheses < 0 && stack[urlEnd - 1] === ")") {
      urlEnd -= 1;
      parentheses += 1;
    }
    let position = urlEnd;
    if (hasPath && !ambiguous) {
      let frameEnd = cursor;
      while (stack[frameEnd] === " " || stack[frameEnd] === "\t") frameEnd += 1;
      if (frameEnd === stack.length || stack[frameEnd] === "\r" || stack[frameEnd] === "\n") {
        // The terminal URL of a recognized frame can carry coordinates.
        // Credentials and ambiguous URL components have no reliable boundary
        // with them. In those cases the entire token is masked.
        const prefix = stack.slice(lineStart, start);
        if ((/^[\t ]*at /.test(prefix) && (prefix.endsWith(" ") || prefix.endsWith("(")))
          || /^[^\s@]*@$/.test(prefix)) position = positionStart(stack, urlEnd);
      }
    }
    // No component of a URL can become newly visible after an earlier URL
    // shrinks. In particular a nested URL may sit anywhere in its path.
    const marker = "[REDACTED_URL]";
    parts.push(stack.slice(copied, start), marker, stack.slice(position, cursor));
    redactedLength += start - copied + marker.length + cursor - position;
    copied = cursor;
  }

  const tail = stack.slice(copied, copied + Math.max(0, maxLength - redactedLength));
  if (copied === 0) return tail;
  parts.push(tail);
  return parts.join("").slice(0, maxLength);
}
