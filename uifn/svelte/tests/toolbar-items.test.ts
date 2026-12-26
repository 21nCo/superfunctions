import { afterEach, expect, it } from 'vitest';
import { SveltePrimitiveBridge, type SveltePrimitiveDefinition } from '../lib/index.js';
import { ToolbarDefinition } from '../lib/generated/toolbar/definition.js';

let bridge: SveltePrimitiveBridge<any> | undefined;

afterEach(() => bridge?.destroy());

it('disables Toolbar items that the page already reports as unavailable', () => {
  const items = [{ id: 'bold' }, { id: 'italic' }];
  const report = (disabled: boolean) => (bridge!.getActions().syncMountedItems as (mounted: object[]) => void)(
    items.map(({ id }) => ({ id, part: 'button', disabled })),
  );
  const isDisabled = () => bridge!.getPartProps('button', 'bold', {}).disabled;
  bridge = new SveltePrimitiveBridge(
    ToolbarDefinition as unknown as SveltePrimitiveDefinition<any>,
    { items: items.map((item) => ({ ...item, disabled: false })) },
    { scopeId: 'toolbar' },
  );

  report(false);
  expect(isDisabled()).toBeFalsy();
  // Hidden, for example in a closed panel, while the app turns the items off.
  report(true);
  bridge.update({ items: items.map((item) => ({ ...item, disabled: true })) });
  report(false);
  expect(isDisabled()).toBe(true);
});
