<script lang="ts">
  import { AppShell, Sidebar, SidebarItem, SidebarSection } from '../../src/index.js';
</script>

{#snippet sidebar()}
  <Sidebar>
    <SidebarSection><SidebarItem label="Home" href="#home" /></SidebarSection>
  </Sidebar>
{/snippet}

<AppShell options={{ sidebar: { width: 232 } }} {sidebar}>
  <p>Content</p>
</AppShell>
