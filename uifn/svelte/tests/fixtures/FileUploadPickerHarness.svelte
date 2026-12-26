<script lang="ts">
  import { FileUpload } from '../../lib/index.js';

  let { files = undefined, disabledSet = false, onFiles, inputForm = undefined, onInputClick = undefined, dropzone = false, ...props }: Record<string, any> = $props();
  // svelte-ignore state_referenced_locally
  let chosen = $state.raw<any>(files);
</script>

<form id="other" data-testid="other-form"></form>
<form data-testid="form">
  <fieldset disabled={disabledSet}>
    <FileUpload.Root name="attachment" {...props} bind:files={chosen} onFilesChange={onFiles}>
      <FileUpload.Input data-testid="input" form={inputForm} onclick={onInputClick} />
      {#if dropzone}
        <FileUpload.Dropzone data-testid="dropzone"><FileUpload.Trigger data-testid="trigger">Choose</FileUpload.Trigger></FileUpload.Dropzone>
      {:else}
        <FileUpload.Trigger data-testid="trigger">Choose</FileUpload.Trigger>
      {/if}
      <FileUpload.Status data-testid="status" />
      {#each chosen ?? [] as file, index (file.name)}
        <FileUpload.Item value={index}><FileUpload.ItemDelete value={index} data-testid={`delete-${index}`}>Remove</FileUpload.ItemDelete></FileUpload.Item>
      {/each}
    </FileUpload.Root>
  </fieldset>
</form>
<output data-testid="app">{JSON.stringify((chosen ?? []).map((file: { name: string }) => file.name))}</output>
<button type="button" data-testid="replace" onclick={() => (chosen = [{ name: 'replaced.txt', size: 1, type: 'text/plain', native: new File(['y'], 'replaced.txt') }])}>Replace</button>
