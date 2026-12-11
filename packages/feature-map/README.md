# Feature maps

A feature map declares which repository paths belong to a feature, how users reach it, and how to verify each of its run paths. Place one Markdown file per feature in `docs/features/`. The file name must match the feature ID. Files beginning with an underscore are ignored. The Markdown body can contain notes for readers.

```yaml
---
schemaVersion: 1
id: files
title: Files
ownedPaths: ["src/files/**"]
entryPoints: ["Open Files in the sidebar"]
subFeatures:
  - id: upload
    title: Upload a file
    reach: "Select Upload in Files"
    paths:
      success: { flow: "flows/files/upload.yaml" }
      cancel: { manual: "Dismiss the native file picker" }
      error: { flow: "flows/files/upload-error.yaml" }
      empty: { notApplicable: "The upload action requires a file" }
      persistence: { flow: "flows/files/upload-persists.yaml" }
---
```

Every sub-feature declares the five base run paths. Additional names begin with `custom:`, followed by a lowercase slug. Slugs contain up to 63 lowercase ASCII letters, digits, or hyphens and begin with a letter or digit. Each proof is a repository-relative flow file, a manual check with a reason, or an inapplicability reason.

Ownership uses repository-relative POSIX globs. A whole `**` segment matches zero or more segments. Within a segment, `*` matches zero or more characters and `?` matches one. A narrower sub-feature match takes precedence for that feature. When only a feature glob matches, the path touches its sub-features that inherit ownership.

```js
import { featuresForPaths, subjectId } from "@superfunctions/feature-map";
import { loadFeatureMaps } from "@superfunctions/feature-map/node";

const loaded = await loadFeatureMaps(repositoryRoot);
if (!loaded.ok) throw new Error(JSON.stringify(loaded.failures));
const impact = featuresForPaths(loaded.maps, ["src/files/upload.ts"]);
const proofSubject = subjectId("files", "upload", "success");
```

On Node.js, use Node 22 or newer. The package root exports the browser-compatible parser, validators, path mapping and subject ID helpers. The structural schema is available as `featureMapSchemaV1` or `@superfunctions/feature-map/schema/feature-map.v1.json`. File-name agreement, duplicate IDs and flow file existence are checked separately.

The Node loader accepts a repository-relative `root` override and checks that referenced flow files exist within the checkout. For `mapsDigest`, sort files by repository-relative POSIX path in code unit order. For each file, concatenate its path, a NUL byte, the lowercase hexadecimal SHA-256 of its raw bytes, and an LF byte. The digest is the hexadecimal SHA-256 of those concatenated UTF-8 records. A missing map directory returns an empty collection and the SHA-256 of zero bytes. Check `ok` before using the returned maps or digest.
