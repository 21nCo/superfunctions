import { describe, expect, it } from 'vitest';
import {
  APPEARANCE_POLICY,
  AppearancePolicyError,
  createAppearance,
  definePolicy,
  editableAxes,
  resolveAppearance,
  type AppearancePolicy,
  type AppearancePolicyInput,
  type AppearanceValue,
} from '../index';
import { FIRST_PARTY_THEMES } from '../provider';

const system: AppearanceValue = createAppearance().value;
const registry = {
  themes: { 'brand-light': { theme: { ...FIRST_PARTY_THEMES['uifn-light'], name: 'brand-light' } } },
  typefaces: [{ id: 'inter', label: 'Inter', family: 'Inter, sans-serif' }, { id: 'serif', label: 'Serif', family: 'Georgia, serif' }],
};

function invalid(input: unknown, axis: string) {
  try {
    definePolicy(input as AppearancePolicyInput, registry);
  } catch (error) {
    expect(error).toBeInstanceOf(AppearancePolicyError);
    expect(error).toMatchObject({ code: 'UIFN_APPEARANCE_POLICY_INVALID', axis });
    expect((error as Error).message).toContain(`UIFN_APPEARANCE_POLICY_INVALID: ${axis}:`);
    return;
  }
  throw new Error(`expected ${JSON.stringify(input)} to be rejected`);
}

describe('appearance policy', () => {
  it('lets a fixed axis override a saved value and reports it', () => {
    const policy = definePolicy({ shape: { mode: 'fixed', value: 'square' }, 'scheme.mode': { mode: 'fixed', value: 'dark' } });
    const { value, fallbacks } = resolveAppearance(policy, { shape: 'round', scheme: { mode: 'light', light: 'uifn-light' } }, system);
    expect(value).toMatchObject({ shape: 'square', scheme: { mode: 'dark', light: 'uifn-light', dark: 'uifn-dark' } });
    expect(fallbacks).toEqual([
      { axis: 'scheme.mode', requested: 'light', resolved: 'dark', reason: 'fixed' },
      { axis: 'shape', requested: 'round', resolved: 'square', reason: 'fixed' },
    ]);
    expect(resolveAppearance(policy, { shape: 'square' }, system).fallbacks).toEqual([]);
  });

  it('falls back to the default for a saved value outside the options and reports it', () => {
    const policy = definePolicy({
      density: { mode: 'editable', options: ['compact', 'comfortable'], default: 'compact' },
      size: { mode: 'editable', options: [1, 1.125] },
    });
    const { value, fallbacks } = resolveAppearance(policy, { density: 'spacious', size: 1.25 }, system);
    expect(value).toMatchObject({ density: 'compact', size: 1 });
    expect(fallbacks).toEqual([
      { axis: 'size', requested: '1.25', resolved: '1', reason: 'not-allowed' },
      { axis: 'density', requested: 'spacious', resolved: 'compact', reason: 'not-allowed' },
    ]);
    expect(resolveAppearance(policy, { density: 'comfortable', size: 1.125 }, system)).toMatchObject({
      value: { density: 'comfortable', size: 1.125 }, fallbacks: [],
    });
  });

  it('uses the default, then the system value, then the first option when nothing usable is saved', () => {
    const policy = definePolicy({
      shape: { mode: 'editable', options: ['round', 'square'], default: 'square' },
      density: { mode: 'editable', options: ['spacious', 'comfortable'] },
      direction: { mode: 'editable', options: ['rtl'] },
    });
    expect(resolveAppearance(policy, undefined, system)).toMatchObject({
      value: { shape: 'square', density: 'comfortable', direction: 'rtl' }, fallbacks: [],
    });
  });

  it('treats an axis with no rule as editable with every registered option', () => {
    const policy = definePolicy({}, registry);
    expect(editableAxes(policy)).toEqual([
      'scheme.mode', 'scheme.light', 'scheme.dark', 'shape', 'typeface', 'size', 'density', 'direction', 'contrast',
    ]);
    expect(policy.axes.typeface).toEqual({ mode: 'editable', options: ['inter', 'serif'] });
    expect(policy.axes['scheme.light']).toEqual({
      mode: 'editable',
      options: ['uifn-light', 'uifn-dark', 'uifn-high-contrast-light', 'uifn-high-contrast-dark', 'brand-light'],
    });
    const saved = { scheme: { light: 'brand-light' }, typeface: 'serif', contrast: 'more' as const };
    expect(resolveAppearance(policy, saved, system)).toMatchObject({
      value: { scheme: { mode: 'system', light: 'brand-light', dark: 'uifn-dark' }, typeface: 'serif', contrast: 'more' },
      fallbacks: [],
    });
    expect(resolveAppearance(definePolicy(), saved, system)).toMatchObject({
      value: { scheme: { light: 'uifn-light' }, typeface: undefined },
      fallbacks: [
        { axis: 'scheme.light', requested: 'brand-light', resolved: 'uifn-light', reason: 'not-allowed' },
        { axis: 'typeface', requested: 'serif', resolved: null, reason: 'fixed' },
      ],
    });
  });

  it('keeps the product typeface when none is saved, and hides the setting when no typeface is registered', () => {
    expect(editableAxes(definePolicy())).not.toContain('typeface');
    expect(definePolicy().axes.typeface).toEqual({ mode: 'fixed', value: undefined });
    const productFont = createAppearance(registry).value;
    expect(productFont.typeface).toBeUndefined();
    expect(resolveAppearance(definePolicy({}, registry), undefined, productFont).value.typeface).toBeUndefined();
    expect(resolveAppearance(definePolicy({ typeface: { mode: 'editable', options: ['serif'] } }, registry), undefined, productFont)
      .value.typeface).toBeUndefined();
    expect(resolveAppearance(definePolicy({ typeface: { mode: 'editable', options: ['serif'], default: 'serif' } }, registry), undefined, productFont)
      .value.typeface).toBe('serif');
    const hidden = definePolicy({ typeface: { mode: 'fixed', value: undefined } }, registry);
    expect(editableAxes(hidden)).not.toContain('typeface');
    expect(resolveAppearance(hidden, { typeface: 'inter' }, productFont)).toMatchObject({
      value: { typeface: undefined }, fallbacks: [{ axis: 'typeface', requested: 'inter', resolved: null, reason: 'fixed' }],
    });
  });

  it('never rewrites the saved appearance, so a looser policy restores the choice', () => {
    const saved = Object.freeze({ shape: 'round', density: 'spacious' as const });
    const strict = resolveAppearance(definePolicy({ shape: { mode: 'fixed', value: 'soft' } }), saved, system);
    expect(strict.value.shape).toBe('soft');
    expect(saved).toEqual({ shape: 'round', density: 'spacious' });
    expect(resolveAppearance(definePolicy(), saved, system).value).toMatchObject({ shape: 'round', density: 'spacious' });
  });

  it('ignores malformed saved values instead of throwing', () => {
    const policy = definePolicy();
    const stored: unknown = JSON.parse('{"shape":"round","size":9}');
    expect(resolveAppearance(policy, stored, system).value).toMatchObject({ shape: 'round', size: 1 });
    const malformed = { scheme: 'dark', shape: { id: 'round' }, size: '1.125', density: null } as never;
    expect(resolveAppearance(policy, malformed, system)).toMatchObject({
      value: { scheme: system.scheme, shape: 'soft', size: 1, density: 'comfortable' },
      fallbacks: [
        { axis: 'shape', requested: '[object]', resolved: 'soft', reason: 'not-allowed' },
        { axis: 'size', requested: '1.125', resolved: '1', reason: 'not-allowed' },
        { axis: 'density', requested: 'null', resolved: 'comfortable', reason: 'not-allowed' },
      ],
    });
    expect(resolveAppearance(policy, 'corrupt', system).fallbacks).toEqual([]);
    const hostile = Object.defineProperty({ density: 'compact' }, 'shape', { get() { throw new Error('boom'); }, enumerable: true });
    const trap = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error('trap'); } });
    expect(resolveAppearance(definePolicy({ shape: { mode: 'fixed', value: 'square' } }), hostile, system))
      .toMatchObject({ value: { shape: 'square', density: 'compact' }, fallbacks: [] });
    expect(resolveAppearance(policy, { scheme: trap }, system).value.scheme).toEqual(system.scheme);
    expect(resolveAppearance(policy, Object.create({ shape: 'round' }), system).value.shape).toBe('soft');
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const tagged = Object.defineProperty({}, Symbol.toStringTag, { get() { throw new Error('tag'); } });
    expect(resolveAppearance(definePolicy({ shape: { mode: 'fixed', value: 'square' } }), { shape: revoked.proxy, density: tagged }, system))
      .toMatchObject({
        value: { shape: 'square', density: 'comfortable' },
        fallbacks: [
          { axis: 'shape', requested: '[object]', resolved: 'square', reason: 'fixed' },
          { axis: 'density', requested: '[object]', resolved: 'comfortable', reason: 'not-allowed' },
        ],
      });
  });

  it('throws at definition for an invalid policy, naming the axis', () => {
    invalid({ colour: { mode: 'fixed', value: 'x' } }, 'colour');
    invalid({ shape: { mode: 'fixed', value: 'pill' } }, 'shape');
    invalid({ shape: { mode: 'fixed' } }, 'shape');
    invalid({ size: { mode: 'locked', value: 1 } }, 'size');
    invalid({ density: 'compact' }, 'density');
    invalid({ density: { mode: 'editable', options: [] } }, 'density');
    invalid({ density: { mode: 'editable', options: 'compact' } }, 'density');
    invalid({ density: { mode: 'editable', options: ['compact', 'compact'] } }, 'density');
    invalid({ typeface: { mode: 'editable', options: ['inter', 'mono'] } }, 'typeface');
    invalid({ contrast: { mode: 'editable', options: ['standard'], default: 'more' } }, 'contrast');
    invalid({ 'scheme.dark': { mode: 'fixed', value: 'missing-dark' } }, 'scheme.dark');
    invalid([], 'policy');
    invalid({ shape: { mode: 'fixed', value: undefined } }, 'shape');
    expect(() => definePolicy({ typeface: { mode: 'editable' } })).toThrow('UIFN_APPEARANCE_POLICY_INVALID: typeface:');
  });

  it('lists only the editable axes and freezes the policy', () => {
    const policy = definePolicy({
      'scheme.mode': { mode: 'editable', options: ['light', 'dark'] },
      'scheme.light': { mode: 'fixed', value: 'uifn-light' },
      'scheme.dark': { mode: 'fixed', value: 'uifn-dark' },
      shape: { mode: 'fixed', value: 'soft' },
      typeface: { mode: 'fixed', value: 'inter' },
      size: { mode: 'editable' },
      density: { mode: 'fixed', value: 'comfortable' },
      direction: { mode: 'fixed', value: 'ltr' },
      contrast: { mode: 'fixed', value: 'standard' },
    }, registry);
    expect(editableAxes(policy)).toEqual(['scheme.mode', 'size']);
    expect(Object.isFrozen(policy.axes)).toBe(true);
    expect(Object.isFrozen(policy.axes.size)).toBe(true);
  });

  it('accepts only policies created by definePolicy, from either package build', () => {
    expect(definePolicy()[APPEARANCE_POLICY]).toBe(true);
    expect(APPEARANCE_POLICY).toBe(Symbol.for('@uifn/theme/appearance-policy'));
    const copied = { ...definePolicy(), axes: { ...definePolicy().axes, size: { mode: 'editable', options: [] } } } as unknown as AppearancePolicy;
    expect(() => resolveAppearance(copied, undefined, system)).toThrow('UIFN_APPEARANCE_POLICY_INVALID: policy:');
    const forged = { [APPEARANCE_POLICY]: true, axes: definePolicy().axes } as unknown as AppearancePolicy;
    expect(() => editableAxes(forged)).toThrow(AppearancePolicyError);
    expect(() => resolveAppearance(forged, undefined, system)).toThrow('UIFN_APPEARANCE_POLICY_INVALID: policy:');
  });
});

describe('appearance policy types', () => {
  it('types editable typeface options as registered ids', () => {
    const rule = definePolicy({}, { typefaces: [{ id: 'inter', label: 'Inter', family: 'Inter' }] }).axes.typeface;
    if (rule.mode !== 'editable') throw new Error('expected an editable typeface rule');
    const ids: readonly string[] = rule.options;
    expect(ids).toEqual(['inter']);
  });
});

describe('appearance policy input types', () => {
  it('accepts an optional fixed typeface and a policy derived from another policy', () => {
    const maybeTypeface: string | undefined = undefined as string | undefined;
    const base = definePolicy({ typeface: { mode: 'fixed', value: maybeTypeface } }, registry);
    const derived = definePolicy({ ...base.axes, shape: { mode: 'fixed', value: 'square' } }, registry);
    expect(derived.axes).toMatchObject({ typeface: { mode: 'fixed', value: undefined }, shape: { mode: 'fixed', value: 'square' } });
  });
});

describe('applying a resolved policy', () => {
  it('fixes the requested contrast and reports when a palette cannot render it', () => {
    const themes = { plain: { theme: { ...FIRST_PARTY_THEMES['uifn-light'], name: 'plain' } } };
    const policy = definePolicy({
      contrast: { mode: 'fixed', value: 'more' },
      'scheme.mode': { mode: 'fixed', value: 'light' },
      'scheme.light': { mode: 'fixed', value: 'plain' },
    }, { themes });
    const { value } = resolveAppearance(policy, { contrast: 'standard' }, createAppearance({ themes }).value);
    const snapshot = createAppearance({ themes, ...value }).getSnapshot();
    expect(value.contrast).toBe('more');
    expect(snapshot.contrast).toBe('standard');
    expect(snapshot.fallbacks).toContainEqual({ axis: 'contrast', requested: 'more', resolved: 'standard' });
  });

  it('treats an unset typeface as the default typeface of createAppearance', () => {
    const typefaces = registry.typefaces;
    const policy = definePolicy({ typeface: { mode: 'fixed', value: undefined } }, { typefaces });
    const { value } = resolveAppearance(policy, { typeface: 'serif' }, createAppearance({ typefaces }).value);
    expect(createAppearance({ typefaces, ...value }).getSnapshot().typeface).toBeUndefined();
    expect(createAppearance({ typefaces, defaults: { typeface: 'inter' }, ...value }).getSnapshot().typeface).toBe('inter');
  });
});
