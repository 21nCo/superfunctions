import { acquireUIFnDomPlatformForAdapter as acquireUIFnDomPlatform, createUIFnNativeFormResetBinding, createUIFnPortalForAdapter } from '@uifn/dom';

/** Keep these imports out of the shared renderer and the definitions of simple parts. */
export const svelteDomMount = { acquireUIFnDomPlatform, createUIFnNativeFormResetBinding, createUIFnPortalForAdapter } as const;
