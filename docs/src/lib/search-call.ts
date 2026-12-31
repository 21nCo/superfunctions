export function endOfCall(query: string, start: number) {
  if (query[start] !== "(") return;
  let depth = 0;
  // Skip quoted arguments while looking for the closing parenthesis.
  for (const { 0: token, index } of query.slice(start).matchAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[()]/gs)) {
    if (token === "(") depth += 1;
    if (token === ")" && --depth === 0) return start + index + 1;
  }
}

export function callSignature(name: string, args: string) {
  const normalized = args.replace(/\s+/g, "");
  if (normalized !== "()") return name.toLowerCase() + normalized;
}
