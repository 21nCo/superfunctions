# @mdfn/dom

The vanilla browser reference editor. It uses a proven structured-editing
kernel for selection, input, history, clipboard, composition, drag/drop, node
views, and DOM reconciliation while keeping mdfn Markdown and transactions as
the public contract.

## Typing Markdown

The visual editor formats Markdown as it is typed: `*a*` and `_a_` (emphasis),
`**a**` and `__a__` (strong), `~~a~~` (strikethrough) and `` `a` `` (inline code),
and `# `..`###### `, `> `, `- `, `1. ` and `- [ ] ` at the start of a block. Undo
(Mod-z or Backspace) right after a rule returns the typed characters. Rules do
nothing while the editor is read-only. Pass `markdownInputRules: false` to
`createDomEditor` (or the `markdownInputRules` prop of the framework bindings) to turn them off.
