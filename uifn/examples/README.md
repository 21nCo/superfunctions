# uifn examples

Private Workbench apps for exercising `@uifn/*` components, patterns, Superfunction-backed panels, and browser QA in realistic routes.

## Workspace Layout

- `@uifn/examples` - command hub for Workbench apps
- `@uifn/examples-shared` - shared inventories, QA contracts, route manifests, fixtures, and report schemas
- `@uifn/example-react-workbench` - React Workbench app
- `@uifn/example-svelte-workbench` - Svelte Workbench app
- `@uifn/example-solid-workbench` - Solid Workbench app
- `swiftui-workbench` - macOS and iOS Workbench app for `UIFnSwiftUI`, with automated accessibility audits; an Xcode project, not an npm workspace (see [its README](swiftui-workbench/README.md))

## Commands

Run from the repository root:

```bash
npm run verify:uifn-examples
npm run verify:uifn-browser
npm run verify:uifn-overlays
npm run verify:uifn-workbench
npm --workspace @uifn/examples run dev:react
npm --workspace @uifn/examples run dev:svelte
npm --workspace @uifn/examples run dev:solid
npm --workspace @uifn/examples run build
```

`npm run verify:uifn-examples` performs the canonical workspace, manifest, executable-contract, visual-baseline inventory, build, docs, and offline checks for the example bundle.

`npm run verify:uifn-browser` starts or reuses the Workbench dev servers and runs Playwright Chromium against real routes. It supports filters such as `--framework react`, `--family component`, `--profile overlay`, `--slug popover`, and `--route /components/button/qa/default`.

`npm run verify:uifn-overlays` runs the focused overlay and collision subset for dropdown-menu, context-menu, menubar, select, combobox, popover, hover-card, tooltip, dialog, alert-dialog, and sheet.

Product scenarios live under `/scenarios` and link each covered component, pattern, and Superfunction panel back to its focused QA route.

## Browser QA Semantics

Browser QA assertions execute the actions declared by each fixture contract. Form routes type into a control owned by the component root, dispatch a real submit event, inspect `FormData`, callback-visible state, disabled stability, and invalid ARIA. Data-rich routes perform table sort/filter/keyboard selection, calendar/date-picker keyboard selection with min/max boundaries, command filtering and selection, resizable pointer/keyboard changes, and sidebar responsive/persistence flows.

Overlay routes use distinct viewport-edge, mobile, scroll-container, overflow-clipping, transformed-parent, long-content, nested-overlay, and RTL stages. They verify exact trigger/content association, viewport and fixture boundaries, contract-specific alignment tolerance, Escape and outside-click dismissal, focus return, and dialog focus trapping/scroll locking.

Pattern and Superfunction routes render product data and callback-specific actions instead of marker cards. SF routes create fixture-scoped fake clients and counters; browser interception rejects cross-origin traffic and same-origin `fetch`/XHR-style API traffic.

Visual QA records exact screenshot hashes plus full-resolution threshold hashes, DOM clipping, text-node overlap, semantic token presence, axe results, and keyboard naming. The threshold hashes tolerate only sub-quantization antialiasing noise; meaningful drift still fails. Missing exact or threshold hashes fail visual scope. The canonical matrix is one reviewed route per contract across three frameworks, four themes, and three viewports. Baselines live at `uifn/examples/browser-qa/baselines/visual-hashes.json` and only update when explicitly run with:

```bash
UIFN_UPDATE_VISUAL_BASELINES=1 npm run verify:uifn-browser -- --scope visual
```

`npm run verify:uifn-browser -- --shape-only` checks the square, soft, and round presets on the Svelte tabs workbench at the desktop viewport in light and dark. Run it in the Playwright Ubuntu container pinned in `.github/workflows/uifn-browser.yml` for matching fonts and Chromium. The check compares against the checked-in PNGs. It allows a channel difference of up to four on 64 pixels, plus up to eight extra pixels with a maximum channel difference of one. Run with `UIFN_UPDATE_VISUAL_BASELINES=1` to update the six PNGs and their hashes together. A recorder stops if another process is writing the same manifest. Use a separate `UIFN_VISUAL_BASELINE_PATH` for parallel runs. A custom manifest such as `test-baselines.json` stores its PNGs in `test-baselines.json.svelte-shapes/` alongside it.

`npm run verify:uifn-browser -- --selection-only` checks the styled selection and navigation controls (select, combobox, listbox, command, tabs, segment group, toggle group, switch, checkbox, checkbox group and radio group) in the Svelte workbench fixture grid in light and dark at desktop and mobile sizes with the soft shape. Select and combobox are also captured with their popup open (opened from the keyboard, so the selected and highlighted options both show), as full-viewport snapshots stored under separate `popup-open` keys and `<slug>-popup-open-<theme>-<size>-soft.png` references, with the workbench chrome left out as for overlays. Use the same pinned container and update flag to record those snapshots.

`npm run verify:uifn-browser -- --data-display-only` checks the styled data display components (table, pagination, progress, meter, card, separator and scroll area) in the Svelte workbench fixture grid in light and dark at desktop and mobile sizes with the soft shape. It also caps the table's height and tabs backward through its rows, first with its own header and then with one a button makes taller, so a focused control that stops under the sticky header fails. A Firefox pass (the pinned container has it; elsewhere run `npx playwright install firefox`) does the same with styled 40px row buttons under a 76px header, including their focus outline. The scroll area also has to show both custom bars instead of the native one, move their thumbs with the viewport, scroll when a thumb is dragged, and go back to the native bar when only one custom bar is left. Use the same pinned container and update flag to record those snapshots.

`npm run verify:uifn-browser -- --shell-only` checks the app shell page (`/shell` in the Svelte workbench, built from `@uifn/shell-svelte`) as full-viewport snapshots in light and dark at desktop and mobile sizes with the square and soft shapes, stored as `app-shell-<theme>-<size>-<shape>.png`, and again with the command palette opened by its shortcut, stored as `app-shell-palette-open-<theme>-<size>-<shape>.png`; axe checks the open palette as well. On mobile the sidebar and the details panel start closed. It also checks the settings pages, `/shell/settings` (every appearance setting editable) and `/shell/settings/scheme` (only the colour scheme editable), stored as `settings-<theme>-<size>-<shape>.png` and `settings-scheme-<theme>-<size>-<shape>.png`; on mobile they open on the Appearance section. `--route` or `--slug` picks one of the pages. Use the same pinned container and update flag to record those snapshots.

`npm run verify:uifn-browser -- --no-flash-only` reloads the Svelte workbench home page and the app shell pages with a dark appearance saved, on a throttled connection with the cache disabled. It holds the app's main module back and fails unless the frame painted before any app code is the dark canvas colour and the page stays dark while it loads. The frames are saved under `uifn/.conduct/evidence/browser-qa/no-flash/`, with the server mode first in the name. It checks the built workbench; set `UIFN_WORKBENCH_SERVER_MODE=dev` to check the dev server. `--route` picks one page.

`npm run verify:uifn-browser -- --overlays-only` opens each styled overlay in the Svelte workbench and checks full-viewport snapshots in light and dark at desktop and mobile sizes with the soft shape. Use the same pinned container and update flag to record those snapshots. Only the open overlay is under test, so the comparison leaves out the workbench chrome (topbar, sidebar and page header), whose text can render with different anti-aliasing when unrelated styles change. The overlay surface and a 48-pixel margin around it still count where it covers the chrome. In the chrome, only changes next to an edge in the reference (glyph anti-aliasing) are left out, up to 1,024 pixels, so a broken chrome is caught. Changes on flat chrome still count: small ones take the usual 64-pixel budget and larger ones an allowance of 32 pixels, so a scrim gap or a moved border over the chrome still fails. `node --test uifn/examples/browser-qa/src/assertions/visual.test.mjs` covers the comparison.

If an interrupted recording leaves an empty `<manifest>.lock` directory, confirm that no recorder is active for that manifest before removing the directory and retrying.

Long browser gates emit structured progress to stderr while keeping JSON on stdout. Use deterministic sharding for CI or local diagnosis:

```bash
npm run verify:uifn-browser -- --list-shards --shard-count 5
npm run verify:uifn-browser -- --shard-count 5 --shard-index 0
npm run verify:uifn-workbench -- --shard-count 5
```

Each route has a timeout envelope and fails with `UIFN_BROWSER_ROUTE_TIMEOUT` if it exceeds the configured limit. Override the default when diagnosing slow visual routes:

```bash
npm run verify:uifn-browser -- --route-timeout-ms 180000 --scope visual
```

Visual cells use an independent timeout (`UIFN_VISUAL_CELL_TIMEOUT_MS`, default 30 seconds), so one slow theme/viewport cell cannot consume the whole route matrix timeout.

## Dev Ports

- React Workbench: `6111`
- Svelte Workbench: `6112`
- Solid Workbench: `6114`

## Route Conventions

- `/components`
- `/components/:slug`
- `/components/:slug/states`
- `/components/:slug/qa`
- `/components/:slug/qa/:caseId`
- `/scenarios`
- `/scenarios/:slug`
- `/patterns`
- `/patterns/:slug`
- `/patterns/:slug/qa`
- `/sf`
- `/sf/:slug`
- `/sf/:slug/qa`
- `/qa/all`
- `/qa/overlays`
- `/qa/forms`
- `/qa/data-rich`
- `/qa/keyboard`
- `/qa/responsive`
- `/qa/themes`

## Notes

- These apps are private workspaces and are not published to npm.
- Examples use fake data and injected fake Superfunction clients only.
- Browser QA must not require real network, secrets, machine-local env files, or live Superfunction backends.
- Integrated pattern and Superfunction routes are experimental-demo surfaces and do not participate in the stable package gate.
