import { InputRule, inputRules, textblockTypeInputRule, undoInputRule, wrappingInputRule } from "prosemirror-inputrules";
import type { MarkType } from "prosemirror-model";
import type { Plugin as PmPlugin, Transaction } from "prosemirror-state";
import { mdfnSchema } from "./schema";

export { undoInputRule };

const { nodes, marks } = mdfnSchema;
const wordless = (character: string): string => `(^|[^${character}\\\\])`;
// Text that starts and ends with a non-space character, so `a * b * c` is not emphasis.
const inner = (character: string): string => `([^${character}\\s](?:[^${character}]*[^${character}\\s])?)`;

// Typing the closing marker turns `<marker>text<marker>` into text carrying the mark. The typed marker
// itself is not in the document yet, so the replaced range runs from the opening marker to the caret.
function markRule(pattern: RegExp, mark: MarkType): InputRule {
  return new InputRule(pattern, (state, match, start, end): Transaction | null => {
    const [, prefix, text] = match;
    const $end = state.doc.resolve(end);
    // Inside inline code or an existing mark of the same kind the characters stay literal.
    if ($end.marks().some((existing) => existing.type === mark || existing.type === marks.code)) return null;
    const base = $end.marks();
    const tr = state.tr.replaceWith(start + prefix.length, end, mdfnSchema.text(text, mark.create().addToSet(mark === marks.code ? [] : base)));
    // Text typed next continues outside the mark.
    return tr.setStoredMarks(base);
  });
}

function taskRule(): InputRule {
  return new InputRule(/^\[([ xX])\]\s$/, (state, match, start, end): Transaction | null => {
    const $start = state.doc.resolve(start);
    // Only the first paragraph of a list item can become a task.
    if ($start.depth < 2 || $start.node(-1).type !== nodes.list_item || $start.index(-1) !== 0) return null;
    return state.tr.delete(start, end).setNodeMarkup($start.before(-1), undefined, { ...$start.node(-1).attrs, checked: match[1] !== " " });
  });
}

/** Markdown typing shortcuts for the visual editor: marks (`*a*`, `**a**`, `_a_`, `__a__`, `~~a~~`, `` `a` ``) and block prefixes (`# `, `> `, `- `, `1. `, `[ ] `). */
export function markdownInputRules(isReadOnly: () => boolean): PmPlugin {
  const plugin = inputRules({
    rules: [
      markRule(new RegExp(`${wordless("*")}\\*\\*${inner("*")}\\*\\*$`), marks.strong),
      markRule(new RegExp(`${wordless("_\\w")}__${inner("_")}__$`), marks.strong),
      markRule(new RegExp(`${wordless("*")}\\*${inner("*")}\\*$`), marks.em),
      markRule(new RegExp(`${wordless("_\\w")}_${inner("_")}_$`), marks.em),
      markRule(new RegExp(`${wordless("~")}~~${inner("~")}~~$`), marks.strike),
      markRule(/(^|[^`\\])`([^`]+)`$/, marks.code),
      textblockTypeInputRule(/^(#{1,6})\s$/, nodes.heading, (match) => ({ level: match[1].length })),
      wrappingInputRule(/^\s*>\s$/, nodes.blockquote),
      wrappingInputRule(/^\s*([-+*])\s$/, nodes.bullet_list),
      wrappingInputRule(/^(\d+)\.\s$/, nodes.ordered_list, (match) => ({ order: Number(match[1]) }), (match, node) => node.childCount + node.attrs.order === Number(match[1])),
      taskRule(),
    ],
  });
  const props = plugin.props as { handleTextInput?: NonNullable<PmPlugin["props"]["handleTextInput"]> };
  const handleTextInput = props.handleTextInput;
  // Read-only editors never format typed text; the check is live because `setReadOnly` can flip it.
  // The plugin object itself must stay: the rules store their undo record under it.
  props.handleTextInput = (view, from, to, text, deflt) => !isReadOnly() && !!handleTextInput?.call(plugin, view, from, to, text, deflt);
  return plugin;
}
