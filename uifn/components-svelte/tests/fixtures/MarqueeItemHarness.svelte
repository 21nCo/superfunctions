<script lang="ts">
  import { Marquee } from '../../src/generated/marquee/index.js';

  let { values }: { values: number[] } = $props();
</script>

<Marquee.Root>
  <Marquee.Viewport>
    <Marquee.Track>
      {#each values as value (value)}
        <Marquee.Item {value}>Item {value}</Marquee.Item>
      {/each}
    </Marquee.Track>
  </Marquee.Viewport>
</Marquee.Root>
