/** Escape untrusted text for Markdown table cells and inline prose, as the 0.1 renderer does. */
export function escape(value: string): string {
  return value.replace(/[\\`*_{}[\]()#+.!|<>]/g, "\\$&").replace(/[\r\n\t]/g, " ").replaceAll("@", "&#64;");
}

/** Inline code that cannot be closed early by the value it shows. */
export function code(value: string): string {
  const text = value.replace(/[\r\n\t]/g, " ");
  let longestRun = 0;
  for (const [run] of text.matchAll(/`+/g)) longestRun = Math.max(longestRun, run.length);
  const fence = "`".repeat(longestRun + 1);
  return `${fence}${fence.length > 1 || text.startsWith("`") || text.endsWith("`") ? ` ${text} ` : text}${fence}`;
}

const LINE_SEPARATOR = "\n";

export function joinMarkdownLines(lines: Iterable<string>): string {
  return [...lines].join(LINE_SEPARATOR);
}

/** The pieces whose concatenation is `joinMarkdownLines(lines)`. */
export function* markdownChunks(lines: Iterable<string>): Generator<string> {
  let first = true;
  for (const line of lines) {
    if (!first) yield LINE_SEPARATOR;
    first = false;
    yield line;
  }
}
