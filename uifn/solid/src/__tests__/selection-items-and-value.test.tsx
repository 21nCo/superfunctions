import { batch, createSignal } from 'solid-js';
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TagsInputDefinition } from '../generated/tags-input.jsx';
import { Combobox, RadioGroup, Select, TreeView } from '../index.js';
import { SolidPrimitiveBridge, type SolidPrimitiveRenderPayload } from '../internal/compound.jsx';

let dispose = () => {};
afterEach(() => {
  dispose();
  document.body.replaceChildren();
});

it('keeps loaded tree children when an unrelated prop reevaluates equal derived items', async () => {
  const [dir, setDir] = createSignal<'ltr' | 'rtl'>('ltr');
  const items = () => [{ id: 'branch', hasChildren: true }];
  let tree: SolidPrimitiveRenderPayload;
  dispose = render(() => (
    <TreeView.Root items={items()} dir={dir()} render={(payload) => {
      tree = payload;
      return <div {...payload.props()} />;
    }} />
  ), document.body);
  await settle();
  (tree!.actions().finishLoading as (key: string, children: readonly { id: string }[]) => void)('branch', [{ id: 'loaded' }]);
  setDir('rtl');
  await settle();

  expect(tree!.state().items).toEqual([{ id: 'branch', hasChildren: true, children: [{ id: 'loaded' }] }]);
});

it('keeps typed tags when the bridge receives equivalent item records alongside another input', () => {
  const inputs = () => ({ defaultValue: ['first'], items: [{ id: 'first' }] });
  const bridge = new SolidPrimitiveBridge(TagsInputDefinition, inputs(), {});
  dispose = () => bridge.destroy();
  (bridge.getActions().addValue as (value: string) => void)('typed');
  bridge.update({ ...inputs(), required: true });

  expect(bridge.getSnapshot().state.value).toEqual(['first', 'typed']);
});

it('keeps a controlled choice quiet on mount and when only required changes', async () => {
  const [required, setRequired] = createSignal(false);
  const items = () => [{ id: 'disabled', disabled: true }, { id: 'active' }];
  const reports = vi.fn();
  dispose = render(() => (
    <RadioGroup.Root items={items()} value="disabled" required={required()} onValueChange={reports} />
  ), document.body);
  await settle();
  setRequired(true);
  await settle();

  expect(reports).not.toHaveBeenCalled();
});

const settle = async () => {
  for (let index = 0; index < 4; index += 1) await Promise.resolve();
};

describe.each([
  ['Select', Select],
  ['Combobox', Combobox],
  ['RadioGroup', RadioGroup],
] as const)('Solid %s with new items', (_name, Control) => {
  const mount = async (nullable: boolean) => {
    const reported = vi.fn();
    const [items, setItems] = createSignal(['berlin', 'munich']);
    const [value, setValue] = createSignal<string | null>('berlin');
    const onValueChange = (next: unknown) => {
      reported(next);
      setValue(next as string | null);
    };
    dispose = render(() => <Control items={items()} value={value()} nullable={nullable} onValueChange={onValueChange} />, document.body);
    await settle();
    return { reported, value, setItems, setValue };
  };

  it.each([true, false])('keeps the value set together with them (nullable: %s)', async (nullable) => {
    const { reported, value, setItems, setValue } = await mount(nullable);
    batch(() => {
      setItems(['paris', 'lyon']);
      setValue('lyon');
    });
    await settle();
    expect(value()).toBe('lyon');
    expect(reported).not.toHaveBeenCalled();
  });

  it.each([
    { nullable: true, repaired: null },
    { nullable: false, repaired: 'paris' },
  ])('repairs a missing choice when no value is set (nullable: $nullable)', async ({ nullable, repaired }) => {
    const { reported, value, setItems } = await mount(nullable);
    setItems(['paris', 'lyon']);
    await settle();
    expect(value()).toBe(repaired);
    expect(reported.mock.calls).toEqual([[repaired]]);
  });
});
