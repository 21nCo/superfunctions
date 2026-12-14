<script lang="ts" module>
  import type { Snippet } from 'svelte';

  export interface SettingsSection {
    /** Unique among the sections. */
    id: string;
    label: string;
    /** Shown under the section's heading. */
    description?: string;
    /** A decorative icon before the label in the section list. */
    icon?: Snippet;
    /** Renders a link in the section list; without it the entry is a button. */
    href?: string;
    content: Snippet;
  }

  export interface SettingsLayoutProps {
    sections: readonly SettingsSection[];
    /**
     * The id of the shown section. Bindable. On wide screens an unknown or missing id shows the first section;
     * on narrow screens it shows the section list.
     */
    current?: string;
    /** Names the section list's navigation landmark. */
    label?: string;
    /** The narrow screen's control that returns from a section to the list. */
    backLabel?: string;
    /** Below this width in pixels the list and the section show one at a time. */
    narrow?: number;
    /** The level of each section's heading. */
    headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
    class?: string;
    [key: string]: unknown;
  }
</script>

<script lang="ts">
  import { tick, untrack } from 'svelte';

  let {
    sections,
    current = $bindable(),
    label = 'Settings',
    backLabel = 'All settings',
    narrow = 768,
    headingLevel = 2,
    class: className,
    ...rest
  }: SettingsLayoutProps = $props();

  const uid = $props.id();
  let root: HTMLElement | undefined = $state();
  let heading: HTMLElement | undefined = $state();
  // The layout's own parts, bound directly so a layout nested in a section never mistakes the inner one's for its own.
  let nav: HTMLElement | undefined = $state();
  let page: HTMLElement | undefined = $state();
  let backButton: HTMLElement | undefined = $state();
  let content: HTMLElement | undefined = $state();
  // The section content last rendered, so replacing it under the same id counts as a new section.
  let renderedContent: Snippet | undefined;
  // Wide until measured, so the server and the first render show the list and the first section.
  let wide = $state(true);

  $effect(() => {
    const view = root?.ownerDocument.defaultView;
    if (!view?.matchMedia) return;
    const query = view.matchMedia(`(min-width: ${narrow}px)`);
    untrack(() => setWide(query.matches));
    const update = () => setWide(query.matches);
    query.addEventListener?.('change', update);
    return () => query.removeEventListener?.('change', update);
  });

  const chosen = $derived(sections.find((section) => section.id === current));
  const shown = $derived(chosen ?? (wide ? sections[0] : undefined));
  const showList = $derived(wide || shown === undefined);
  const headingId = $derived(`uifn-settings-${uid}-heading`);

  function focusedElement(): Element | null {
    return (root?.getRootNode() as Document | ShadowRoot | undefined)?.activeElement ?? null;
  }

  function within(element: HTMLElement | null | undefined, active: Element | null): boolean {
    return Boolean(active && element?.contains(active));
  }

  function navItem(id: string | undefined): HTMLElement | undefined {
    return [...(nav?.querySelectorAll<HTMLElement>('[data-uifn-settings-part="nav-item"]') ?? [])]
      .find((item) => item.dataset.sectionId === id);
  }

  // A section focused on a wide screen stays open when the screen narrows, instead of giving way to the list.
  function setWide(next: boolean): void {
    if (next === wide) return;
    if (!next && chosen === undefined && shown && within(page, focusedElement())) current = shown.id;
    wide = next;
  }

  // Before an update removes the focused part (the list, the section, its back button, or the content of a section
  // that is replaced), focus moves to the part that takes its place: the section's heading, or the list entry of the
  // section that was shown. This covers clicks, the breakpoint and changes to `current` from the app alike.
  $effect.pre(() => {
    const navVisible = showList;
    const pageVisible = Boolean(shown && (wide || chosen));
    const backVisible = pageVisible && !wide;
    const pageId = shown?.id;
    const pageContent = pageVisible ? shown?.content : undefined;
    const ids = sections.map((section) => section.id);
    untrack(() => {
      const active = focusedElement();
      const replaced = page?.dataset.sectionId !== pageId || renderedContent !== pageContent;
      renderedContent = pageContent;
      const lost = (!navVisible && within(nav, active)) ||
        (!pageVisible && within(page, active)) ||
        (!backVisible && within(backButton, active)) ||
        (pageVisible && replaced && within(content, active));
      const entry = navVisible && active instanceof HTMLElement && active.dataset.uifnSettingsPart === 'nav-item' &&
        active.closest('[data-uifn-settings-part="nav"]') === nav ? active : undefined;
      if (entry && entry.dataset.sectionId !== undefined && !ids.includes(entry.dataset.sectionId)) {
        // The focused list entry is going away while the list stays: the first remaining entry takes focus.
        void focusAfterUpdate(() => navItem(ids[0]));
        return;
      }
      if (!lost) return;
      const leaving = page?.dataset.sectionId;
      // A section the app removed has no entry left; the first remaining one takes its place.
      void focusAfterUpdate(() => pageVisible ? heading : navItem(leaving) ?? navItem(sections[0]?.id));
    });
  });

  async function focusAfterUpdate(find: () => HTMLElement | null | undefined): Promise<void> {
    await tick();
    find()?.focus();
  }

  function select(event: MouseEvent, id: string, link: boolean): void {
    // A modified click on a link opens it elsewhere and leaves this page as it is.
    if (link && (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return;
    current = id;
    // On narrow screens the list gives way to the section, so focus moves to its heading.
    if (!wide) void focusAfterUpdate(() => heading);
  }

  function back(): void {
    const previous = shown?.id;
    current = undefined;
    if (previous !== undefined) void focusAfterUpdate(() => navItem(previous));
  }
</script>

<div
  {...rest}
  bind:this={root}
  class={className}
  data-uifn-settings="root"
  data-layout={wide ? 'split' : 'stacked'}
>
  {#if showList}
    <nav bind:this={nav} data-uifn-settings-part="nav" aria-label={label}>
      <ul data-uifn-settings-part="nav-list" role="list">
        {#each sections as section (section.id)}
          {@const isCurrent = wide && section.id === shown?.id}
          <li>
            {#snippet entry()}
              {#if section.icon}
                <span data-uifn-settings-part="nav-icon" aria-hidden="true">{@render section.icon()}</span>
              {/if}
              <span data-uifn-settings-part="nav-label">{section.label}</span>
              {#if !wide}
                <svg data-uifn-settings-part="nav-chevron" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5 10.5 8 6 12.5" /></svg>
              {/if}
            {/snippet}
            {#if section.href === undefined}
              <button type="button" data-uifn-settings-part="nav-item" data-section-id={section.id} aria-current={isCurrent ? 'page' : undefined} onclick={(event) => select(event, section.id, false)}>
                {@render entry()}
              </button>
            {:else}
              <a href={section.href} data-uifn-settings-part="nav-item" data-section-id={section.id} aria-current={isCurrent ? 'page' : undefined} onclick={(event) => select(event, section.id, true)}>
                {@render entry()}
              </a>
            {/if}
          </li>
        {/each}
      </ul>
    </nav>
  {/if}
  {#if shown && (wide || chosen)}
    <section bind:this={page} data-uifn-settings-part="page" data-section-id={shown.id} aria-labelledby={headingId}>
      {#if !wide}
        <button type="button" bind:this={backButton} data-uifn-settings-part="back" onclick={back}>
          <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3.5 5.5 8 10 12.5" /></svg>
          <span>{backLabel}</span>
        </button>
      {/if}
      <header data-uifn-settings-part="header">
        <svelte:element this={`h${headingLevel}`} bind:this={heading} id={headingId} tabindex="-1" data-uifn-settings-part="heading">{shown.label}</svelte:element>
        {#if shown.description}
          <p data-uifn-settings-part="description">{shown.description}</p>
        {/if}
      </header>
      <div bind:this={content} data-uifn-settings-part="content">
        {@render shown.content()}
      </div>
    </section>
  {/if}
</div>
