<script lang="ts">
  import type { UIFnSelectOptionsContent } from '@uifn/core/parts';

  let { content }: { content: UIFnSelectOptionsContent } = $props();
</script>

{#each content.options as entry (entry.kind === 'optgroup' ? `group:${entry.label}` : `option:${entry.key ?? ''}`)}
  {#if entry.kind === 'optgroup'}
    <optgroup label={entry.label}>
      {#each entry.options as option (option.key)}
        <option value={option.value} data-uifn-key={option.key} selected={option.selected} disabled={option.disabled}>{option.label}</option>
      {/each}
    </optgroup>
  {:else}
    <option value={entry.value} data-uifn-key={entry.key} selected={entry.selected} disabled={entry.disabled}>{entry.label}</option>
  {/if}
{/each}
