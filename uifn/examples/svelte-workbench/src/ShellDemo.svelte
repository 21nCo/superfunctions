<script lang="ts">
  import { Button, ButtonLabel } from "@uifn/components-svelte/button";
  import {
    AppShell,
    CommandPalette,
    PanelToggle,
    ShortcutHint,
    Sidebar,
    SidebarItem,
    SidebarSection,
    TopBar,
    createCommands,
    createShellLayout,
    useShortcuts,
    type ShellLayoutOptions,
  } from "@uifn/shell-svelte";
  import { catalogThemeStyle } from "@uifn/examples-shared";

  let { theme, shape }: { theme: string; shape?: string } = $props();

  // ?sidebar=collapsed|hidden and ?topbar=minimal show the other layouts.
  const query = new URLSearchParams(window.location.search);
  const sidebarMode = query.get("sidebar");
  const options: ShellLayoutOptions = {
    sidebar: {
      width: 248,
      mode: sidebarMode === "collapsed" || sidebarMode === "hidden" ? sidebarMode : "open",
    },
    rightPanel: { open: true },
    topBar: query.get("topbar") === "minimal" ? "minimal" : "full",
  };
  const layout = createShellLayout(options);
  $effect(() => () => layout.destroy());

  const themeStyle = $derived(
    Object.entries(catalogThemeStyle(theme)).map(([property, value]) => `${property}: ${value}`).join("; "),
  );

  const messages = [
    { id: "m1", from: "Release bot", subject: "Build 412 is ready for review", time: "09:12", unread: true },
    { id: "m2", from: "Design review", subject: "Updated spacing for the settings page", time: "08:47", unread: true },
    { id: "m3", from: "Support", subject: "Customer asked about export limits", time: "Yesterday", unread: true },
    { id: "m4", from: "Planning", subject: "Next cycle starts on Monday", time: "Yesterday", unread: false },
    { id: "m5", from: "Security", subject: "Quarterly access review", time: "Mon", unread: false },
  ];
  let selected = $state("m1");
  const selectedMessage = $derived(messages.find((message) => message.id === selected) ?? messages[0]);

  // Mod+K opens the command palette; the other shortcuts show as hints in it.
  const shortcuts = useShortcuts();
  let paletteOpen = $state(false);
  const go = (hash: string) => () => { window.location.hash = hash; };
  const commands = createCommands({ groupOrder: ["Go to", "Create", "View"] });
  for (const command of [
    { id: "go-home", label: "Home", group: "Go to", icon: "home", keys: "G then H", run: go("home") },
    { id: "go-inbox", label: "Inbox", group: "Go to", icon: "inbox", keys: "G then I", run: go("inbox") },
    { id: "go-tasks", label: "My tasks", group: "Go to", icon: "tasks", run: go("tasks") },
    { id: "new-message", label: "New message", group: "Create", icon: "compose", keys: "C", run: () => undefined },
    { id: "toggle-sidebar", label: "Toggle sidebar", group: "View", icon: "sidebar", keys: "Mod+B", keywords: ["navigation"], run: () => layout.toggleSidebar() },
    { id: "toggle-details", label: "Toggle details panel", group: "View", icon: "panel", keys: "Mod+.", run: () => layout.setRightPanelOpen(!layout.state.rightPanelOpen) },
  ]) {
    const { keys, ...definition } = command;
    if (keys) shortcuts.register({ id: command.id, keys, run: command.run });
    commands.register({ ...definition, ...(keys ? { shortcut: command.id } : {}) });
  }
  // App search results come from a source; here the inbox messages.
  commands.registerSource({
    id: "Messages",
    search: (text) => text
      ? messages
          .filter((message) => message.subject.toLowerCase().includes(text.toLowerCase()))
          .map((message) => ({ id: message.id, label: message.subject, icon: "message", run: () => { selected = message.id; } }))
      : [],
  });
  $effect(() => () => commands.destroy());

  const icons: Record<string, string> = {
    home: "M2.5 7.5 8 3l5.5 4.5V13h-11z",
    inbox: "M2.5 9.5h3l1 2h3l1-2h3M2.5 9.5 4 3.5h8l1.5 6v3h-11z",
    tasks: "m3 8 2.5 2.5L13 3M3 13h10",
    compose: "M3 13h2.5L13 5.5 10.5 3 3 10.5zM9.5 4l2.5 2.5",
    sidebar: "M2.5 3h11v10h-11zM6 3v10",
    panel: "M2.5 3h11v10h-11zM10 3v10",
    message: "M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z",
  };
</script>

{#snippet glyph(path: string)}
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" focusable="false"><path d={path} /></svg>
{/snippet}

{#snippet sidebar()}
  <Sidebar label="Primary">
    {#snippet header()}
      <div class="shell-demo-workspace"><span aria-hidden="true">W</span><strong>Workspace</strong></div>
    {/snippet}
    <SidebarSection>
      <SidebarItem label="Home" href="#home">{#snippet icon()}{@render glyph("M2.5 7.5 8 3l5.5 4.5V13h-11z")}{/snippet}</SidebarItem>
      <SidebarItem label="Inbox" href="#inbox" current badge={3} badgeLabel="3 unread">{#snippet icon()}{@render glyph("M2.5 9.5h3l1 2h3l1-2h3M2.5 9.5 4 3.5h8l1.5 6v3h-11z")}{/snippet}</SidebarItem>
      <SidebarItem label="My tasks" href="#tasks">{#snippet icon()}{@render glyph("m3 8 2.5 2.5L13 3M3 13h10")}{/snippet}</SidebarItem>
    </SidebarSection>
    <SidebarSection label="Projects">
      <SidebarItem label="Roadmap" href="#roadmap">{#snippet icon()}{@render glyph("M3 3v10h10M5.5 10l2.5-3 2 2L13 5")}{/snippet}</SidebarItem>
      <SidebarItem label="Releases" href="#releases" badge="New">{#snippet icon()}{@render glyph("M8 2.5v8m-3-3 3 3 3-3M3 13.5h10")}{/snippet}</SidebarItem>
      <SidebarItem label="Reports" href="#reports">{#snippet icon()}{@render glyph("M4 13V8m4 5V3m4 10V6")}{/snippet}</SidebarItem>
    </SidebarSection>
    {#snippet footer()}
      <SidebarSection>
        <SidebarItem label="Settings" href="#settings">{#snippet icon()}{@render glyph("M8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5ZM8 1.5v2m0 9v2M1.5 8h2m9 0h2")}{/snippet}</SidebarItem>
      </SidebarSection>
    {/snippet}
  </Sidebar>
{/snippet}

{#snippet topbar()}
  <TopBar title="Inbox">
    <span class="shell-demo-crumb">3 unread</span>
    {#snippet actions()}
      <button type="button" class="shell-demo-search" aria-label="Search" onclick={() => (paletteOpen = true)}>
        {@render glyph("M7 12a5 5 0 1 0 0-10 5 5 0 0 0 0 10ZM10.5 10.5 14 14")}
        <span>Search</span>
        <ShortcutHint id="command-palette" />
      </button>
      <Button variant="primary" size="sm"><ButtonLabel>New message</ButtonLabel></Button>
      <PanelToggle />
    {/snippet}
  </TopBar>
{/snippet}

{#snippet panel()}
  <h2 class="shell-demo-panel-title">{selectedMessage.subject}</h2>
  <dl class="shell-demo-details">
    <dt>From</dt><dd>{selectedMessage.from}</dd>
    <dt>Received</dt><dd>{selectedMessage.time}</dd>
    <dt>Status</dt><dd>{selectedMessage.unread ? "Unread" : "Read"}</dd>
  </dl>
{/snippet}

<div
  class="shell-demo"
  style={themeStyle}
  data-uifn-workbench="svelte"
  data-uifn-loaded="true"
  data-uifn-theme={theme}
  data-uifn-shape={shape}
>
  <AppShell {layout} {sidebar} {topbar} {panel} panelLabel="Message details" mainLabel="Inbox">
    <h1 class="shell-demo-title">Inbox</h1>
    <p class="shell-demo-lede">Messages from your projects and teams.</p>
    <ul class="shell-demo-list">
      {#each messages as message (message.id)}
        <li>
          <button
            type="button"
            class="shell-demo-message"
            aria-current={selected === message.id ? "true" : undefined}
            onclick={() => (selected = message.id)}
          >
            <span class="shell-demo-from">{message.from}</span>
            <span class="shell-demo-subject">{message.subject}</span>
            <span class="shell-demo-time">{message.time}</span>
          </button>
        </li>
      {/each}
    </ul>
  </AppShell>
  <CommandPalette {commands} bind:open={paletteOpen}>
    {#snippet icon(name)}{@render glyph(icons[name] ?? icons.message)}{/snippet}
  </CommandPalette>
</div>

<style>
  .shell-demo {
    min-block-size: 100dvh;
    background: var(--uifn-color-surface-canvas);
    color: var(--uifn-color-text-primary);
  }

  .shell-demo-workspace {
    display: flex;
    align-items: center;
    gap: var(--uifn-space-2, .5rem);
    min-block-size: 2rem;
    padding-inline: var(--uifn-space-2, .5rem);
    font-size: var(--uifn-typography-size-sm, .8125rem);
  }

  .shell-demo-workspace span {
    display: inline-grid;
    flex: none;
    place-items: center;
    inline-size: 1.25rem;
    block-size: 1.25rem;
    border-radius: var(--uifn-shape-control-radius, .25rem);
    background: var(--uifn-color-accent-solid);
    color: var(--uifn-color-accent-contrast);
    font-size: .6875rem;
    font-weight: 600;
  }

  :global([data-uifn-shell-part="sidebar"][data-state="collapsed"]) .shell-demo-workspace strong {
    display: none;
  }

  .shell-demo-search {
    display: inline-flex;
    align-items: center;
    gap: var(--uifn-space-2, .5rem);
    min-block-size: 2rem;
    padding: 0 var(--uifn-space-2, .5rem);
    border: 1px solid var(--uifn-color-border-default);
    border-radius: var(--uifn-shape-control-radius, .375rem);
    background: var(--uifn-color-surface-raised);
    color: var(--uifn-color-text-secondary);
    font: inherit;
    font-size: var(--uifn-typography-size-sm, .8125rem);
    cursor: pointer;
  }

  .shell-demo-search :global(svg) {
    inline-size: 1rem;
    block-size: 1rem;
  }

  .shell-demo-search:focus-visible {
    outline: 2px solid var(--uifn-color-focus-ring, var(--uifn-color-accent-solid, Highlight));
    outline-offset: 2px;
  }

  @media (width < 768px) {
    .shell-demo-search > span,
    .shell-demo-search > :global(kbd) {
      display: none;
    }

    .shell-demo-search {
      padding: 0;
      inline-size: 2rem;
      justify-content: center;
    }
  }

  .shell-demo-crumb {
    color: var(--uifn-color-text-secondary);
    font-size: var(--uifn-typography-size-sm, .8125rem);
  }

  .shell-demo-title {
    margin: 0;
    font-size: var(--uifn-typography-size-xl, 1.25rem);
  }

  .shell-demo-lede {
    margin: var(--uifn-space-1, .25rem) 0 var(--uifn-space-4, 1rem);
    color: var(--uifn-color-text-secondary);
  }

  .shell-demo-list {
    display: grid;
    gap: var(--uifn-space-1, .25rem);
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .shell-demo-message {
    display: grid;
    grid-template-columns: minmax(6rem, 10rem) minmax(0, 1fr) auto;
    gap: var(--uifn-space-3, .75rem);
    inline-size: 100%;
    padding: var(--uifn-space-2, .5rem) var(--uifn-space-3, .75rem);
    border: 1px solid transparent;
    border-radius: var(--uifn-shape-control-radius, .375rem);
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: start;
    cursor: pointer;
  }

  .shell-demo-message[aria-current="true"] {
    border-color: var(--uifn-color-border-default);
    background: var(--uifn-color-surface-sunken);
  }

  .shell-demo-message:focus-visible {
    outline: 2px solid var(--uifn-color-focus-ring, var(--uifn-color-accent-solid, Highlight));
    outline-offset: -2px;
  }

  .shell-demo-from {
    font-weight: 600;
  }

  .shell-demo-subject {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .shell-demo-time {
    color: var(--uifn-color-text-secondary);
    font-size: var(--uifn-typography-size-sm, .8125rem);
  }

  @media (width < 768px) {
    .shell-demo-message {
      grid-template-columns: minmax(0, 1fr) auto;
    }

    .shell-demo-subject {
      grid-column: 1 / -1;
      grid-row: 2;
    }
  }

  .shell-demo-panel-title {
    margin: 0 0 var(--uifn-space-3, .75rem);
    font-size: var(--uifn-typography-size-md, .875rem);
  }

  .shell-demo-details {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: var(--uifn-space-2, .5rem) var(--uifn-space-4, 1rem);
    margin: 0;
    font-size: var(--uifn-typography-size-sm, .8125rem);
  }

  .shell-demo-details dt {
    color: var(--uifn-color-text-secondary);
  }

  .shell-demo-details dd {
    margin: 0;
  }
</style>
