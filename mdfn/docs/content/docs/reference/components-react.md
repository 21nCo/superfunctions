---
title: "@mdfn/components-react"
description: "A styled React editor shell: the editor plus toolbar, mode switch, review panels and file insert."
---

```sh
npm install @mdfn/facade @mdfn/components @mdfn/components-react @uifn/components
```

Peer dependencies: `react` and `react-dom` 18.3 or later, below 20 (the UIFn controls need 18.3). The controls are [UIFn](https://uifn.dev) components.

```tsx
"use client";
import "@uifn/components/styles.css";
import "@mdfn/components/styles.css";
import { useEffect, useState } from "react";
import { createMdfn, type EditorController } from "@mdfn/facade";
import type { MarkdownUploadResult } from "@mdfn/components";
import { MdfnEditorShell } from "@mdfn/components-react";

type Props = {
  userId: string;
  // Uploads the selected files and returns the Markdown to insert, for example from
  // createAuthoringAssetHandler in @mdfn/filefn.
  onSelectFiles: (files: readonly File[]) => Promise<MarkdownUploadResult>;
};

export default function DocumentEditor({ userId, onSelectFiles }: Props) {
  const [controller, setController] = useState<EditorController | null>(null);
  const [mode, setMode] = useState<"visual" | "source" | "split" | "preview" | "read-only">("visual");
  useEffect(() => {
    const editor = createMdfn({ markdown: "# New document\n" });
    setController(editor);
    return () => editor.destroy();
  }, []);
  if (!controller) return null;
  return (
    <MdfnEditorShell
      controller={controller}
      mode={mode}
      onModeChange={(next) => setMode(next ?? "visual")}
      ariaLabel="Document editor"
      actor={{ id: userId }}
      onSelectFiles={onSelectFiles}
    />
  );
}
```

With FileFn storage, [`createAuthoringAssetHandler`](/docs/reference/filefn) builds `onSelectFiles` for you: it uploads every selected file, writes each one as Markdown, and deletes the uploads again if inserting fails. In 0.1.1 it doesn't escape `[` in file names, so a name such as `diagram[1].png` inserts as text and a link instead of an image: rename such files before uploading.

## `MdfnEditorShell`

Takes every [`MdfnEditor`](/docs/reference/react) prop (`controller`, `mode`, `readOnly`, `ariaLabel`, `onLoadError`, `onFiles`, `onReady`, div attributes) and forwards its ref, plus:

| Prop | Notes |
| --- | --- |
| `toolbarGroups` | Replace the default toolbar. See [`@mdfn/components`](/docs/reference/components#toolbar). |
| `hideToolbar`, `hideAuthoringChrome` | Hide the toolbar or the side panels. The toolbar is also hidden when read-only. |
| `actor` | `{ id }` of the current user, used for comments and suggestions. |
| `onSelectFiles(files)` | Upload the files and return the Markdown to insert, or `{ markdown, rollback }`. It's inserted where the cursor was when the user picked them. |
| `onModeChange(mode)` | Called when the user switches mode. Keep `mode` in your state. |
| `versions`, `onRestoreVersion(version)` | Show a version list and handle restores. |

Other exports: `MdfnToolbar`, `MdfnAuthoringChrome`, `MdfnOutline`, `MdfnDiagnostics`, and `MdfnEditor` re-exported from `@mdfn/react`. Use them to arrange the pieces yourself.
