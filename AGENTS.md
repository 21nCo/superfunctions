# Agent instructions

## Repository model

Two repositories share this tree (SFNS-121):

- `21nCo/superfunctions`, base branch `dev`: the public repository. Every shared path and every public-owned function is developed here.
- `21nCo/super-functions.next`, base branch `next`: private. It holds the `next`-owned functions, plus a copy of everything public that the sync keeps up to date.

The ownership manifests below decide where a path or package lives, not whether it has been published. The target is that a function moves to the public repository when it is ready to publish. A function already published from `next` stays `next`-owned until it is promoted, and only `next` may publish it; for now the release gate (`scripts/assert-release-ci.mjs`) refuses every CI-gated `next` release until SFNS-160 proves `next`'s CI.

**If this checkout is `21nCo/super-functions.next`, also read `NEXT.md`.** It holds the `next`-only instructions; this file states the model both repositories share. `git remote get-url origin` tells you which checkout you are in.

### The invariant

Every path has exactly one owner repository, and every npm package and Python project has exactly one publishing repository. Shared code flows one way only: from public `dev` to `next`, through the sync.

- `superfunctions.owners.json` lists everything the public repository owns: top-level directories, root files, release slugs and Python projects. It exists in both repositories. On `dev`, a path or package it does not list is an error.
- `superfunctions.owners.next.json` exists only on `next` and lists the `next`-owned entries. On `next`, a path it does not list is public-owned, with one exception: `.depot/workflows/next-*.yml` is `next`-owned there without a manifest entry, and a tracked one is an error on `dev`.
- `package-lock.json` and `Package.resolved` are generated: each repository regenerates its own and they are never ported.
- `node scripts/verify-owners.mjs` checks the manifests against the tree, and `node scripts/verify-public-boundary.mjs` fails when the public tree has a tracked top-level path or a release or workspace package that `superfunctions.owners.json` does not list, or a `*fn` import or dependency that is neither a public workspace package nor allowed in `scripts/public-boundary.allow.json`. CI runs both. The boundary check covers only those rules: it does not look for other `next`-only content in files under allowed directories, or in the history a promotion imports, so review those yourself (see `scripts/promote.md`).

### Find a path's owner

```sh
node scripts/owners.mjs <path>...     # prints "<path>: public", "next" or "generated"
```

Paths are relative to the repository root. On `dev` an unlisted path is an error (exit status 1). `--repo public|next` selects which repository's rules apply; the default is `next` when `superfunctions.owners.next.json` is present and `public` otherwise. Only a `next` checkout has the `next` manifest, so on `dev` `--repo next` answers only for paths the public manifest lists and fails (exit status 1) for any other path, such as `NEXT.md`, instead of guessing: ask in a `next` checkout. Edit a path only in the repository that owns it. A change to a public-owned path made on `next` is overwritten or conflicts at the next sync.

### Where shared fixes land

A shared fix needed by a `next` function lands on `dev` first and reaches `next` through the sync. Do not make it on `next`, even when only a `next` function needs it today. Packages publish only from the repository that owns them: the publish workflows refuse a tag for another repository's package.

### The sync

The sync is a real merge of `dev` into `next`, never a squash or rebase, so the merge base keeps advancing. It runs on `next` from the branch `sync/dev` as one standing PR, triggered by every push to `dev`, nightly and by hand. It merges itself when `next`'s CI and the ownership guard pass and every public-owned path is identical to `dev`. Otherwise the PR stays open, labelled `sync-blocked`, with the failing check named in a comment. Do not hand-port public changes to `next`; wait for the sync, or fix what blocks it.

Workflows in `.github/workflows` are public-owned and reach `next` through the sync. A job that must not run on `next` carries `if: github.repository == '21nCo/superfunctions'`, which `verify-owners` checks.

### Promotion

A `next` function moves to the public repository when it is ready to publish. `scripts/promote.mjs` imports its directory from `next` with history and makes it public-owned in the manifests and release lists. It moves code only: the operator moves the function's open Linear issues as the script lists. Follow `scripts/promote.md`. Never copy a `next` directory into `dev` by hand.

### Linear issues

Every Linear issue for either repository starts with a line naming the repository and base branch it changes:

```text
Repository: <repo>, base branch <branch>
```

For example `Repository: 21nCo/superfunctions, base branch dev` or `Repository: 21nCo/super-functions.next, base branch next`. Work in the checkout and branch it names. An issue that creates a new `next`-owned entry registers it in `superfunctions.owners.next.json` on `next`, because an unregistered path there is public-owned. A change to an existing public-owned path lands on `dev` first, never on `next`. If the issue would change a path the other repository owns in any other way, stop and say so instead of editing it.

## Bare npm package names

- Every product's unscoped (bare) npm package is its front door. `superfunctions` (bare) is the Superfunctions CLI (`@superfunctions/cli`, bins `superfunctions` and `sfs`), never a barrel of all packages.
  - With a CLI, the bare package's `bin` maps the product name to the CLI executable, so `npx <name>` runs it. With a core SDK, `exports["."]` is that core (a re-export of `@<scope>/core` is fine), so `import … from "<name>"` gives the core.
  - A product with a CLI but no SDK ships only the bin. An SDK with no CLI ships only the core export, and adds the bin later (adding it doesn't break importers). A product with neither gets no bare package.
- A bare package belongs to, publishes from and is registered in the owners manifest of the same repository as the product's scoped packages. `publish-tag.yml` builds it in the same release, at the same version as whichever of `@<scope>/core` and `@<scope>/cli` the product has (a product with both aligns their versions before its first bare release, then releases all three together), through OIDC trusted publishing (one trusted publisher per bare name; never npm tokens). The README's name-claim step (a `0.0.0` publish so the trusted publisher can be attached) still applies to a new bare name; no placeholder ships past it.
- When the bare package also exports a core, keep the CLI's heavy dependencies out of its default install graph, direct or through `@<scope>/cli`: the bin loads them lazily and makes the version-matched CLI available when it runs, so SDK importers don't install, load or bundle them. A CLI-only bare package such as `superfunctions` just depends on what its CLI needs.
- Scoped packages stay canonical for granular imports. Names npm refused as "too similar" use their scopes only. No placeholder bare packages: each released one is the CLI and/or the core.
- The bare package's README is the product's full README (what it is; `npx <name>` when it has a CLI and `npm install <name>` when it has a core; CLI usage with the main commands; SDK usage importing from `"<name>"`; configuration; docs links); scoped packages are listed only as secondary metadata in a short `## Packages` section near the end, never as the main redirect. Keep it in step with the product's READMEs (CLI usage from the CLI's README, SDK usage from the core's) by generating it from `front-door.template.md` with `npm run readmes:bare` (README, "Bare packages"); CI checks it. README updates for a feature ship in that feature's release; a README-only change ships as a patch of the bare package with whichever of its core and CLI it has.

## Shared package documentation

A change to a shared package's public API must update its reference page under `docs/content/docs/packages/` in the same pull request. Each page identifies its package in frontmatter. The checker and site build accept a matching shared manifest, a public npm release with a matching package manifest, or a public PyPI ownership entry. A matching shared manifest without public registration renders with the status `Not published`. Public registration enables the registry lookup. Run `npm run check:package-coverage --workspace @superfunctions/docs` to check coverage. The docs test task reports missing pages and function entries while the package pages are being added.

## Function server setup

An app describes a function first and starts it second. Tools such as the Superfunctions CLI read the description, so it must load without a database, a network or secrets. Details and an example: `scripts/architecture/function-server-setup.md`.

- **Describe:** `const app = authfn({ plugins })` returns a declaration made of schema, plugins and config. It has `getSchema()`, which returns `{ version, schemas }`, and carries the `superfunctions.app` symbol. Importing the package or building the declaration opens nothing and starts nothing.
- **Start:** `app.createServer({ database, ... })`. The option is called `database` in every function. Secrets, providers and callbacks go here.
- A function that writes its own tables says `migrations: "own"` in the object behind the symbol and needs no `getSchema()` in the common form. A server without tables has a declaration without `getSchema()` and without the symbol. A helper that owns a table outside the main server publishes a `getSchema()` for it.
- Outside the rule: functions with no server and no tables, SearchFn, the BotFn persistence service, superconsole and the shared packages under `packages/`.
- Every function folder has an entry in `scripts/architecture/function-declarations.json`, and CI loads each declaration from the built package. Functions that do not follow the rule yet are exceptions there, each with its issue. An exception leaves the list with the change that makes the function comply. A new function follows the rule from the start and gets no exception.
- Published one-step setups keep working. Removing one takes a major version and its own decision.

## Function UI packages

Owner decision, Dec 19, 2026. It covers a function's end-user screens (sign-in, API keys, billing and the like). A package that already ships screens another way, such as mdfn's components packages, keeps its layout until a named issue migrates it. Details and an example `package.json`: `scripts/architecture/function-ui-packages.md`.

- Each function ships one package per framework (for example `@authfn/svelte`). No separate screens packages. Ready-made screens live under its `./ui` subpath (`@authfn/svelte/ui`).
- UIfn is an optional peer dependency (`peerDependenciesMeta`), never in `dependencies`, and loads only through `./ui`. An app that imports only the client wrappers needs no UIfn install and bundles no UI: the tarball carries the screen files, but the root entry never imports them.
- Three layers: (1) the headless client and stores; (2) framework-neutral screen logic (state, actions, validation) in the function's client or core package; (3) styled screens built on UIfn components.
- Screens style only through UIfn semantic tokens and `--uifn-*` CSS variables, never a hard-coded colour, shape, typography or space value that a token covers; a value with no token is a named local constant. React and Solid screens follow the UIfn React and Solid component packages.
- While UIfn is 0.x: explicit peer ranges, `./ui` marked experimental until the UIfn proof gate (21N-19), and reuse of the `@uifn/sf` contracts.

## Codex hooks (Entire)

- Entire's Codex hooks live in the global Codex config (`~/.codex/hooks.json`). Do not add or commit a repo-level `.codex/hooks.json`.
- `entire enable` and `entire agent add codex` write `.codex/hooks.json` into the repo. If you run either one, delete that file afterwards; it is gitignored so it should never reach a commit.
- If the Entire hooks are missing on your machine, add them to `~/.codex/hooks.json`, not to this repo.

## Test fixtures and secret scanning

GitGuardian scans every commit of every PR. A later commit cannot clear a value it flags, so each finding needs manual triage in the dashboard. In 30 days to 2026-11-17, all 11 findings on this repository were made-up test values.

- Made-up tokens, keys, secrets, passwords, IDs and signatures in tests, fixtures, docs and examples must look fake: low entropy and self-describing, such as `test-app-account-token`, `test-password`, `example-api-key` or the UUID `00000000-0000-4000-8000-000000000001`. Do not put random-looking strings (generated UUIDs, base64, long hex) under names like `token`, `secret`, `key`, `password` or `auth`.
- When a format check needs a realistic shape, build the value in the test (for example, base64-encode a readable string) rather than committing an opaque literal.
- When a test needs a published external vector, such as the Standard Webhooks signing vectors or an RFC example, do not change its values, and cite its source in a comment next to it. Build its secret-shaped parts at runtime from their bytes or plain text instead of committing the encoded literal, as `referenceSecret` does in `billfn/provider-dodo/src/__tests__/contract.test.ts` (or `btoa('Aladdin:open sesame')` for the RFC 7617 example). Only when that is not possible, commit it verbatim and say in the PR description that GitGuardian may flag it as a test credential.
- Credentials for throwaway CI services are built per run, never written as literals (see the `format()` values in `.github/workflows/storage-r2-minio.yml`).
- Never commit a real secret, even temporarily.

## Copied test code

- Before writing a test, reuse or extend the package's shared test helpers instead of copying setup or assertions: the testing packages (`mcpfn/testing`, `devfn/testing`, `devfn/test-support`, `reviewfn/testing`, `mdfn/testing`, `mailfn/testing`, `packages/oauth-testing`) and the per-package helpers, for example `apifn/contracts/__tests__/helpers.ts`, `apifn/sdk/__tests__/helpers.ts`, `authfn/oauth-provider/src/__tests__/harness.ts`, `authfn/oidc-issuer/src/__tests__/helpers.ts`, `authfn/core/src/__tests__/sqlite/fixture.ts`, `datafn/server/__tests__/helpers/seed-fixture.ts`, `datafn/server/__tests__/drizzle-sqlite/fixture.ts`, `datafn/server/__tests__/workerd/d1-harness.ts` and `billfn/core/test/workers/fixtures.ts`. When a package has none, put a helper used by several test files next to them as `__tests__/helpers.ts`. Add a case to an existing `it.each`/`test.each` table instead of pasting another test, and move repeated setup into `beforeEach` or a file-local factory.
- New copies are flagged in review: the Linear loops' `jscpd-new-clones` local gate and the hand-made review loop's copies check report any copy of at least 10 lines and 100 tokens that `dev` does not have, inside one file or across files, as a warning to fix or explain (they don't block yet). Existing duplication never counts as a new copy, including an edit that stays wholly inside existing copies (each side of the clone maps entirely into a different copy of the same block on `dev`), which the checks' output may list separately as not counted; a clone with any added line counts as new. Check locally with `(B=$(git merge-base origin/dev HEAD) && C=$(mktemp) && trap 'rm -f "$C"' EXIT && (git show "$B:.jscpd.json" 2>/dev/null || echo '{"ignore":["**/node_modules/**","**/dist/**","**/build/**","**/.svelte-kit/**","**/coverage/**","**/__generated__/**","**/*.generated.*","**/*.gen.*","**/*.min.js"]}') > "$C" && npx -y jscpd@5.4.3 -c "$C" --baseline-from-ref "$B" --fail-on-new-clones 0 --format typescript,tsx,javascript,jsx,svelte --min-tokens 100 --min-lines 10 --max-size 1gb --reporters silent .)` (exit 1 with jscpd's `found N new clones` message means new copies; any other error on stderr is a setup or scan failure, not a finding; add `--reporters json --output <temp dir>` to list the copies, marked `isNew`). Like the checks, it compares with the merge base and uses its ignore list (or the checks' defaults when it has none); an approximation, since jscpd's own baseline can report an edit wholly inside existing copies as new, which the checks don't count.
- Generated output (any `generated/` directory, such as uifn's and the examples' database schemas) and files that must repeat on purpose (the `*/bare/` front-door files, Google Discovery snapshots) are listed in `.jscpd.json` and in `sonar.cpd.exclusions` in `.sonarcloud.properties`; add a new one to both instead of reshaping it (the checks read `.jscpd.json` from the base branch, so a new entry applies once it is merged).
