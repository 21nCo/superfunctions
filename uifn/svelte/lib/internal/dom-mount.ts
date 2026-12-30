import { acquireUIFnDomPlatformForAdapter as acquireUIFnDomPlatform, createUIFnNativeFormResetBinding, createUIFnPortalForAdapter as createUIFnPortal } from '@uifn/dom';

/** Keep these imports out of the shared renderer and the definitions of simple parts. */
export const svelteDomMount = { acquireUIFnDomPlatform, createUIFnNativeFormResetBinding, createUIFnPortal } as const;
