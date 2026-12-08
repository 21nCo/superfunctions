---
title: "Development"
description: "npm test runs the unit and conformance tests and then scripts/verify-packed.mjs, which packs the package, installs the tarball offline into a clean project outside the repository and runs ESM, CommonJ"
---

```bash
npx turbo run build typecheck test lint --filter=@logfn/core...
```

`npm test` runs the unit and conformance tests and then
`scripts/verify-packed.mjs`, which packs the package, installs the tarball
offline into a clean project outside the repository and runs ESM, CommonJS and
type-checked consumers against it.
