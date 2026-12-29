# @superfunctions/lint

Run rule packs over a Superfunctions project to find imports, calls, string literals, SQL and route files. The library uses the project’s file walker and skips tests by default.

Lint currently supports macOS and Linux only.

```sh
npm install @superfunctions/lint @superfunctions/project
```

```ts
import { formatText, runLint, type Pack } from '@superfunctions/lint';
import { loadProject } from '@superfunctions/project';

const pack: Pack = {
  id: 'migration',
  engine: '^0.1',
  rules: [{
    id: 'migration/legacy-store',
    message: 'Use the shared store adapter.',
    match: { importFrom: '@example/legacy-store' },
  }],
};

const project = await loadProject({ cwd: process.cwd() });
const findings = await runLint({ project, packs: [pack] });
process.stdout.write(formatText(findings));
```

Each rule can use a declarative `match`, a `check(file, ctx)` callback, or both. Combine matchers with `any`, `all` and `not`. Use `appliesWhen` to gate a rule on a declared package version and pack-level `facets` to expose custom source data to callbacks. Give custom facets names that are unique across the packs in a run.

Rule IDs must be unique across all packs in a run because fingerprints use the rule ID.

The engine scans `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs` and `.sql` files, plus Svelte, Vue and Astro scripts. When the TypeScript compiler API is available, it refines import and call detection. Pass `includeTests: true` to scan tests. Use `formatJson(findings)` for schema-versioned output with a fingerprint that stays stable when a finding moves within a file.
