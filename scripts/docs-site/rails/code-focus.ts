// Keyboard scrolling for code blocks, until @docsfn/svelte makes them focusable itself (DOC-37).
// A code block scrolls sideways when a line is wider than the column (always on a phone), and
// Safari never focuses a scrolling element on its own, so keyboard users could not reach the
// cut-off code. This gives every DocsFn code block tabindex="0", including blocks a content tab
// renders later, as scroll-tables.ts does for tables.
const CODE = 'pre[data-docsfn-code="true"]:not([tabindex])';

export function makeCodeFocusable(root: ParentNode): void {
  for (const pre of root.querySelectorAll<HTMLElement>(CODE)) pre.tabIndex = 0;
}

/** Makes code blocks under root focusable now and whenever new ones render; returns a stop function. */
export function watchCodeFocus(root: Element): () => void {
  makeCodeFocusable(root);
  const observer = new MutationObserver(() => makeCodeFocusable(root));
  observer.observe(root, { childList: true, subtree: true });
  return () => observer.disconnect();
}
