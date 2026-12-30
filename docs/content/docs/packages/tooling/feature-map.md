---
package: "@superfunctions/feature-map"
description: Declare feature ownership and find checks affected by changed repository paths.
---

Use Feature Map to describe how someone reaches a feature, which repository paths it owns, and which checks cover its success, cancel, error, empty, and persistence paths. A verification tool can use those declarations to select what to check after a change.

<!-- package-facts -->

## Install

Build the package from the [public source](https://github.com/21nCo/superfunctions/tree/dev/packages/feature-map). In a checkout with dependencies installed, run `npm run build` from `packages/feature-map`. The example imports it from the workspace. Use Node.js 22 or later.

## Find the features touched by a change

Create `docs/features/files.md` in the repository you want to inspect. Each sub-feature gives one proof or reason for each of the five required paths.

```yaml
---
schemaVersion: 1
id: files
title: Files
ownedPaths: ["src/files/**"]
entryPoints: ["Open Files"]
subFeatures:
  - id: upload
    title: Upload a file
    reach: "Select Upload in Files"
    paths:
      success: { manual: "Select a file and confirm it appears in Files" }
      cancel: { manual: "Dismiss the file picker" }
      error: { manual: "Select an unsupported file" }
      empty: { notApplicable: "Upload requires a selected file" }
      persistence: { manual: "Reload and check that the uploaded file remains" }
---
```

Run this from the root of that repository, with the built package available to the script:

```js
import { featuresForPaths } from "@superfunctions/feature-map";
import { loadFeatureMaps } from "@superfunctions/feature-map/node";

const loaded = await loadFeatureMaps(process.cwd());
if (!loaded.ok) throw new Error(JSON.stringify(loaded.failures));

const impact = featuresForPaths(loaded.maps, ["src/files/upload.ts"]);
console.log(impact.features[0]?.subFeatures); // ["upload"]
```

## Main exports

- `parseFeatureMap` reads a Markdown file's YAML front matter. `validateFeatureMap` checks structured input.
- `featuresForPaths` maps repository-relative paths to matching features and sub-features and returns unmapped paths.
- `subjectId` derives an identifier for one feature, sub-feature, and run path.
- `loadFeatureMaps` reads the map directory in Node.js and checks that referenced flow files exist within the checkout.

See the [Feature Map README](https://github.com/21nCo/superfunctions/tree/dev/packages/feature-map#readme) for glob and proof rules. Use [Evidence](/docs/packages/tooling/evidence) to validate a saved result.
