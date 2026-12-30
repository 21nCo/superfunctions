export * from './adapter-bindings';
export * from './focus-scope';
export * from './focusable';
export * from './form';
export * from './gesture';
export * from './hooks';
export * from './input';
export * from './layers';
export * from './live-region';
export * from './modal';
export * from './navigation';
export * from './overlay';
export * from './platform';
export * from './pointer';
export * from './popup';
export {
  createUIFnPortal,
  observeUIFnPortalContext,
  readUIFnPortalContext,
  resolveUIFnPortalTarget,
  UIFN_PORTAL_CONTAINER_CAPABILITY,
  type UIFnPortalEnvironment,
  type UIFnPortalHandle,
  type UIFnPortalOptions,
  type UIFnPortalTarget,
} from './portal';
export * from './positioning';
export * from './presence';
export * from './scope';

export const domPackageBoundary = {
  name: '@uifn/dom',
  ownsBrowserBehavior: true,
} as const;
