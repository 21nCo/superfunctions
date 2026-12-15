---
title: Diff and CI
description: Gate spec drift, breaking contract changes and collection failures.
---

`apifn check` is the one-command gate. It regenerates the spec from your router, fails when the committed spec has drifted, validates it, and blocks breaking changes that the contract version does not cover:

```sh
npx @apifn/cli check --base origin/main --format markdown --report apifn-check.md
npx @apifn/cli check --write   # rewrite a stale spec instead of failing
```

The breaking-change gate needs a baseline: pass `--base <git-ref>` (the spec committed at that ref) or `--base-spec <path|url>`. Without one, `check` still fails on drift and an invalid spec, but skips the comparison, so a breaking change passes.

`--allow-breaking` (or `diff.failOnBreaking: false` in `apifn.config.ts`) reports breaking changes without failing. Without a router, compare a committed spec with an approved baseline and run the collections yourself:

```sh
npx @apifn/cli validate .apifn/openapi.yml --format json
npx @apifn/cli diff .apifn/base-openapi.yml .apifn/openapi.yml --format json
npx @apifn/cli test .apifn/imported --env development --reporter json
```

Standalone `diff` compares the two specs as written and doesn't resolve `$ref`, so a change inside a referenced component (such as a new required property) behind an unchanged `$ref` isn't reported. Dereference both specs before diffing them. The reusable workflow without `router_path` runs the same `diff`, so the same applies there; `apifn check` dereferences both sides.

The reusable GitHub Actions workflow `21nCo/superfunctions/.github/workflows/apifn-api-check.yml` installs the pinned published CLI and checks the caller repository. With `router_path` it runs `apifn check`; without it, it validates a committed spec and diffs it against the base branch. It can also run collections and post a PR summary. With `router_path`, the verdict fails on a breaking change the contract version does not cover unless the `allow_breaking: true` input is set; `diff.failOnBreaking: false` in the caller's config does not change that. Without it, the `fail_on_breaking` input decides. `enforce_gates: false` reports a failed verdict without failing the job. The calling job needs `contents: read` and `pull-requests: write`. Pin a full-length commit SHA for an immutable workflow revision:

```yaml
jobs:
  api-check:
    permissions:
      contents: read
      pull-requests: write
    uses: 21nCo/superfunctions/.github/workflows/apifn-api-check.yml@<full commit sha>
    with:
      router_path: src/router.ts
```
 The workflow's `cli_version` input asserts its lockfile pin; it does not select an arbitrary package version. See the [overview's CI/CD section](/docs/reference/overview) for complete caller examples and non-GitHub CI, and the [CLI reference](/docs/reference/cli#check) for every `check` option and exit code.
