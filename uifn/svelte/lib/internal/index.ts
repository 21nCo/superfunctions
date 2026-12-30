import type { UIFnEnvironment } from '@uifn/core/environment';
import { acquireUIFnDomPlatform } from '@uifn/dom';
import { SveltePrimitiveBridge as Bridge, type AnyRecord, type SveltePrimitiveDefinition } from './compound.js';
import { svelteDomMount } from './dom-mount.js';

const publicDomMount = { ...svelteDomMount, acquireUIFnDomPlatform };

/** A consumer can register portals and custom installers even for a static contract. */
export class SveltePrimitiveBridge<TInputs extends object = AnyRecord> extends Bridge<TInputs> {
  constructor(definition: SveltePrimitiveDefinition<TInputs>, inputs: TInputs, environment: UIFnEnvironment) {
    super(definition, inputs, environment, publicDomMount);
  }

  // Render snippets receive the same bridge implementation without loading this entry point.
  static [Symbol.hasInstance](value: unknown): boolean {
    return this === SveltePrimitiveBridge ? value instanceof Bridge : super[Symbol.hasInstance](value);
  }
}

export {
  splitSvelteRootProps,
  type SvelteItemSelectProps,
  type SveltePrimitiveCompositionProps,
  type SveltePrimitiveDefinition,
  type SveltePrimitivePartProps,
  type SveltePrimitiveRenderPayload,
  type SveltePrimitiveRootProps,
} from './compound.js';
export type { ButtonRootOwnProps } from './button-link.js';
