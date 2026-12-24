<script lang="ts">
  import { FileUpload } from '../../lib/index.js';

  let { files = undefined, disabledSet = false, onFiles, ...props }: Record<string, any> = $props();
  // svelte-ignore state_referenced_locally
  let chosen = $state.raw<any>(files);
</script>

<form data-testid="form">
  <fieldset disabled={disabledSet}>
    <FileUpload.Root name="attachment" {...props} bind:files={chosen} onFilesChange={onFiles}>
      <FileUpload.Input data-testid="input" />
      <FileUpload.Trigger data-testid="trigger">Choose</FileUpload.Trigger>
      <FileUpload.Status data-testid="status" />
      {#each chosen ?? [] as file, index (file.name)}
        <FileUpload.Item value={index}><FileUpload.ItemDelete value={index} data-testid={`delete-${index}`}>Remove</FileUpload.ItemDelete></FileUpload.Item>
      {/each}
    </FileUpload.Root>
  </fieldset>
</form>
<output data-testid="app">{JSON.stringify((chosen ?? []).map((file: { name: string }) => file.name))}</output>
