import { describe, expect, it } from 'vitest';
import catalog from '../../../catalog/generated/catalog.json';
import { createStylingHooks } from '../../../catalog/src/styling-hooks.mjs';
import manifest from '../../../evidence/generated/phase-14/phase-14-public-vectors.json';
import * as primitives from '../primitives';
import { createUIFnStylingHooks, mergePartProps, type UIFnPartProps } from '../parts';

type Part = UIFnPartProps | ((value: unknown) => UIFnPartProps) | { getProps(...args: unknown[]): UIFnPartProps };
type Contract = { getParts(inputs: object, context: { scopeId: string }): Record<string, Part> };
type Factory = (inputs: object, env: object) => { parts: Record<string, Part>; destroy(): void };

/** The data attributes the core gives each part of a primitive, before an adapter drops the ones that are false. */
function coreParts(vector: (typeof manifest.vectors)[number]): Record<string, Record<string, unknown>> {
  const { capabilityFixture, getValueFixture, ...fixture } = vector.rootFixture as Record<string, unknown>;
  const inputs = {
    ...fixture,
    ...(capabilityFixture ? { capability: { writeText: async () => undefined, readText: async () => '' } } : {}),
    ...(getValueFixture ? { getValue: () => 'value' } : {}),
  };
  const exports = primitives as unknown as Record<string, unknown>;
  const contract = exports[`${vector.primitive}Contract`] as Contract | undefined;
  const controller = contract ? undefined : (exports[`create${vector.primitive}Controller`] as Factory)(inputs, { scopeId: 'hooks' });
  const parts = contract ? contract.getParts(inputs, { scopeId: 'hooks' }) : controller!.parts;
  const result = Object.fromEntries(vector.anatomy.map((anatomy) => {
    const part = parts[anatomy.id]!;
    const value = 'value' in anatomy ? [anatomy.value] : [];
    const props = typeof part === 'function' ? part(value[0]) : typeof part.getProps === 'function' ? part.getProps(...value) : part as UIFnPartProps;
    return [anatomy.id, props.data ?? {}];
  }));
  controller?.destroy();
  return result;
}

const kebab = (name: string) => `data-${name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()}`;
const hooks = createStylingHooks(catalog);

describe('styling hooks', () => {
  it.each(manifest.vectors.map((vector) => [vector.primitiveId, vector] as const))('%s: core parts and the catalog list the same attributes', (id, vector) => {
    const data = coreParts(vector);
    const primitive = hooks.find((entry) => entry.id === id)!;
    expect(primitive.parts.map((part) => part.id)).toEqual(vector.anatomy.map((part) => part.id));
    for (const part of primitive.parts) {
      const { scope, part: name, ...attributes } = data[part.id]!;
      expect([scope, name], `${id}.${part.id}`).toEqual([part.scope, part.part]);
      const given = Object.entries(attributes).filter(([, value]) => value !== undefined && value !== null);
      const own = part.attributes.filter(({ source }) => source === 'core');
      const listed = new Map(own.map((attribute) => [attribute.name, attribute.kind]));
      for (const [key, value] of given) {
        expect(listed.get(kebab(key)), `${id}.${part.id} ${kebab(key)}`).toBe(typeof value === 'boolean' ? 'flag' : 'value');
      }
      // The core gives a flag its value also while it is false, so a listed flag it never gives is out of date.
      const flags = own.filter(({ kind }) => kind === 'flag').map((attribute) => attribute.name);
      const optional = id === 'marquee' ? ['data-pause-on-hover', 'data-pause-on-focus'] : [];
      expect(flags.filter((flag) => !optional.includes(flag) && !given.some(([key]) => kebab(key) === flag)), `${id}.${part.id}`).toEqual([]);
    }
  });

  it('writes catalog names in kebab-case', () => {
    expect(createUIFnStylingHooks('QRCode', 'image')).toEqual({ scope: 'qr-code', part: 'image' });
    expect(createUIFnStylingHooks('AlertDialog', 'hiddenInput')).toEqual({ scope: 'alert-dialog', part: 'hidden-input' });
  });

  it('keeps the hooks a part passed on from another part already has', () => {
    const trigger = mergePartProps({}, {}, { component: 'Dialog', part: 'trigger' });
    const button = mergePartProps({}, trigger, { component: 'Button', part: 'root' });
    expect(button.data).toEqual({ scope: 'dialog', part: 'trigger' });
    expect(mergePartProps({}, {}).data).toEqual({});
  });
});
