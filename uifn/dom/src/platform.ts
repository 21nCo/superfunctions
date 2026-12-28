import {
  acquireUIFnDomPlatformForAdapter,
  createAdapterPlatform,
  modalFactories,
  type CreateUIFnDomPlatformOptions,
  type UIFnDomPlatform,
  type UIFnSharedDomPlatform,
} from './adapter-platform';
import { createUIFnModalManager } from './modal';

export {
  acquireUIFnDomPlatformForAdapter,
  type CreateUIFnDomPlatformOptions,
  type UIFnDomPlatform,
  type UIFnSharedDomPlatform,
};

export function createUIFnDomPlatform(options: CreateUIFnDomPlatformOptions): UIFnDomPlatform {
  const platform = createAdapterPlatform(options);
  modalFactories.set(platform, createUIFnModalManager);
  return platform;
}

export function acquireUIFnDomPlatform(options: CreateUIFnDomPlatformOptions): UIFnSharedDomPlatform {
  const lease = acquireUIFnDomPlatformForAdapter(options);
  modalFactories.set(lease.platform, createUIFnModalManager);
  return lease;
}
