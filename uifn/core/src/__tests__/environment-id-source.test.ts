import { afterEach, describe, expect, it, vi } from 'vitest';
import { createUIFnEnvironment, type UIFnEnvironment } from '../environment';
import * as publicCore from '../index';

type ControllerFactory = (props?: object, env?: UIFnEnvironment) => { destroy(): void };

const FACTORY_NAMES = Object.keys(publicCore)
  .filter((name) => /^create(?!UIFn|Part)\w+Controller$/.test(name))
  .sort();
const REQUIRED_PROPS: Readonly<Record<string, object>> = {
  createImageCropperController: { src: '/image.png' },
  createTourController: { steps: [{ id: 'one', title: 'One', target: '#one' }] },
};
const factories = publicCore as unknown as Record<string, ControllerFactory>;

const MISSING_ID_SOURCE = expect.objectContaining({
  code: 'UIFN_CORE_ENVIRONMENT_INVALID',
  package: '@uifn/core',
  message: expect.stringMatching(/scopeId.*hydrationSeed.*generateId/),
  details: expect.objectContaining({ options: ['scopeId', 'hydrationSeed', 'generateId'] }),
});

function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('environment ID source', () => {
  afterEach(() => {
    vi.resetModules();
  });

  it('covers the public controller factories', () => {
    expect(FACTORY_NAMES).toContain('createSelectController');
    expect(FACTORY_NAMES.length).toBeGreaterThan(40);
  });

  it.each(FACTORY_NAMES)('%s throws the canonical error without an ID source', (name) => {
    const props = REQUIRED_PROPS[name] ?? {};
    expect(thrownBy(() => factories[name]!(props))).toEqual(MISSING_ID_SOURCE);
    expect(thrownBy(() => factories[name]!(props, { locale: 'de-DE' }))).toEqual(MISSING_ID_SOURCE);
  });

  it.each<[string, UIFnEnvironment]>([
    ['scopeId', { scopeId: 'settings' }],
    ['hydrationSeed', { hydrationSeed: 'request-7' }],
    ['generateId', { generateId: (scope) => `${scope}-fixed` }],
  ])('accepts %s alone as the ID source', (_option, env) => {
    const controller = publicCore.createSelectController({ items: ['one'] }, env);
    expect(controller.parts.trigger.getProps().id).toBeTruthy();
    controller.destroy();
  });

  it.each<[string, UIFnEnvironment]>([
    ['empty scopeId', { scopeId: '' }],
    ['scopeId without usable characters', { scopeId: ' -- ' }],
    ['empty hydrationSeed', { hydrationSeed: '' }],
  ])('treats an %s as missing', (_label, env) => {
    expect(thrownBy(() => createUIFnEnvironment(env))).toEqual(MISSING_ID_SOURCE);
  });

  it('refuses to resolve an environment without an ID source', () => {
    expect(thrownBy(() => createUIFnEnvironment())).toEqual(MISSING_ID_SOURCE);
    expect(thrownBy(() => createUIFnEnvironment({ locale: 'de-DE' }))).toEqual(MISSING_ID_SOURCE);
  });

  it.each<UIFnEnvironment>([
    { locale: 'de-DE' },
    { scopeId: '' },
  ])('accepts an explicit idBase as the ID source of an overlay with environment %j', (env) => {
    const dialog = publicCore.createDialogController({ idBase: 'account' }, env);
    expect(dialog.state.ids.contentId).toBe('dialog-content-account');
    dialog.destroy();
  });

  it('produces the same IDs for a scopeId in any creation order across module reloads', async () => {
    const renderIds = async (scopeIds: readonly string[]) => {
      vi.resetModules();
      const core = await import('../index');
      return Object.fromEntries(scopeIds.map((scopeId) => {
        const env = core.createUIFnEnvironment({ scopeId });
        const dialog = core.createDialogController({}, env);
        const select = core.createSelectController({ items: ['one'] }, env);
        const nested = core.createTabsController({ items: ['one'] }, env.child('nested'));
        const ids = [
          dialog.parts.content.getProps().id,
          select.parts.trigger.getProps().id,
          nested.parts.root.getProps().id,
        ];
        for (const controller of [dialog, select, nested]) controller.destroy();
        return [scopeId, ids];
      }));
    };

    const server = await renderIds(['header', 'settings']);
    const client = await renderIds(['other', 'settings', 'header']);

    expect(client.header).toEqual(server.header);
    expect(client.settings).toEqual(server.settings);
    expect(new Set([...server.header!, ...server.settings!]).size).toBe(6);
  });
});
