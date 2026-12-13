<script lang="ts">
  import type { ShellLayout } from '@uifn/shell';
  import { AppShell, Sidebar, SidebarItem, SidebarSection, SidebarToggle, TopBar } from '../../src/index.js';

  let {
    layout,
    customSidebar = false,
    onSidebarToggleClick,
  }: {
    layout: ShellLayout;
    /** Renders a plain `<nav>` as the sidebar instead of `<Sidebar>`. */
    customSidebar?: boolean;
    onSidebarToggleClick?: (event: MouseEvent) => void;
  } = $props();
</script>

{#snippet sidebar()}
  {#if customSidebar}
    <nav aria-label="Custom"><a href="#home">Home</a></nav>
  {:else}
    <Sidebar label="Primary">
      <span id="tools-heading">Tools</span>
      <SidebarSection role="list" aria-labelledby="tools-heading">
        <SidebarItem label="Search" href="#search" aria-label="Search everything" title="Find anything" />
        <SidebarItem label="Inbox" href="#inbox" badge={2} badgeLabel="2 new" aria-label="Ignored with a badge" />
      </SidebarSection>
      <SidebarSection label="Labelled" role="list" aria-labelledby="tools-heading">
        <SidebarItem label="Settings" aria-label="App settings" title="Preferences" />
      </SidebarSection>
    </Sidebar>
  {/if}
{/snippet}

{#snippet topbar()}
  <TopBar title="Parts" sidebarToggle={false}>
    {#snippet actions()}<SidebarToggle onclick={onSidebarToggleClick} />{/snippet}
  </TopBar>
{/snippet}

<AppShell {layout} {sidebar} {topbar} mainLabel="Parts">
  <h1>Parts</h1>
</AppShell>
