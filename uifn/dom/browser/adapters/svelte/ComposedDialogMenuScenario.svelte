<script lang="ts">
  import { onMount } from 'svelte';
  import { Dialog, Menu, type ComposedMenuProps } from '@uifn/components-svelte/composed';
  import PassThroughButton from '../../../../components-svelte/tests/fixtures/PassThroughButton.svelte';
  import styles from '../../../../components/src/styles.css?inline';

  const items = [
    { value: 'guide', label: 'Guide', href: '#guide' },
    { value: 'blocked', label: 'Blocked', href: '#blocked', disabled: true },
    { value: 'delete', label: 'Delete', tone: 'danger' },
  ] as const;
  let selections = $state<string[]>([]);
  let submits = $state(0);
  let placement = $state<ComposedMenuProps['placement']>('bottom-start');
  let dir = $state('ltr');
  let crossRoot = $state(false);
  let shadowHost: HTMLDivElement;
  let shadow = $state<ShadowRoot>();

  onMount(() => {
    const sheet = document.createElement('style');
    sheet.textContent = styles;
    document.head.append(sheet);
    const target = shadowHost.attachShadow({ mode: 'open' });
    target.append(sheet.cloneNode(true));
    shadow = target;
    return () => sheet.remove();
  });
</script>

<div id="popups"></div>
<div id="shadow-popups" bind:this={shadowHost}></div>
<label><input type="checkbox" bind:checked={crossRoot} />Use a shadow root for the menu</label>
<select aria-label="Placement" bind:value={placement}>
  {#each ['bottom-start', 'bottom-end', 'top-start', 'top-end'] as option}
    <option>{option}</option>
  {/each}
</select>
<select aria-label="Direction" bind:value={dir}>
  <option>ltr</option>
  <option>rtl</option>
</select>
<Dialog title="Settings" container="#popups">
  {#snippet triggerControl(props)}
    <button type="button" {...props}>Edit</button>
  {/snippet}
</Dialog>
<div id="stage" style="position: fixed; inset-inline-start: 45%; inset-block-start: 50%">
  <Menu {items} {placement} {dir} container={crossRoot ? shadow : '#popups'} onSelect={(value) => selections.push(value)}>
    {#snippet triggerControl(props)}
      <button type="button" {...props}>
        <span class="wide-label">Actions</span><span class="narrow-label">Menu</span>
      </button>
    {/snippet}
  </Menu>
</div>
<form onsubmit={(event) => { event.preventDefault(); submits += 1; }}>
  <Dialog title="Profile" container="#popups">
    {#snippet triggerControl(props)}<PassThroughButton {...props}>Profile</PassThroughButton>{/snippet}
  </Dialog>
  <Menu {items} container="#popups">
    {#snippet triggerControl(props)}<PassThroughButton {...props}>More</PassThroughButton>{/snippet}
  </Menu>
  <button>Save</button>
  <output data-submits>{submits}</output>
</form>
<output data-scenario-value>{selections.join(', ')}</output>

<style>
  .narrow-label { display: none; }
  @media (max-width: 700px) {
    .wide-label { display: none; }
    .narrow-label { display: inline; }
  }
</style>
