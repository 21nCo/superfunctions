import { fileURLToPath } from 'node:url';

import { createCanvasMetadata, readCanonicalPrimitives } from '../../../scripts/uifn-delivery-generator.mjs';
import { registry } from './fixtures.mjs';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

/** The metadata that `npm run build --workspace @uifn/catalog` writes. */
export const canvasMetadata = JSON.parse(createCanvasMetadata(readCanonicalPrimitives(repoRoot).primitives, registry));

export const text = (value) => ({ kind: 'text', text: value });
export const component = (primitive, props, slots) => ({ kind: 'component', primitive, props, slots });
