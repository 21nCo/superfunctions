<script lang="ts">
  import { Select } from '../../lib/index.js';

  const items = [{ value: '15', label: '15 minutes' }, { value: '30', label: '30 minutes' }];
</script>

<form data-testid="form">
  <Select.Root {items} defaultValue="30" name="duration">
    <Select.Native data-testid="native" />
  </Select.Root>
</form>
