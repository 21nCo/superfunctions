// Scaffolded @uifn dependencies must match the versions this repository ships: the catalog records each
// adapter's workspace version and a source install rejects a project that pins another one. Reading them
// from the workspace manifests at build time keeps the preset pins in step with every version bump.
import { version as components } from '../../../components/package.json';
import { version as componentsReact } from '../../../components-react/package.json';
import { version as componentsSolid } from '../../../components-solid/package.json';
import { version as componentsSvelte } from '../../../components-svelte/package.json';
import { version as react } from '../../../react/package.json';
import { version as recipes } from '../../../recipes/package.json';
import { version as solid } from '../../../solid/package.json';
import { version as svelte } from '../../../svelte/package.json';
import { version as theme } from '../../../theme/package.json';

export const UIFN_WORKSPACE_VERSIONS = {
  '@uifn/components': components,
  '@uifn/components-react': componentsReact,
  '@uifn/components-solid': componentsSolid,
  '@uifn/components-svelte': componentsSvelte,
  '@uifn/react': react,
  '@uifn/recipes': recipes,
  '@uifn/solid': solid,
  '@uifn/svelte': svelte,
  '@uifn/theme': theme,
} as const;
