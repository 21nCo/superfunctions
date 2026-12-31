---
package: "@superfunctions/evidence"
description: Validate verification records against an expected commit and expiry policy.
---

Use Evidence when a tool needs to decide whether a recorded check applies to the commit being evaluated. A record names the subject, artifacts, environment, outcome, and expiry. The root validator works in browsers, workers, and Node.js.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/evidence
```

## Validate a saved record

Save this as `check-evidence.mjs`. Run it with the path to a record and the full commit ID that the check is supposed to cover, in that order.

```js
import { readFile } from "node:fs/promises";
import { validateEvidenceRecord } from "@superfunctions/evidence";

async function main() {
  const [file, expectedCommit] = process.argv.slice(2);
  const contents = await readFile(file, "utf8");
  let record;
  try {
    record = JSON.parse(contents);
  } catch {
    console.error("Evidence record contains invalid JSON.");
    process.exitCode = 1;
    return;
  }
  const result = validateEvidenceRecord(record, {
    expectedCommit,
    now: new Date(),
    expiryPolicy: { "unit-test": 24 },
  });

  if (!result.ok) {
    console.error(result.failures);
    process.exitCode = 1;
  }
}

await main();
```

This example accepts only the `unit-test` evidence class and allows at most 24 hours between completion and expiry. The validator returns structured failures for an expired record or a different commit, among other checks.

## Main exports

- `validateEvidenceRecord` checks record structure, cross-field rules, and the caller's commit and expiry requirements.
- `checkEvidenceCrossValues` checks relationships the JSON Schema cannot express. `evidenceRecordSchemaV1` exposes the structural schema.
- `verifyEvidence` from `@superfunctions/evidence/node` also re-hashes the listed artifacts under a checkout root. Use Node.js 22 or later for this entry.

The [Evidence README](https://github.com/21nCo/superfunctions/tree/dev/packages/evidence#readme) lists the record fields and failure codes. See [Feature Map](/docs/packages/tooling/feature-map) for naming what a check covers.
