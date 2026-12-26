# Architecture reports

The public repository's **Architecture report** workflow scans all of dev once a night, and any branch when it is started by hand (`gh workflow run architecture-report.yml --ref <branch>`). It does not run on pull requests or merges, so a finding shows up the morning after the merge. A release compares its own package's exports with npm in `publish-tag.yml`, on the exact artifact it is about to publish. The report never fails a check or stops a release. A flag records a suspected violation, a warning records a coverage gap, and a pass counts a completed comparison within the stated coverage. The job logs list individual flags and warnings.

- Import boundaries scan tracked npm workspace sources and runtime manifests, excluding test and fixture file conventions. The check looks for relative imports into another workspace, package subpaths absent from its export map, source and runtime dependencies that form cycles, and dependencies from core to implementation packages or from Superfunctions to product packages. Explicit type-only declarations are checked against public entry points and left out of runtime direction and cycle checks. Bare subpath imports into legacy packages without export maps produce coverage warnings. Workspace aliases, Python imports, runtime condition selection, and erased inline type imports are outside its coverage.
- Public API compares exact public entry points in each built npm tarball against the package's npm `latest` tarball. It checks whether an entry with a packed file in the release still has a packed file in the candidate. A missing entry is flagged unless the candidate has a new major version, or a new minor version for a 0.x baseline. The report warns about wildcard surfaces it cannot enumerate. It also warns that Node 22 synchronous loading, default and other runtime conditions, global TypeScript declarations, and dynamic CommonJS exports are unsupported. An entry-point pass covers packed files only. [SFNS-425](https://linear.app/21n/issue/SFNS-425/verify-consumer-compatibility-in-the-superfunctions-architecture) tracks consumer verification for the unsupported cases.
- Function UI layering checks each function framework package (`<fn>/svelte`, `<fn>/react`, `<fn>/solid`, not `uifn/*`) against the function UI packages rule in `AGENTS.md`. It flags `@uifn/*` in `dependencies`, a `@uifn/*` peer that is not optional in `peerDependenciesMeta`, a `@uifn/*` import outside `src/ui/`, a package that imports UIfn without a `./ui` export, and a raw colour literal (hex, `rgb()`, `hsl()` and similar) in a `src/ui/` Svelte, CSS, TSX or JSX file. It warns about a `*` UIfn peer range and about raw `px`, `rem` or `em` sizes in those files. It also flags a directly imported `@uifn/*` package that is not an optional peer, and a relative import from outside `src/ui/` into it. Test, fixture and story files are excluded. Coverage limits: it reads `src/` and root-level files, not entry points elsewhere in a package, and it does not resolve `exports` targets to follow the root entry. It is report-only while it is tuned, and blocks once the owner approves.

Run the import scan with `node scripts/architecture/import-boundaries.mjs`. Run a single packed comparison with `node scripts/architecture/public-api.mjs 0 1 @datafn/core` after installing workspace dependencies.
Run the function UI layering scan with `node scripts/architecture/function-ui-layering.mjs` (its test: `node --test scripts/architecture/function-ui-layering.test.mjs`).

## Reading the nightly result

Each run's summary lists the new and the open findings. The same result is in one file, `architecture-report.json` (90 days, artifact `architecture-report`), for a daily check to read:

```sh
run=$(gh run list -R 21nCo/superfunctions --workflow architecture-report.yml --event schedule --status completed --limit 1 --json databaseId --jq '.[0].databaseId')
dir=$(mktemp -d)
gh run download "$run" -R 21nCo/superfunctions --name architecture-report --dir "$dir"  # $dir/architecture-report.json
```

- `findings` holds every open finding with its `check` and `since`, the time of the result that first had it. A finding is new when its `since` is later than the `date` of the last result you read. In the first result, or when no earlier one is left, every finding is new.
- A file's second finding with the same text counts as a finding of its own. Which of them is new is told by their order in the file, not by what the line says.
- `unfinished` names the scans, parts and packages that could not be checked. Their earlier findings are kept as open.
- A missing file, or a `date` more than a day old, means the report itself did not run.
