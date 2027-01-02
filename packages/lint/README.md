# @superfunctions/lint

Run rule packs over a Superfunctions project to find imports, calls, string literals, SQL and route files. The library uses the project’s file walker and skips tests by default.

Lint currently supports macOS and Linux only. On Linux, it verifies source paths through `/proc/self/fd`.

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

`loadProject` runs the project’s JavaScript and TypeScript configuration files, so lint only projects you trust. Inside a Git worktree, Git must be on PATH.

Each rule can use a declarative `match`, a `check(file, ctx)` callback, or both. Combine matchers with `any`, `all` and `not`. Use `appliesWhen` to gate a rule on a declared package version and pack-level `facets` to expose custom source data to callbacks. Give custom facets names that are unique across the packs in a run.

A rule's `check` can pass `info`, `warn`, or `error` as `defaultSeverity` to `ctx.report()` for an individual finding. Project rule overrides, adoption decisions (including configured adapters and libraries), adoption scopes, allow entries, exceptions, and inline disables take precedence. Adoption inferred from a dependency alone still permits the default. The baseline uses the resolved finding.

Rule IDs must be unique across all packs in a run because fingerprints use the rule ID.

The engine scans `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs` and `.sql` files, plus Svelte, Vue and Astro files. A pack can request additional source types with `fileExtensions: ['html', 'css']`. Use lowercase extensions without dots. A pack runs on the default types and the extra types it requests.

Use `formatJson(findings)` for schema-versioned output with a fingerprint that stays stable when a finding moves within a file.

Pass `{ includeCounts: true }` as the second argument to `formatJson` when your consumer expects severity counts on every run. A clean run then includes zero counts.

Supply-only runs and runs with a function pack include dependency-only adoption notes by default. For runs with only generic packs, pass `includeAdoptionNotes: true` to `runLint` to receive those notes.

`runLint` contacts npm to check dependency version lag only when `lint.versionLag` is set.

If the project's `lint` configuration fails schema validation, `runLint` rejects with a `LintConfigurationError`. It provides `exitCode: 2` for command callers and includes the JSON pointer for each schema validation issue.

Imports and calls are read most accurately when TypeScript 5.5 or later, below 7, is installed. TypeScript 7 has no compiler API. Without a usable version, JSX text such as `Use legacy()` can count as a call. Calls written as `client['name']()` are not found with any version.

Tests are skipped unless you pass `includeTests: true`. They are files named `*.test.*` or `*.spec.*`, the folders `__tests__` and `__mocks__`, and a `test` or `tests` folder directly inside the project root, a workspace member or a folder with a Superfunctions config.
