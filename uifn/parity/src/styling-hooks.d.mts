import type { StylingHookPrimitive } from '../../catalog/src/styling-hooks.mjs';

export const stylingHooks: ReadonlyMap<string, StylingHookPrimitive>;
export function checkStylingHooks(vector: any, adapter: {
  mount(vector: any, runtime: any): Promise<{ bridge: any; unmount(): Promise<void> }>;
  act(action: () => Promise<void>): Promise<void>;
}): Promise<string[]>;
