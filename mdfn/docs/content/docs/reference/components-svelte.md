---
title: "@mdfn/components-svelte"
description: "A styled Svelte 5 editor shell: the editor plus toolbar, mode switch, review panels and file insert."
---

```sh
npm install @mdfn/facade @mdfn/components @mdfn/components-svelte @uifn/components
```

Peer dependency: `svelte` 5. The controls are [UIFn](https://uifn.dev) components. The package has separate browser and SSR entries, so it renders in SvelteKit; the editing surface loads after mount.

```svelte
<script lang="ts">
  import "@uifn/components/styles.css";
  import "@mdfn/components/styles.css";
  import { onDestroy } from "svelte";
  import { createMdfn } from "@mdfn/facade";
  import { MdfnEditorShell } from "@mdfn/components-svelte";

  let { userId } = $props();
  let mode = $state<"visual" | "source" | "split" | "preview" | "read-only">("visual");
  const controller = createMdfn({ markdown: "# New document\n" });
  onDestroy(() => controller.destroy());
</script>

<MdfnEditorShell {controller} {mode} ariaLabel="Document editor" actor={{ id: userId }}
  onModeChange={(next) => (mode = next)} />
```

## `MdfnEditorShell`

Takes every [`MdfnEditor`](/docs/reference/svelte) prop (`controller`, `mode`, `readOnly`, `ariaLabel`, `class`, `onLoadError`, `onFiles`, `editorRef`), plus `toolbarGroups`, `hideToolbar`, `hideAuthoringChrome`, `actor`, `onSelectFiles`, `onModeChange`, `versions` and `onRestoreVersion`. They work as on the [React shell](/docs/reference/components-react#mdfneditorshell).

Other exports: `MdfnToolbar`, `MdfnAuthoringChrome`, and `MdfnEditor` re-exported from `@mdfn/svelte`.
