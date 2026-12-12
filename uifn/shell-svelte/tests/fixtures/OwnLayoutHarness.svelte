<script lang="ts">
  import type { ShellLayoutOptions } from '@uifn/shell';
  import { AppShell, Sidebar, SidebarItem, SidebarSection } from '../../src/index.js';

  let { options = {} }: { options?: ShellLayoutOptions } = $props();
</script>

{#snippet sidebar()}
  <Sidebar>
    <SidebarSection><SidebarItem label="Home" href="#home" /></SidebarSection>
  </Sidebar>
{/snippet}

<AppShell options={{ sidebar: { width: 232 }, ...options }} {sidebar}>
  <p>Content</p>
</AppShell>
