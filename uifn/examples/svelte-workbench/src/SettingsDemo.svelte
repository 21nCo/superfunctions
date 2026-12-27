<script lang="ts">
  import {
    AppShell,
    AppearanceSettings,
    SettingsLayout,
    Sidebar,
    SidebarItem,
    SidebarSection,
    TopBar,
    createShellLayout,
  } from "@uifn/shell-svelte";
  import {
    applyAppearance,
    createAppearance,
    definePolicy,
    parseAppearance,
    resolveAppearance,
    type ResolvedAppearance,
    type SavedAppearance,
  } from "@uifn/theme";
  import {
    WORKBENCH_APPEARANCE_REGISTRY,
    catalogThemeName,
    catalogThemeStyle,
    createWorkbenchAppearanceStore,
    schemeOnlyPolicy,
    seedAppearance,
    syncRootTheme,
  } from "@uifn/examples-shared";

  // `scheme` shows a policy where only the colour scheme is editable; otherwise every axis is.
  let { theme, shape, policyName }: { theme: string; shape?: string; policyName: "all" | "scheme" } = $props();

  const registry = WORKBENCH_APPEARANCE_REGISTRY;
  const defaults = parseAppearance("{}", registry).appearance;
  const workbenchStore = createWorkbenchAppearanceStore(
    undefined,
    { theme, shape },
    policyName === "scheme" ? schemeOnlyPolicy(undefined, { shape }) : undefined,
  );
  let saved = $state.raw<SavedAppearance | undefined>(workbenchStore.load());
  const appearanceStore = {
    save(next: SavedAppearance) {
      const stored = workbenchStore.save(next);
      // From the first save on, the query no longer sets the scheme-only page's shape, as after a reload.
      if (stored) saved = next;
      return stored;
    },
  };
  const policy = $derived(policyName === "scheme" ? schemeOnlyPolicy(saved, { shape }) : definePolicy({}, registry));

  // Saved choices win over the page's query; the query seeds the page only while nothing has been saved.
  let appearance = $state<SavedAppearance>(seedAppearance(saved, { theme, shape }));
  let persistError = $state(false);
  const effective = $derived(resolveAppearance(policy, appearance, defaults).value);

  let preview: HTMLElement | undefined = $state();
  $effect(() => {
    const target = preview;
    if (!target) return;
    const controller = createAppearance({ ...registry, ...effective, environment: window });
    const apply = (snapshot: ResolvedAppearance) => {
      syncRootTheme(catalogThemeName(snapshot.theme.name));
      return applyAppearance(target, snapshot);
    };
    let restore = apply(controller.getSnapshot());
    // The system mode follows the device's light or dark preference.
    const stop = controller.subscribe((snapshot) => {
      restore();
      restore = apply(snapshot);
    });
    return () => {
      stop();
      restore();
      controller.destroy();
    };
  });

  const layout = createShellLayout({ sidebar: { width: 232 } });
  $effect(() => () => layout.destroy());
  let current = $state<string | undefined>("appearance");

  const themeStyle = $derived(
    Object.entries(catalogThemeStyle(theme)).map(([property, value]) => `${property}: ${value}`).join("; "),
  );
</script>

{#snippet glyph(path: string)}
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" focusable="false"><path d={path} /></svg>
{/snippet}

{#snippet sidebar()}
  <Sidebar label="Primary">
    <SidebarSection>
      <SidebarItem label="Home" href="#home">{#snippet icon()}{@render glyph("M2.5 7.5 8 3l5.5 4.5V13h-11z")}{/snippet}</SidebarItem>
      <SidebarItem label="Inbox" href="#inbox">{#snippet icon()}{@render glyph("M2.5 9.5h3l1 2h3l1-2h3M2.5 9.5 4 3.5h8l1.5 6v3h-11z")}{/snippet}</SidebarItem>
    </SidebarSection>
    {#snippet footer()}
      <SidebarSection>
        <SidebarItem label="Settings" href="#settings" current>{#snippet icon()}{@render glyph("M8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5ZM8 1.5v2m0 9v2M1.5 8h2m9 0h2")}{/snippet}</SidebarItem>
      </SidebarSection>
    {/snippet}
  </Sidebar>
{/snippet}

{#snippet topbar()}
  <TopBar title="Settings" />
{/snippet}

{#snippet profile()}
  <p class="settings-demo-note">Name, photo and contact details.</p>
{/snippet}

{#snippet appearanceSection()}
  <AppearanceSettings
    bind:appearance
    {policy}
    {registry}
    store={appearanceStore}
    onchange={() => { persistError = false; }}
    onerror={() => { persistError = true; }}
  />
{/snippet}

{#snippet notifications()}
  <p class="settings-demo-note">Email and in-app notifications.</p>
{/snippet}

<div class="settings-demo" style={themeStyle}>
  <!-- The appearance (data-uifn-shape included) is applied here, inside the page's theme, so the page's own style
       never overwrites it. -->
  <div
    bind:this={preview}
    class="settings-demo-preview"
    data-uifn-workbench="svelte"
    data-uifn-loaded="true"
    data-uifn-settings-demo={policyName}
    data-uifn-appearance-persist-error={persistError ? "true" : undefined}
  >
  <AppShell {layout} {sidebar} {topbar} mainLabel="Settings">
    <SettingsLayout
      bind:current
      headingLevel={1}
      sections={[
        { id: "profile", label: "Profile", content: profile },
        {
          id: "appearance",
          label: "Appearance",
          description: policyName === "scheme" ? "Your organization sets the shape, typeface, size and density." : "Choose how the app looks on this device.",
          content: appearanceSection,
        },
        { id: "notifications", label: "Notifications", content: notifications },
      ]}
    />
  </AppShell>
  </div>
</div>

<style>
  .settings-demo,
  .settings-demo-preview {
    min-block-size: 100dvh;
    background: var(--uifn-color-surface-canvas);
    color: var(--uifn-color-text-primary);
  }

  .settings-demo-note {
    margin: 0;
    color: var(--uifn-color-text-secondary);
  }
</style>
