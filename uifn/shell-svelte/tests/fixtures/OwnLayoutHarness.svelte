<script lang="ts">
  import type { ShellLayoutOptions } from '@uifn/shell';
  import { AppShell, Sidebar, SidebarItem, SidebarSection } from '../../src/index.js';

  let { options = {}, onfocusout }: { options?: ShellLayoutOptions; onfocusout?: (event: FocusEvent) => void } = $props();
</script>

{#snippet sidebar()}
  <Sidebar>
    <SidebarSection><SidebarItem label="Home" href="#home" /></SidebarSection>
  </Sidebar>
{/snippet}

<AppShell options={{ ...options, sidebar: { width: 232, ...options.sidebar } }} {sidebar} {onfocusout}>
  <p>Content</p>
</AppShell>
