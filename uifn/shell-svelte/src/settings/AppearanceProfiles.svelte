<script lang="ts" module>
  import type { AppearanceProfile, AppearanceProfileRegistry, AppearanceProfileStore, AppearanceValue, SavedAppearance } from '@uifn/theme';
  import type { AppearanceSchemeFamily, AppearanceSettingsLabelOverrides } from './appearance.js';
  import type { AppearanceProfilesLabelOverrides } from './profiles.js';

  export interface AppearanceProfilesProps {
    /** From createProfileStore, made with the same registry. */
    store: AppearanceProfileStore;
    /**
     * The user's current choices, as AppearanceSettings binds them: saving a profile saves these. Bindable: applying
     * a profile writes its appearance here.
     */
    appearance?: SavedAppearance;
    /** The themes, shapes, typefaces and defaults, for naming each profile's choices. */
    registry?: AppearanceProfileRegistry;
    /** Names light and dark theme pairs, as in AppearanceSettings. */
    families?: readonly AppearanceSchemeFamily[];
    /** Called after a profile is applied, with the profile and its appearance. */
    onapply?: (profile: AppearanceProfile, appearance: AppearanceValue) => void;
    /** Called after a profile is saved, renamed, applied or deleted, with the profiles in the store. */
    onchange?: (profiles: readonly AppearanceProfile[]) => void;
    /** Visible strings; the `errors` map extends the defaults. */
    labels?: AppearanceProfilesLabelOverrides;
    /** Names of modes, families, shapes and sizes in each profile's summary, as in AppearanceSettings. */
    appearanceLabels?: AppearanceSettingsLabelOverrides;
    class?: string;
  }
</script>

<script lang="ts">
  import { tick } from 'svelte';
  import { AlertDialog } from '@uifn/components-svelte/alert-dialog';
  import { Button } from '@uifn/components-svelte/button';
  import { Input } from '@uifn/components-svelte/input';
  import { mergeLabels } from './appearance.js';
  import { mergeProfileLabels, nameErrorMessage, profileSummary } from './profiles.js';

  let {
    store,
    appearance = $bindable(),
    registry = {},
    families,
    onapply,
    onchange,
    labels: labelOverrides,
    appearanceLabels: appearanceLabelOverrides,
    class: className,
  }: AppearanceProfilesProps = $props();

  const uid = $props.id();
  const labels = $derived(mergeProfileLabels(labelOverrides));
  const appearanceLabels = $derived(mergeLabels(appearanceLabelOverrides));

  // The store is not reactive: each change bumps the revision so the list and the active profile are read again.
  let revision = $state(0);
  const profiles = $derived.by(() => {
    void revision;
    return store.list();
  });
  const activeId = $derived.by(() => {
    void revision;
    return store.active?.id;
  });
  const persisted = $derived.by(() => {
    void revision;
    return store.lastPersistenceSucceeded !== false;
  });

  let root: HTMLElement | undefined = $state();
  let newName = $state('');
  let newNameError: string | undefined = $state();
  let renaming: string | undefined = $state();
  let renameValue = $state('');
  let renameError: string | undefined = $state();
  let deleting: AppearanceProfile | undefined = $state();
  let confirmOpen = $state(false);

  const ids = $derived({
    name: `uifn-profiles-${uid}-name`,
    nameError: `uifn-profiles-${uid}-name-error`,
    rename: `uifn-profiles-${uid}-rename`,
    renameError: `uifn-profiles-${uid}-rename-error`,
    status: `uifn-profiles-${uid}-status`,
  });

  function changed(): void {
    revision += 1;
    onchange?.(store.list());
  }

  function find(selector: string): HTMLElement | null | undefined {
    return root?.querySelector<HTMLElement>(selector);
  }

  function rowPart(id: string, part: string): HTMLElement | undefined {
    return [...(root?.querySelectorAll<HTMLElement>(`[data-uifn-settings-part="${part}"]`) ?? [])]
      .find((element) => element.dataset.profileId === id);
  }

  async function focusAfterUpdate(target: () => HTMLElement | null | undefined): Promise<void> {
    await tick();
    target()?.focus();
  }

  function save(event: SubmitEvent): void {
    event.preventDefault();
    try {
      // The store fills choices that were never made from the registry defaults.
      const profile = store.save(newName, (appearance ?? {}) as AppearanceValue);
      store.select(profile.id);
      newName = '';
      newNameError = undefined;
    } catch (error) {
      newNameError = nameErrorMessage(error, labels);
      if (newNameError === undefined) throw error;
      void focusAfterUpdate(() => find(`#${ids.name}`));
      return;
    } finally {
      revision += 1;
    }
    onchange?.(store.list());
  }

  function apply(profile: AppearanceProfile): void {
    try {
      store.select(profile.id);
    } catch {
      // Removed elsewhere: show the store as it is now.
      revision += 1;
      return;
    }
    const value = profile.appearance;
    appearance = { ...value, scheme: { ...value.scheme } };
    changed();
    onapply?.(profile, value);
  }

  function startRename(profile: AppearanceProfile): void {
    renaming = profile.id;
    renameValue = profile.name;
    renameError = undefined;
    void focusAfterUpdate(() => {
      const input = find(`#${ids.rename}`) as HTMLInputElement | null | undefined;
      input?.select();
      return input;
    });
  }

  function endRename(id: string): void {
    renaming = undefined;
    renameError = undefined;
    void focusAfterUpdate(() => rowPart(id, 'profile-rename'));
  }

  function rename(event: SubmitEvent, profile: AppearanceProfile): void {
    event.preventDefault();
    try {
      store.rename(profile.id, renameValue);
    } catch (error) {
      renameError = nameErrorMessage(error, labels);
      if (renameError === undefined) {
        // Removed elsewhere: close the field and show the store as it is now.
        renaming = undefined;
        revision += 1;
        return;
      }
      void focusAfterUpdate(() => find(`#${ids.rename}`));
      return;
    }
    changed();
    endRename(profile.id);
  }

  function renameKeydown(event: KeyboardEvent, id: string): void {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    endRename(id);
  }

  function askDelete(profile: AppearanceProfile): void {
    deleting = profile;
    confirmOpen = true;
  }

  function confirmDelete(): void {
    const profile = deleting;
    if (!profile) return;
    const index = profiles.findIndex((item) => item.id === profile.id);
    // Deleting the active profile leaves the current appearance as it is, unsaved.
    store.remove(profile.id);
    if (renaming === profile.id) renaming = undefined;
    changed();
    const next = profiles[index] ?? profiles[index - 1];
    // The dialog returns focus to the delete button, which is gone: the next profile, or the name field, takes it.
    void focusAfterUpdate(() => (next ? rowPart(next.id, 'profile-apply') : undefined) ?? find(`#${ids.name}`));
  }

  function openChange(open: boolean): void {
    confirmOpen = open;
    if (open) return;
    const kept = deleting && store.list().some((profile) => profile.id === deleting?.id) ? deleting.id : undefined;
    deleting = undefined;
    // The dialog has no trigger of its own to return to: a cancel returns focus to the profile's delete button.
    if (kept !== undefined) void focusAfterUpdate(() => rowPart(kept, 'profile-delete'));
  }
</script>

<div bind:this={root} data-uifn-settings-part="profiles" class={className}>
  <form data-uifn-settings-part="profile-new" novalidate onsubmit={save}>
    <label data-uifn-settings-part="profile-field-label" for={ids.name}>{labels.name}</label>
    <div data-uifn-settings-part="profile-field-row">
      <Input
        id={ids.name}
        name="profile-name"
        autocomplete="off"
        value={newName}
        oninput={(event: Event) => { newName = (event.currentTarget as HTMLInputElement).value; newNameError = undefined; }}
        aria-invalid={newNameError ? 'true' : undefined}
        aria-describedby={newNameError ? ids.nameError : undefined}
        data-uifn-settings-part="profile-name"
      />
      <Button type="submit" data-uifn-settings-part="profile-save">{labels.save}</Button>
    </div>
    {#if newNameError}
      <p id={ids.nameError} data-uifn-settings-part="profile-error">{newNameError}</p>
    {/if}
  </form>

  <p id={ids.status} data-uifn-settings-part="profile-status" role="status">
    {#if !persisted}{labels.notPersisted}{:else if activeId === undefined}{labels.unsaved}{/if}
  </p>

  {#if profiles.length === 0}
    <p data-uifn-settings-part="empty">{labels.empty}</p>
  {:else}
    <ul data-uifn-settings-part="profile-list" aria-label={labels.list} role="list">
      {#each profiles as profile (profile.id)}
        {@const isActive = profile.id === activeId}
        <li data-uifn-settings-part="profile" data-profile-id={profile.id} data-active={isActive ? '' : undefined} aria-current={isActive ? 'true' : undefined}>
          {#if renaming === profile.id}
            <form data-uifn-settings-part="profile-rename-form" novalidate onsubmit={(event) => rename(event, profile)}>
              <label data-uifn-settings-part="profile-field-label" for={ids.rename}>{labels.renameField(profile.name)}</label>
              <div data-uifn-settings-part="profile-field-row">
                <Input
                  id={ids.rename}
                  name="profile-rename"
                  autocomplete="off"
                  value={renameValue}
                  oninput={(event: Event) => { renameValue = (event.currentTarget as HTMLInputElement).value; renameError = undefined; }}
                  onkeydown={(event: KeyboardEvent) => renameKeydown(event, profile.id)}
                  aria-invalid={renameError ? 'true' : undefined}
                  aria-describedby={renameError ? ids.renameError : undefined}
                  data-uifn-settings-part="profile-name"
                />
                <Button type="submit" data-uifn-settings-part="profile-rename-save">{labels.renameSave}</Button>
                <Button type="button" variant="outline" data-uifn-settings-part="profile-rename-cancel" onclick={() => endRename(profile.id)}>{labels.renameCancel}</Button>
              </div>
              {#if renameError}
                <p id={ids.renameError} data-uifn-settings-part="profile-error">{renameError}</p>
              {/if}
            </form>
          {:else}
            <div data-uifn-settings-part="profile-header">
              <span data-uifn-settings-part="profile-name-text">{profile.name}</span>
              {#if isActive}
                <span data-uifn-settings-part="profile-active">{labels.active}</span>
              {/if}
            </div>
          {/if}
          <dl data-uifn-settings-part="profile-summary">
            {#each profileSummary(profile.appearance, registry, families, labels, appearanceLabels) as item (item.part)}
              <div data-summary-part={item.part}>
                <dt>{item.label}</dt>
                <dd>{item.value}</dd>
              </div>
            {/each}
          </dl>
          {#if renaming !== profile.id}
            <div data-uifn-settings-part="profile-actions">
              <Button type="button" data-uifn-settings-part="profile-apply" data-profile-id={profile.id} aria-label={labels.applyProfile(profile.name)} onclick={() => apply(profile)}>{labels.apply}</Button>
              <Button type="button" variant="outline" data-uifn-settings-part="profile-rename" data-profile-id={profile.id} aria-label={labels.renameProfile(profile.name)} onclick={() => startRename(profile)}>{labels.rename}</Button>
              <Button type="button" variant="outline" data-uifn-settings-part="profile-delete" data-profile-id={profile.id} aria-label={labels.deleteProfile(profile.name)} onclick={() => askDelete(profile)}>{labels.delete}</Button>
            </div>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}

  <AlertDialog.Root open={confirmOpen} onOpenChange={openChange}>
    <AlertDialog.Portal>
      <AlertDialog.Backdrop />
      <AlertDialog.Positioner>
        <AlertDialog.Content data-uifn-settings-part="profile-confirm">
          {#if deleting}
            <AlertDialog.Title>{labels.deleteTitle(deleting.name)}</AlertDialog.Title>
            <AlertDialog.Description>{deleting.id === activeId ? labels.deleteActiveDescription : labels.deleteDescription}</AlertDialog.Description>
          {/if}
          <div data-uifn-settings-part="profile-confirm-actions">
            <AlertDialog.Cancel>{labels.deleteCancel}</AlertDialog.Cancel>
            <AlertDialog.Action onclick={confirmDelete}>{labels.deleteConfirm}</AlertDialog.Action>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Positioner>
    </AlertDialog.Portal>
  </AlertDialog.Root>
</div>
