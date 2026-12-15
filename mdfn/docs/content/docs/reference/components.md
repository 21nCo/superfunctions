---
title: "@mdfn/components"
description: "Toolbar, slash-command and authoring models shared by the React, Svelte and Solid editor shells."
---

```sh
npm install @mdfn/components
```

This package has no UI of its own. It builds the data the editor shells render: toolbar groups, slash commands, outline, diagnostics and review state. You use it directly when you customize the toolbar or slash menu, or build your own shell. The styled shells are [`@mdfn/components-react`](/docs/reference/components-react), [`@mdfn/components-svelte`](/docs/reference/components-svelte) and [`@mdfn/components-solid`](/docs/reference/components-solid).

Apps that use a styled shell import the stylesheets once, at the app root:

```ts
import "@uifn/components/styles.css";
import "@mdfn/components/styles.css";
```

## Toolbar

`defaultToolbarGroups` has three groups: history (Undo, Redo), inline formatting (Bold, Italic, Code) and blocks (Heading, Bullet list, Numbered list, Quote, Code block). Pass your own `ToolbarGroup[]` to change it:

```ts
import { defaultToolbarGroups, type ToolbarGroup } from "@mdfn/components";

const groups: ToolbarGroup[] = [
  ...defaultToolbarGroups.filter((group) => group.id !== "blocks"),
  { id: "insert", label: "Insert", actions: [{ id: "quote", label: "Quote", command: "blockquote" }] },
];
// <MdfnEditorShell controller={controller} toolbarGroups={groups} />
```

An action is `{ id, label, command?, shortcut?, pressed?, disabled? }`. `command` names an editor command; actions with id `undo` or `redo` use history.

- `createToolbarModel(controller, groups?, ariaLabel = "Markdown formatting", commandTarget?)` sets each action's `disabled` flag from whether its command can run now.
- `runToolbarAction(controller, action, commandTarget?)` runs an action.

## Slash commands

`defaultSlashCommands` lists Paragraph, Heading 1, Heading 2, Bullet list, Numbered list, Quote, Code block, Link, Table, File or image, and Comment. `filterSlashCommands(query, commands?)` matches every word of the query against label, description, id and keywords.

## Inserting uploaded files

`captureMarkdownInsertion(controller, signal?)` records where the cursor was when the user picked files. `insertUploadedMarkdown(insertion, upload)` waits for your upload and inserts its Markdown at that spot. Edits made meanwhile move that spot along. If your upload returns `{ markdown, rollback }` and the insert fails or was cancelled (for example, the editor unmounted), `rollback` runs so you can delete the orphaned file. Return `undefined` to insert nothing. The shells do this for you through `onSelectFiles`.

## Authoring model

`createAuthoringModel(controller, { mode?, compact?, slashQuery?, slashOpen?, commandTarget? })` builds what the shells draw: the main, selection and block toolbars, whether the slash menu is open (typing `/` at the start of a line opens it), the heading outline, diagnostics, comments, suggestions, review state (default `draft`) and audit list.
