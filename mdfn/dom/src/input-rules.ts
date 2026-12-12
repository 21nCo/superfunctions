import { InputRule, inputRules, textblockTypeInputRule, undoInputRule, wrappingInputRule } from "prosemirror-inputrules";
import type { MarkType } from "prosemirror-model";
import type { EditorState, Plugin as PmPlugin, Transaction } from "prosemirror-state";
import { mdfnSchema } from "./schema";

export { undoInputRule };

const { nodes, marks } = mdfnSchema;
// The character before an opening marker: none, or something that is neither a marker, an escape nor (for `_`) a word character.
const before = (character: string, word = false): string => `(^|[^${character}${word ? "\\p{L}\\p{N}\\p{M}_" : ""}\\\\])`;
// Text that starts and ends with a non-space character, and does not end in an escape, so `a * b * c` and `*a\*` are not emphasis.
const inner = (character: string): string => `([^${character}\\s\\\\]|[^${character}\\s](?:[^${character}]*[^${character}\\s\\\\]))`;
const markPattern = (character: string, count: number, word = false): RegExp => {
  const marker = `[${character}]`.repeat(count);
  return new RegExp(`${before(character, word)}${marker}${inner(character)}${marker}$`, "u");
};

// The library only looks at the marks at the caret, so check the whole matched range and any pending code mark too.
function touchesCode(state: EditorState, from: number, to: number): boolean {
  if (state.storedMarks?.some((mark) => mark.type === marks.code)) return true;
  return state.doc.rangeHasMark(from, to, marks.code);
}

// Typing the closing marker turns `<marker>text<marker>` into text carrying the mark. The typed marker
// is not in the document yet, so the document holds the opening marker, the text and all but the last closing character.
// Only the markers are removed: marks, links and inline objects inside the text stay as they are.
function markRule(pattern: RegExp, mark: MarkType, markerLength: number): InputRule {
  const rule = new InputRule(pattern, (state, match, start, end): Transaction | null => {
    const [, prefix] = match;
    // A selection being replaced is left to the editor.
    if (!state.selection.empty) return null;
    const $end = state.doc.resolve(end);
    // The marks in effect where the user is typing: pending marks win over the character before the caret.
    const effective = state.storedMarks ?? $end.marks();
    // Inside an existing mark of the same kind the characters stay literal.
    if (effective.some((existing) => existing.type === mark)) return null;
    if (touchesCode(state, start, end)) return null;
    const open = start + prefix.length;
    const closeFrom = end - (markerLength - 1);
    const contentFrom = open + markerLength;
    // Inline code holds plain text only.
    if (mark === marks.code) {
      let plain = true;
      state.doc.nodesBetween(contentFrom, closeFrom, (node) => { if (node.isInline && (!node.isText || node.marks.length > 0)) plain = false; });
      if (!plain) return null;
    }
    const tr = state.tr.delete(closeFrom, end).delete(open, contentFrom);
    tr.addMark(open, open + (closeFrom - contentFrom), mark.create());
    // Text typed next continues outside the mark.
    return tr.setStoredMarks(effective);
  }, { inCodeMark: false });
  return rule;
}

// Block syntax stays literal inside table cells: GFM cells hold inline text only.
function outsideTables(rule: InputRule): InputRule {
  const { match, handler } = rule as unknown as { match: RegExp; handler: (...args: never[]) => Transaction | null };
  return new InputRule(match, (state, matched, from, to) => {
    if (touchesCode(state, from, to)) return null;
    const $from = state.doc.resolve(from);
    for (let depth = $from.depth; depth > 0; depth -= 1) if ($from.node(depth).type === nodes.table_cell || $from.node(depth).type === nodes.table_header) return null;
    return (handler as (...args: unknown[]) => Transaction | null)(state, matched, from, to);
  }, { inCodeMark: false });
}

function taskRule(): InputRule {
  return new InputRule(/^\[([ xX])\]\s$/, (state, match, start, end): Transaction | null => {
    const $start = state.doc.resolve(start);
    if (touchesCode(state, start, end)) return null;
    // Only the first paragraph of a list item can become a task.
    if ($start.depth < 2 || $start.node(-1).type !== nodes.list_item || $start.index(-1) !== 0) return null;
    return state.tr.delete(start, end).setNodeMarkup($start.before(-1), undefined, { ...$start.node(-1).attrs, checked: match[1] !== " " });
  }, { inCodeMark: false });
}

const noCode = (rule: InputRule): InputRule => { rule.inCodeMark = false; return rule; };

/** Markdown typing shortcuts for the visual editor: marks (`*a*`, `**a**`, `_a_`, `__a__`, `~~a~~`, `` `a` ``) and block prefixes (`# `, `> `, `- `, `1. `, `[ ] `). */
export function markdownInputRules(isReadOnly: () => boolean): PmPlugin {
  const plugin = inputRules({
    rules: [
      markRule(markPattern("*", 2), marks.strong, 2),
      markRule(markPattern("_", 2, true), marks.strong, 2),
      markRule(markPattern("*", 1), marks.em, 1),
      markRule(markPattern("_", 1, true), marks.em, 1),
      markRule(markPattern("~", 2), marks.strike, 2),
      markRule(/(^|[^`\\])`([^`]+)`$/u, marks.code, 1),
      outsideTables(noCode(textblockTypeInputRule(/^(#{1,6})\s$/, nodes.heading, (match) => ({ level: match[1].length })))),
      // A quote typed right after another one stays separate: they would merge when the source is read back.
      outsideTables(noCode(wrappingInputRule(/^\s*>\s$/, nodes.blockquote, undefined, () => false))),
      outsideTables(noCode(wrappingInputRule(/^\s*([-+*])\s$/, nodes.bullet_list))),
      outsideTables(noCode(wrappingInputRule(/^(\d{1,9})\.\s$/, nodes.ordered_list, (match) => ({ order: Number(match[1]) }), (match, node) => node.childCount + node.attrs.order === Number(match[1])))),
      taskRule(),
    ],
  });
  const props = plugin.props as { handleTextInput?: NonNullable<PmPlugin["props"]["handleTextInput"]> };
  const handleTextInput = props.handleTextInput;
  // Read-only editors never format typed text, and typing over a selection is left to the editor; the check is live because `setReadOnly` can flip it.
  // The plugin object itself must stay: the rules store their undo record under it.
  props.handleTextInput = (view, from, to, text, deflt) => !isReadOnly() && from === to && !!handleTextInput?.call(plugin, view, from, to, text, deflt);
  return plugin;
}
