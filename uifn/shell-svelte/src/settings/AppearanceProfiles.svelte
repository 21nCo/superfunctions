<script lang="ts" module>
  import type { AppearancePolicy, AppearanceProfile, AppearanceProfileRegistry, AppearanceProfileStore, AppearanceValue, SavedAppearance } from '@uifn/theme';
  import type { AppearanceSchemeFamily, AppearanceSettingsLabelOverrides } from './appearance.js';
  import type { AppearanceSettingsStore } from './AppearanceSettings.svelte';
  import type { AppearanceProfilesLabelOverrides } from './profiles.js';

  export interface AppearanceProfilesProps {
    /** From createProfileStore, made with the same registry. */
    store: AppearanceProfileStore;
    /**
     * The user's current choices, as AppearanceSettings binds them: saving a profile saves these. Bindable: applying
     * a profile writes its appearance here.
     */
    appearance?: SavedAppearance;
    /**
     * Where the current appearance is saved, as passed to AppearanceSettings: applying a profile saves its appearance
     * there too, so it is still in use after a reload.
     */
    appearanceStore?: AppearanceSettingsStore;
    /** The themes, shapes, typefaces and defaults, for naming each profile's choices. */
    registry?: AppearanceProfileRegistry;
    /** The policy AppearanceSettings uses, so each summary names colour scheme families as its picker does. */
    policy?: AppearancePolicy;
    /** Names light and dark theme pairs, as in AppearanceSettings. */
    families?: readonly AppearanceSchemeFamily[];
    /** Where the delete confirmation is placed, such as inside a themed container; by default the document body. */
    container?: HTMLElement | null;
    /** Called after a profile is applied, with the profile and its appearance, before it is saved to appearanceStore. */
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
  import { tick, untrack } from 'svelte';
  import { AlertDialog } from '@uifn/components-svelte/alert-dialog';
  import { Button } from '@uifn/components-svelte/button';
  import { Input } from '@uifn/components-svelte/input';
  import { styledDefaults } from '../styled-defaults.js';
  import { mergeLabels, withChoices } from './appearance.js';
  import { AppearanceProfileError } from '@uifn/theme';
  import { mergeProfileLabels, nameErrorMessage, profileAppearance, profileSummary } from './profiles.js';

  let {
    store,
    appearance = $bindable(),
    appearanceStore,
    container,
    registry = {},
    policy,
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
  // Raw, as `deleting` is: the profile being renamed, compared by identity with the store's current one, so a profile
  // that replaced it under the same id never takes over the open draft.
  let renaming: AppearanceProfile | undefined = $state.raw();
  let renameValue = $state('');
  let renameError: string | undefined = $state();
  // Raw: the confirmed profile is compared by identity with the store's current one.
  let deleting: AppearanceProfile | undefined = $state.raw();
  let confirmOpen = $state(false);
  // The applied appearance whose save failed, as compared choices. The note holds while it is still the bound one; an
  // app's $state binding hands back a proxy, so the choices are compared, not the object.
  let unsavedApplied: string | undefined = $state();
  // Counts applies, so an asynchronous save that fails after a later apply, or after the bound choices moved away from
  // the applied ones even if they came back, does not mark them unsaved.
  let applies = 0;
  let appliedKey: string | undefined;
  // Focus moves requested and not yet made: a rename field that a refresh closes gives way to them.
  let focusRequests = 0;
  // The store a rename or delete was begun on: a store that replaced it never receives it.
  let actionStore: AppearanceProfileStore | undefined;

  const messages = $derived([
    ...(unsavedApplied !== undefined ? [labels.appearanceNotSaved] : []),
    ...(persisted ? [] : [labels.notPersisted]),
    ...(activeId === undefined ? [labels.unsaved] : []),
  ]);

  // Once the bound choices move away from the failed ones (a later change saves them anyway), the note is done for good.
  $effect.pre(() => {
    const current = choicesKey(appearance);
    untrack(() => {
      if (unsavedApplied !== undefined && unsavedApplied !== current) unsavedApplied = undefined;
      if (appliedKey !== undefined && appliedKey !== current) {
        appliedKey = undefined;
        applies += 1;
      }
    });
  });

  // A new store has its own profiles: a rename or delete begun on the old one is dropped, not applied to the new one.
  $effect.pre(() => {
    void store;
    untrack(() => {
      // A rename field that had focus goes away: the name field for a new profile takes focus.
      const active = activeElement();
      const form = root?.querySelector('[data-uifn-settings-part="profile-rename-form"]');
      // So does an open delete confirmation, whose delete button may be gone.
      if ((active && form?.contains(active)) || confirmOpen) void focusAfterUpdate(() => field('profile-new'));
      actionStore = undefined;
      renaming = undefined;
      renameError = undefined;
      deleting = undefined;
      confirmOpen = false;
    });
  });

  // A list read again without the profile being renamed (removed, replaced or renamed elsewhere) closes its field;
  // focus inside it moves to the row's Rename button, or to the name field when the row is gone.
  $effect.pre(() => {
    const list = profiles;
    untrack(() => {
      const profile = renaming;
      if (profile === undefined || list.includes(profile)) return;
      const form = root?.querySelector('[data-uifn-settings-part="profile-rename-form"]');
      if (focusRequests === 0 && form?.contains(activeElement())) void focusAfterUpdate(() => rowPart(profile.id, 'profile-rename') ?? field('profile-new'));
      renaming = undefined;
      renameError = undefined;
    });
  });

  // Escape while renaming cancels the rename only. It is caught before overlays see it, because a containing dialog
  // listens on the document in the capture phase; overlays leave a prevented Escape alone.
  $effect(() => {
    const profile = renaming;
    const view = root?.ownerDocument.defaultView;
    if (profile === undefined || !view) return;
    const onKeydown = (event: KeyboardEvent) => {
      // During IME composition Escape dismisses the candidate list and keeps the draft.
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
      const form = root?.querySelector('[data-uifn-settings-part="profile-rename-form"]');
      if (!form || !event.composedPath().includes(form)) return;
      event.preventDefault();
      endRename(profile);
    };
    view.addEventListener('keydown', onKeydown, true);
    return () => view.removeEventListener('keydown', onKeydown, true);
  });

  const ids = $derived({
    name: `uifn-profiles-${uid}-name`,
    nameError: `uifn-profiles-${uid}-name-error`,
    rename: `uifn-profiles-${uid}-rename`,
    renameError: `uifn-profiles-${uid}-rename-error`,
    status: `uifn-profiles-${uid}-status`,
  });

  function choicesKey(value: SavedAppearance | undefined): string {
    return JSON.stringify(withChoices(value, {}));
  }

  function activeElement(): Element | null {
    // Read from the root node itself: a document or shadow root from another window (an iframe) fails instanceof.
    return (root?.getRootNode() as Document | ShadowRoot | undefined)?.activeElement ?? null;
  }

  function changed(): void {
    revision += 1;
    onchange?.(store.list());
  }

  // Fields are found by their part, not by id: an id from a custom SSR prefix need not be a valid CSS selector.
  function field(form: 'profile-new' | 'profile-rename-form'): HTMLInputElement | null | undefined {
    return root?.querySelector<HTMLInputElement>(`[data-uifn-settings-part="${form}"] [data-uifn-settings-part="profile-name"]`);
  }

  function rowPart(id: string, part: string): HTMLElement | undefined {
    return [...(root?.querySelectorAll<HTMLElement>(`[data-uifn-settings-part="${part}"]`) ?? [])]
      .find((element) => element.dataset.profileId === id);
  }

  async function focusAfterUpdate(target: () => HTMLElement | null | undefined): Promise<void> {
    focusRequests += 1;
    try {
      await tick();
    } finally {
      focusRequests -= 1;
    }
    target()?.focus();
  }

  function save(event: SubmitEvent): void {
    event.preventDefault();
    try {
      // Choices never made are filled in as the screen shows them: from the policy's defaults when one is given, and
      // otherwise by the store, from the registry defaults.
      const profile = store.save(newName, profileAppearance(appearance, registry, policy));
      store.select(profile.id);
      newName = '';
      newNameError = undefined;
    } catch (error) {
      // Any other failure, such as an id factory that repeats an id, keeps the typed name for another try.
      newNameError = nameErrorMessage(error, labels) ?? labels.saveFailed;
      void focusAfterUpdate(() => field('profile-new'));
      return;
    } finally {
      revision += 1;
    }
    onchange?.(store.list());
  }

  // Whether a shown row is still the store's profile: another part of the app may have removed or replaced it (a
  // profile object is new after every change). A stale row only refreshes the list.
  function isCurrent(profile: AppearanceProfile): boolean {
    if (store.list().find((item) => item.id === profile.id) === profile) return true;
    revision += 1;
    return false;
  }

  function apply(profile: AppearanceProfile): void {
    // A stale row's button may go away with it: focus moves to the row's Apply button, or to the name field.
    const stale = () => void focusAfterUpdate(() => rowPart(profile.id, 'profile-apply') ?? field('profile-new'));
    if (!isCurrent(profile)) return stale();
    try {
      store.select(profile.id);
    } catch {
      // Removed elsewhere: show the store as it is now.
      revision += 1;
      return stale();
    }
    const value = profile.appearance;
    const next = { ...value, scheme: { ...value.scheme } };
    appearance = next;
    changed();
    // As in AppearanceSettings: the change applies before it is saved, so a store that throws cannot hold it back.
    onapply?.(profile, value);
    const run = ++applies;
    const key = choicesKey(next);
    appliedKey = key;
    // The profile stays applied for now; the status says it will not survive a reload.
    const fail = () => {
      if (run === applies && choicesKey(appearance) === key) unsavedApplied = key;
    };
    unsavedApplied = undefined;
    try {
      const result = appearanceStore?.save(next);
      // A store that saves asynchronously fails when its promise rejects or resolves to false.
      if (result === false) fail();
      else void Promise.resolve(result).then((saved) => { if (saved === false) fail(); }, fail);
    } catch {
      fail();
    }
  }

  function startRename(profile: AppearanceProfile): void {
    // A row removed or replaced elsewhere refreshes instead of opening on its old name.
    if (!isCurrent(profile)) {
      void focusAfterUpdate(() => rowPart(profile.id, 'profile-rename') ?? field('profile-new'));
      return;
    }
    actionStore = store;
    renaming = profile;
    renameValue = profile.name;
    renameError = undefined;
    void focusAfterUpdate(() => {
      const input = field('profile-rename-form');
      input?.select();
      return input;
    });
  }

  // Cancel or Escape. A profile changed elsewhere meanwhile refreshes the list; with no row left for it, the name
  // field takes focus.
  function endRename(profile: AppearanceProfile): void {
    renaming = undefined;
    renameError = undefined;
    isCurrent(profile);
    void focusAfterUpdate(() => rowPart(profile.id, 'profile-rename') ?? field('profile-new'));
  }

  function rename(event: SubmitEvent): void {
    event.preventDefault();
    const profile = renaming;
    if (profile === undefined) return;
    if (actionStore !== store) {
      renaming = undefined;
      return;
    }
    if (!isCurrent(profile)) {
      renaming = undefined;
      void focusAfterUpdate(() => rowPart(profile.id, 'profile-rename') ?? field('profile-new'));
      return;
    }
    try {
      store.rename(profile.id, renameValue);
    } catch (error) {
      if (error instanceof AppearanceProfileError && error.code === 'profile-not-found') {
        // Removed elsewhere: close the field and show the store as it is now.
        renaming = undefined;
        revision += 1;
        void focusAfterUpdate(() => rowPart(profile.id, 'profile-rename') ?? field('profile-new'));
        return;
      }
      renameError = nameErrorMessage(error, labels) ?? labels.saveFailed;
      void focusAfterUpdate(() => field('profile-rename-form'));
      return;
    }
    renaming = undefined;
    renameError = undefined;
    changed();
    void focusAfterUpdate(() => rowPart(profile.id, 'profile-rename'));
  }

  function askDelete(profile: AppearanceProfile): void {
    // A row removed or replaced elsewhere refreshes instead of asking with its old name and wording.
    if (!isCurrent(profile)) {
      void focusAfterUpdate(() => rowPart(profile.id, 'profile-delete') ?? field('profile-new'));
      return;
    }
    actionStore = store;
    deleting = profile;
    confirmOpen = true;
  }

  function confirmDelete(): void {
    const profile = deleting;
    if (!profile || actionStore !== store) return;
    // Removed or replaced through the store meanwhile (a profile object is new after every change): nothing is deleted.
    if (!isCurrent(profile)) {
      deleting = undefined;
      void focusAfterUpdate(() => rowPart(profile.id, 'profile-delete') ?? field('profile-new'));
      return;
    }
    // The index in the store, not the shown list: rows above it may have been removed elsewhere.
    const index = store.list().findIndex((item) => item.id === profile.id);
    // Deleting the active profile leaves the current appearance as it is, unsaved.
    store.remove(profile.id);
    deleting = undefined;
    if (renaming?.id === profile.id) renaming = undefined;
    changed();
    const remaining = store.list();
    const next = remaining[index] ?? remaining[index - 1];
    // The dialog returns focus to the delete button, which is gone: the next profile (the previous one after the last
    // is deleted), its rename field while it is being renamed, or the name field takes it.
    void focusAfterUpdate(() => (next === undefined ? undefined
      : next.id === renaming?.id ? field('profile-rename-form') : rowPart(next.id, 'profile-apply')) ?? field('profile-new'));
  }

  function openChange(open: boolean): void {
    confirmOpen = open;
    if (open) return;
    const profile = deleting;
    deleting = undefined;
    // A confirmed delete, a stale confirmation and a new store each clear `deleting` and move focus themselves.
    if (profile === undefined || actionStore !== store) return;
    // The dialog has no trigger of its own to return to: a cancel returns focus to the profile's delete button. When
    // the profile was removed or replaced elsewhere meanwhile, the list refreshes first and, with no row left for it,
    // the name field takes focus.
    isCurrent(profile);
    void focusAfterUpdate(() => rowPart(profile.id, 'profile-delete') ?? field('profile-new'));
  }
</script>

<div bind:this={root} data-uifn-settings-part="profiles" class={className}>
  <form data-uifn-settings-part="profile-new" novalidate onsubmit={save}>
    <label data-uifn-settings-part="profile-field-label" for={ids.name}>{labels.name}</label>
    <div data-uifn-settings-part="profile-field-row">
      <Input
        {...styledDefaults}
        id={ids.name}
        name="profile-name"
        autocomplete="off"
        value={newName}
        oninput={(event: Event) => { newName = (event.currentTarget as HTMLInputElement).value; newNameError = undefined; }}
        aria-invalid={newNameError ? 'true' : undefined}
        aria-describedby={newNameError ? ids.nameError : undefined}
        data-uifn-settings-part="profile-name"
      />
      <Button {...styledDefaults} type="submit" data-uifn-settings-part="profile-save">{labels.save}</Button>
    </div>
    {#if newNameError}
      <p id={ids.nameError} data-uifn-settings-part="profile-error" role="alert">{newNameError}</p>
    {/if}
  </form>

  <p id={ids.status} data-uifn-settings-part="profile-status" role="status">{messages.join(' ')}</p>

  {#if profiles.length === 0}
    <p data-uifn-settings-part="empty">{labels.empty}</p>
  {:else}
    <ul data-uifn-settings-part="profile-list" aria-label={labels.list} role="list">
      {#each profiles as profile (profile.id)}
        {@const isActive = profile.id === activeId}
        <li data-uifn-settings-part="profile" data-profile-id={profile.id} data-active={isActive ? '' : undefined} aria-current={isActive ? 'true' : undefined}>
          {#if renaming === profile}
            <form data-uifn-settings-part="profile-rename-form" novalidate onsubmit={rename}>
              <label data-uifn-settings-part="profile-field-label" for={ids.rename}>{labels.renameField(profile.name)}</label>
              <div data-uifn-settings-part="profile-field-row">
                <Input
                  {...styledDefaults}
                  id={ids.rename}
                  name="profile-rename"
                  autocomplete="off"
                  value={renameValue}
                  oninput={(event: Event) => { renameValue = (event.currentTarget as HTMLInputElement).value; renameError = undefined; }}
                  aria-invalid={renameError ? 'true' : undefined}
                  aria-describedby={renameError ? ids.renameError : undefined}
                  data-uifn-settings-part="profile-name"
                />
                <Button {...styledDefaults} type="submit" data-uifn-settings-part="profile-rename-save">{labels.renameSave}</Button>
                <Button {...styledDefaults} type="button" variant="outline" data-uifn-settings-part="profile-rename-cancel" onclick={() => endRename(profile)}>{labels.renameCancel}</Button>
              </div>
              {#if renameError}
                <p id={ids.renameError} data-uifn-settings-part="profile-error" role="alert">{renameError}</p>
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
            {#each profileSummary(profile.appearance, registry, families, labels, appearanceLabels, policy) as item (item.part)}
              <div data-summary-part={item.part}>
                <dt>{item.label}</dt>
                <dd>{item.value}</dd>
              </div>
            {/each}
          </dl>
          {#if renaming !== profile}
            <div data-uifn-settings-part="profile-actions">
              <Button {...styledDefaults} type="button" data-uifn-settings-part="profile-apply" data-profile-id={profile.id} aria-label={labels.applyProfile(profile.name)} onclick={() => apply(profile)}>{labels.apply}</Button>
              <Button {...styledDefaults} type="button" variant="outline" data-uifn-settings-part="profile-rename" data-profile-id={profile.id} aria-label={labels.renameProfile(profile.name)} onclick={() => startRename(profile)}>{labels.rename}</Button>
              <Button {...styledDefaults} type="button" variant="outline" data-uifn-settings-part="profile-delete" data-profile-id={profile.id} aria-label={labels.deleteProfile(profile.name)} onclick={() => askDelete(profile)}>{labels.delete}</Button>
            </div>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}

  <AlertDialog.Root {...styledDefaults} open={confirmOpen} onOpenChange={openChange}>
    {#key container}
    <AlertDialog.Portal {...styledDefaults} {container}>
      <AlertDialog.Backdrop {...styledDefaults} />
      <AlertDialog.Positioner {...styledDefaults}>
        <AlertDialog.Content {...styledDefaults} data-uifn-settings-part="profile-confirm">
          {#if deleting}
            <AlertDialog.Title {...styledDefaults}>{labels.deleteTitle(deleting.name)}</AlertDialog.Title>
            <AlertDialog.Description {...styledDefaults}>{deleting.id === activeId ? labels.deleteActiveDescription : labels.deleteDescription}</AlertDialog.Description>
          {/if}
          <div data-uifn-settings-part="profile-confirm-actions">
            <AlertDialog.Cancel {...styledDefaults}>{labels.deleteCancel}</AlertDialog.Cancel>
            <AlertDialog.Action {...styledDefaults} onclick={confirmDelete}>{labels.deleteConfirm}</AlertDialog.Action>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Positioner>
    </AlertDialog.Portal>
    {/key}
  </AlertDialog.Root>
</div>
