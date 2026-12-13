---
title: "@mdfn/components-solid"
description: "A styled Solid editor shell: the editor plus toolbar, mode switch, review panels and file insert."
---

```sh
npm install @mdfn/facade @mdfn/components @mdfn/components-solid @uifn/components
```

Peer dependency: `solid-js` 1.9 or later, below 2 (the UIFn controls need 1.9). The controls are [UIFn](https://uifn.dev) components. ESM and CommonJS builds are published for the browser and for SSR.

```tsx
import "@uifn/components/styles.css";
import "@mdfn/components/styles.css";
import { createSignal, onCleanup } from "solid-js";
import { createMdfn } from "@mdfn/facade";
import { MdfnEditorShell } from "@mdfn/components-solid";

export function DocumentEditor(props: { userId: string }) {
  const controller = createMdfn({ markdown: "# New document\n" });
  const [mode, setMode] = createSignal<"visual" | "source" | "split" | "preview" | "read-only">("visual");
  onCleanup(() => controller.destroy());
  return <MdfnEditorShell controller={controller} mode={mode()} onModeChange={setMode}
    ariaLabel="Document editor" actor={{ id: props.userId }} />;
}
```

## `MdfnEditorShell`

Takes these [`MdfnEditor`](/docs/reference/solid) props: `controller`, `mode`, `readOnly`, `ariaLabel`, `class`, `onLoadError`, `onFiles` and `editorRef`. Other div attributes aren't passed through. It also takes `toolbarGroups`, `hideToolbar`, `hideAuthoringChrome`, `actor`, `onSelectFiles`, `onModeChange`, `versions` and `onRestoreVersion`. They work as on the [React shell](/docs/reference/components-react#mdfneditorshell).

Other exports: `MdfnToolbar`, `MdfnAuthoringChrome`, and `MdfnEditor` re-exported from `@mdfn/solid`.
