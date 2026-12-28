<script lang="ts">
  import { Dialog, TooltipLayer } from '@uifn/components-svelte/composed';
</script>

<TooltipLayer openDelay={400} />
<TooltipLayer openDelay={0} class="duplicate" />

<div data-scroll tabindex="-1" style="block-size: 10rem; overflow: auto">
  <div style="padding-block: 4rem 16rem">
    <input aria-label="Query" aria-describedby="instructions" data-uifn-tip="Search here" />
    <span id="instructions">Enter your query</span>
  </div>
</div>
<button type="button" data-uifn-tip="Copy" data-uifn-tip-keys="⌘C"><span>Copy link</span></button>
<button type="button" disabled data-uifn-tip="Unavailable" data-uifn-tip-side="right">Paste</button>
<Dialog trigger="Open dialog" title="Settings">
  <button type="button">General</button>
  <button type="button" data-uifn-tip="Save changes">Save</button>
</Dialog>
