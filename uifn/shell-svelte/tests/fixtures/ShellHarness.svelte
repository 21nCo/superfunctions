<script lang="ts">
  import type { ShellLayout, TopBarMode } from '@uifn/shell';
  import { AppShell, PanelToggle, Sidebar, SidebarItem, SidebarSection, TopBar } from '../../src/index.js';
  import type { ShellContext } from '../../src/context.js';
  import ContextProbe from './ContextProbe.svelte';

  let {
    layout,
    withPanel = true,
    withSidebar = true,
    panelToggleDisabled = false,
    onPanelToggleClick,
    topBarMode,
    onItemClick,
    oncontext,
  }: {
    layout: ShellLayout;
    withPanel?: boolean;
    withSidebar?: boolean;
    panelToggleDisabled?: boolean;
    onPanelToggleClick?: (event: MouseEvent) => void;
    topBarMode?: TopBarMode;
    onItemClick?: (event: MouseEvent) => void;
    /** Receives the shell context, for calling it without a trigger. */
    oncontext?: (context: ShellContext) => void;
  } = $props();
</script>

{#snippet sidebar()}
  <Sidebar label="Primary">
    <SidebarSection label="Workspace">
      <SidebarItem label="Inbox" href="#inbox" current badge={3} badgeLabel="3 unread" onclick={onItemClick}>
        {#snippet icon()}<svg viewBox="0 0 16 16"><path d="M2 8h12" /></svg>{/snippet}
      </SidebarItem>
      <SidebarItem label="Projects" href="#projects" />
      <SidebarItem label="Archive" disabled />
    </SidebarSection>
  </Sidebar>
{/snippet}

{#snippet topbar()}
  <TopBar title="Inbox" mode={topBarMode}>
    <span>Search</span>
    {#snippet actions()}<PanelToggle disabled={panelToggleDisabled} onclick={onPanelToggleClick} />{/snippet}
  </TopBar>
{/snippet}

{#snippet details()}
  <p>Selected item details</p>
{/snippet}

<AppShell {layout} sidebar={withSidebar ? sidebar : undefined} {topbar} panel={withPanel ? details : undefined} panelLabel="Details" mainLabel="Inbox">
  <h1>Inbox</h1>
  {#if oncontext}<ContextProbe {oncontext} />{/if}
</AppShell>
