# Changelog

## 0.0.57

- Refresh the UIfn component and adapter versions used by the installer.

## 0.0.56

- Use the updated UIfn package versions for preset and component installation.

## 0.0.55

- Keep the UIfn front door, Core and Registry aligned for the wrapped text and hover colours of buttons and badges.

## 0.0.54

- The signed catalog no longer records the versions of `@uifn/components`, `@uifn/recipes`, `@uifn/react`, `@uifn/svelte` and `@uifn/solid`, or the fingerprint of the generator. A new version of these packages needs no new catalog signature. Everything else in the catalog stays signed.
- The installer builds its component list from the verified catalog bytes, then fills in those five versions from a separate file. It refuses the catalog with `UIFN_REGISTRY_CATALOG_INVALID` when that file misses or adds a name or holds anything but an exact version, and when the catalog itself has one of these versions or a fingerprint, or lacks the version of another package.
- `buildRegistry` returns no artifacts from a catalog whose signature is invalid. It used to return them with `ok: false`. Artifacts passed in `catalogOverride` are still returned with `ok: false` in that case, as before.
- `buildRegistry` throws a `TypeError` when `payloadOverride` is not a string, and parses exactly the text whose bytes were verified.
- The registry rejects verified catalogs with invalid JSON, a malformed top level, or an unsupported schema version with `UIFN_REGISTRY_CATALOG_INVALID`, which the CLI reports before writing files.
- `uifn diff` and `uifn doctor` report unmodified installed files as `catalog-mismatch` when the catalog is invalid.
- `generatorSha256` is gone from `RegistryManifest`, `RegistryCatalogPayload`, the plan output and new lock entries. Lock files that have it still read.
- A project that is behind only on one of these versions now shows `registry-update-available` in `uifn diff`.

## 0.0.53

- Pin the Solid preset to the component package with declared Core and DOM type dependencies.

## 0.0.52

- Refresh the catalog and preset pins for the Svelte Input and Textarea fix and the matching UIfn package versions.

## 0.0.51

- Align the Registry version with Core and the UIfn front door for the styling hooks on headless parts.
- Regenerate the catalog for this release.

## 0.0.50

- Regenerate the catalog for the scroll-area scrollbars.

## 0.0.49

- Update UIfn dependencies for the selection item ID and typeahead fixes.

## 0.0.48

- Refresh the catalog for the arrow-key focus fixes in @uifn/core.

## 0.0.47

- Refresh the catalog for the Switch accessible name fix.

## 0.0.46

- Regenerate the catalog for the touch text size of fields.

## 0.0.45

- Update exact UIfn pins for the React context menu viewport update.
- Refresh the preset and catalog pins for the composed Svelte form controls.

## 0.0.44

- When a project write fails part-way, rollback now touches only paths it can still verify inside the project. It skips a target, or a parent directory, that has become a symlink, and restores files by renaming the original back into place instead of writing through the target.
- The result reports `rolledBack: false` and lists the paths in `notRestored` when any path could not be restored. The other paths are still restored, and rollback tries to remove the staging directory. When it cannot verify that the project directory is still the original one, or the removal fails, the staging directory stays, is listed in `notRestored` and the result is `rolledBack: false`. Before, the result always claimed a full rollback.
- The original of an updated or deleted file that rollback cannot put back is kept. It moves into a new `.uifn-kept-*` folder in the project, under its own relative path, and the error message names the folder. When it cannot be moved there, the staging directory stays and is listed in `notRestored`.
- The original file is secured before it is replaced or deleted, so rollback needs no new disk space and keeps the file's owner and permissions. An updated file stays in place until its replacement succeeds. A file on another filesystem than the project root, or one whose original cannot be secured, is refused before it is changed.
- A write that succeeded is final: when only the staging directory cannot be removed afterwards, the result stays `ok: true` and names that directory in `stagingLeft`.
- Rollback keeps directories that were already there, even when they are empty.
- Refresh the catalog pins for `@uifn/core` 0.0.44.

## 0.0.43

- Refresh the catalog for the controlled Toast list in @uifn/core.
- Refresh the catalog for the scroll-area thumb fix in @uifn/core.
- Refresh the catalog pins for the styled card state fixes.

## 0.0.42

- Update theme, component and recipe pins in the preset and source-install catalog for the switched-off elevation shadow fix.

## 0.0.41

- Refresh the catalog pins for the styled table accessibility fixes.

## 0.0.40

- Refresh the preset pins and the delivery catalog for the form control, menu selection, overlay offset, forced-colors and selector changes.
- The catalog takes its framework peer ranges from the UIfn framework packages: React and React DOM `>=18.3.0 <20`, Svelte `>=5.20.0 <6` and Solid `>=1.9.0 <2`. A project whose `package.json` allows a version below these is now refused with `UIFN_REGISTRY_DEPENDENCY_CONFLICT` when the install is planned, before any file is written, and no longer finds out after the install. The version is read from the section npm installs from, so a framework in `devDependencies` or `optionalDependencies` is checked too, and a supported one there is kept without a second entry in `dependencies`.

## 0.0.38

- Update theme, component and recipe pins in the preset and source-install catalog for theme stylesheet validation.

## 0.0.37

- Refresh preset pins and the delivery catalog for Toolbar keyboard navigation and for Select and Listbox typeahead.

## 0.0.36

- Refresh preset pins and the delivery catalog for the Svelte popup style fix.

## 0.0.35

- Update styled component and recipe pins in the preset and source-install catalog.

## 0.0.34

- Refresh preset pins and the delivery catalog for the shared core primitive runtime.

## 0.0.33

- Align exact UIfn dependencies with the @uifn/core editable selection fixes and the @uifn/adapter-kit shared event translation.

## 0.0.32

- Release alongside @uifn/core 0.0.32 and @uifn/components 0.0.23 so the uifn front door and the catalog match them.

## 0.0.31

- Release alongside @uifn/core 0.0.31 so the uifn front door matches both.

## 0.0.30

- Catalog @uifn/components-svelte 0.0.29 with the composed Svelte components.

## 0.0.29

- Pin generated source installs to the updated popup packages.

## 0.0.28

- Catalog the @uifn/components 0.0.21 styled data display release and its framework packages.

## 0.0.27

- Keep the scoped and bare UIfn front doors aligned with the Combobox filter fix.

## 0.0.26

- Pin generated presets to the styled selection follow-up versions.

## 0.0.25

- Use the current styled component packages in generated presets.

## 0.0.24

- Use the current overlay packages in generated presets.

## 0.0.23

- Regenerate the catalog for the updated styled controls.

## 0.0.22

- Regenerate the catalog for the new theme color roles.

## 0.0.21

- Update exact UIfn package versions for the Toast button fix.

## 0.0.20

- Add `Select.Native`, a native `<select>` part for system pickers.

## 0.0.19

- Regenerate the catalog for the coarse-pointer control size tokens.

## 0.0.18

- Regenerate the catalog for the updated profile persistence dependencies.

## 0.0.17

- Regenerate the catalog for the updated profile persistence dependencies.

## 0.0.16

- Regenerate the catalog for shape-aware styled components.

## 0.0.15

- Regenerate the catalog for the appearance boot and apply APIs.

## 0.0.14

- Regenerate the catalog for the updated appearance package versions.

## 0.0.13

- Advance obsolete first-party dependency pins during source updates when the prior catalog records them.

## 0.0.12

- Version aligned with @uifn/core for the Field control change (UIF-117).

## 0.0.11

- Update the generated catalog and preset pins for `@uifn/svelte` with the ARIA reference fix.

## 0.0.10

- Update exact UIfn package versions for brand palette support.

## 0.0.9

- Update the generated catalog and preset pins to `@uifn/theme` 0.0.6, `@uifn/recipes` 0.0.6, `@uifn/components` 0.0.6 and the 0.0.8 framework component packages.

## 0.0.8

- Update exact UIfn package versions for the public color roles.

## 0.0.7

- Update exact UIfn package versions for the token import.

## 0.0.6

- Update the signed registry catalog to match its UIfn dependency pins.

## 0.0.5

- Align preset and source-install dependencies with the packages carrying the token group metadata fix.
- The source catalog pins components and recipes at 0.0.2, React and Svelte adapters at 0.0.6, and the Solid adapter at 0.0.4. Update any older pins for these dependencies in `package.json` before running `uifn update`.

## 0.0.4

- `uifn --version` (also `-v` and `uifn version`) prints the package version.
- When the `uifn` front-door package starts this CLI, it names the exact version it expects in `BARE_EXPECTED_CLI`. If that names `@uifn/registry` at another version, `uifn` prints the mismatch and the `npx` command to run instead, and exits 1.
- The bin ships as ESM only (`dist/bin.mjs`, as before); the unused CommonJS bin build is dropped.
- Regenerated the source catalog so each component records `@uifn/react` 0.0.5, `@uifn/svelte` 0.0.5 and `@uifn/solid` 0.0.3 as its runtime adapter, and `uifn init` presets pin those adapters and `@uifn/components-{react,svelte,solid}` 0.0.3. The catalog signature is produced again by the release-signing workflow for the new catalog bytes.
- A project installed with 0.0.3 pins `@uifn/react` 0.0.4, `@uifn/svelte` 0.0.4 or `@uifn/solid` 0.0.2 (and `@uifn/components-*` 0.0.2), versions that were never published. `uifn update` on such a project reports `UIFN_REGISTRY_DEPENDENCY_CONFLICT`, as for any pin that differs from the catalog: set those pins to the versions above in `package.json`, then run `uifn update`.

## 0.0.3

- Regenerated the source catalog so each component records `@uifn/react` 0.0.4, `@uifn/svelte` 0.0.4 and `@uifn/solid` 0.0.2 as its runtime adapter. The catalog signature is produced again by the release-signing workflow for the new catalog bytes.
- `uifn init` presets pin `@uifn/react` 0.0.4, `@uifn/svelte` 0.0.4, `@uifn/solid` 0.0.2 and `@uifn/components-{react,svelte,solid}` 0.0.2, matching the catalog. Source installs reject a project whose adapter pin differs from the catalog. The Svelte preset still pinned `@uifn/svelte` 0.0.1 while the catalog recorded 0.0.3.

## 0.0.2

- Breaking: the bundled catalog is verified only with the schema-v2 signature envelope. The verifier recomputes the catalog SHA-256 and the signed input `UTF8("uifn-registry-v2\0") || SHA-256(catalog-bytes)` itself, and rejects schema v1, another domain, key id or algorithm, a digest mismatch and malformed envelopes with `UIFN_REGISTRY_SIGNATURE_INVALID` and a `reason`. A Proxy envelope (rejected before any trap runs), an accessor or extra field, and a non-canonical Base64 signature are malformed.
- The trust root is the AWS KMS release-signing key, key id `a72cc93c0e85e7af79cf582c`. The catalog signature is produced by the release-signing workflow; the local private-key signer is removed. Lock files written by 0.0.1 record the old key id, so `uifn diff` reports their entries as `catalog-mismatch`.

## 0.0.1

- Initial release, verified with the schema-v1 signature of the interim local key `af26384964522699ef39dd80`.
