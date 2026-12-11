---
title: "@mdfn/components-svelte"
description: "A styled Svelte 5 editor shell: the editor plus toolbar, mode switch, review panels and file insert."
---

```sh
npm install @mdfn/facade @mdfn/components @mdfn/components-svelte @uifn/components
```

Peer dependency: `svelte` 5.20 or later, below 6 (the UIFn controls need 5.20). The controls are [UIFn](https://uifn.dev) components. The package has separate browser and SSR entries, so it renders in SvelteKit; the editing surface loads after mount.

```svelte
<script lang="ts">
  import "@uifn/components/styles.css";
  import "@mdfn/components/styles.css";
  import { onDestroy } from "svelte";
  import { createMdfn } from "@mdfn/facade";
  import { MdfnEditorShell } from "@mdfn/components-svelte";

  // upload() is your own function that stores the file and returns its URL.
  let { userId, upload }: { userId: string; upload: (file: File) => Promise<string> } = $props();
  let mode = $state<"visual" | "source" | "split" | "preview" | "read-only">("visual");
  const controller = createMdfn({ markdown: "# New document\n" });
  onDestroy(() => controller.destroy());

  // Escape the alt text and wrap the URL in <...> so any file name or URL stays one image.
  const image = (name: string, url: string) =>
    `![${name.replace(/[\\[\]]/g, "\\$&")}](<${url.replace(/[<>]/g, encodeURIComponent)}>)`;
  const insertFiles = async (files: readonly File[]) =>
    (await Promise.all(files.map(async (file) => image(file.name, await upload(file))))).join("\n\n");
</script>

<MdfnEditorShell {controller} {mode} ariaLabel="Document editor" actor={{ id: userId }}
  onModeChange={(next) => (mode = next)}
  onSelectFiles={insertFiles} />
```

## `MdfnEditorShell`

Takes every [`MdfnEditor`](/docs/reference/svelte) prop (`controller`, `mode`, `readOnly`, `ariaLabel`, `class`, `onLoadError`, `onFiles`, `editorRef`), plus `toolbarGroups`, `hideToolbar`, `hideAuthoringChrome`, `actor`, `onSelectFiles`, `onModeChange`, `versions` and `onRestoreVersion`. They work as on the [React shell](/docs/reference/components-react#mdfneditorshell).

Other exports: `MdfnToolbar`, `MdfnAuthoringChrome`, and `MdfnEditor` re-exported from `@mdfn/svelte`.
