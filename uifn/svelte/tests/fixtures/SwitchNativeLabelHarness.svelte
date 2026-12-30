<script lang="ts">
  import { Switch } from '../../lib/index.js';

  interface Props {
    /** A `for` the snippet writes on its own label. */
    ownFor?: string;
    /** A `for` passed to the part. */
    partFor?: string;
    spread?: boolean;
    onCheckedChange?: (checked: boolean) => void;
  }

  let { ownFor, partFor, spread = true, onCheckedChange }: Props = $props();
</script>

<Switch.Root {onCheckedChange}>
  {#snippet render(root)}
    <div {...root.props} use:root.action={root.actionParams}>
      <Switch.HiddenInput />
      <Switch.Control />
      <Switch.Label for={partFor}>
        {#snippet render(payload)}
          <label {...(spread ? payload.props : {})} for={ownFor ?? (spread ? payload.props.for as string : undefined)} use:payload.action={payload.actionParams} data-testid="label">Notify me</label>
        {/snippet}
      </Switch.Label>
    </div>
  {/snippet}
</Switch.Root>
