# Superfunctions CI runner providers

`CI_PROVIDER` selects runners for the main Linux CI jobs and the integration workflows that use the shared resolver. It applies to pull requests and pushes to `dev`. When it is unset, `CI_USE_GITHUB_HOSTED_RUNNERS=true` selects GitHub and otherwise the resolver selects Depot runners for those events. Other pushes, scheduled jobs, and manual runs without an override use GitHub-hosted runners, with the existing Latchkey exception for nightly JavaScript.

**GitHub (`github`).** GitHub Actions schedules jobs on `ubuntu-24.04`. Actions must be enabled and hosted runner capacity must be available.

**Blacksmith (`blacksmith`).** GitHub Actions schedules jobs through the Blacksmith app. The app must have repository access and available Linux capacity. Jobs request 2, 4, or 8 vCPU Ubuntu 24.04 runners. JavaScript and DevFn use npm caching and separate Turbo cache keys for Blacksmith.

**Depot runners (`depot-runners`).** GitHub Actions schedules jobs through Depot Managed Runners. The app must have repository access and available GitHub Actions runner allowance. Jobs request 2, 4, or 8 vCPU Ubuntu 24.04 runners.

All three providers report `Plan`, `JavaScript`, and `Python` through GitHub Actions. Fork pull requests use GitHub-hosted runners with GitHub's external contributor approval policy, read-only tokens, and no repository secrets. The JavaScript and DevFn shared caches are disabled for those PRs.

## Switch and verify

Use `gh` with permission to manage Actions variables in `21nCo/superfunctions`. Preview the current settings and the proposed `CI_PROVIDER` write, then run the command without `--dry-run`.

```sh
node scripts/ci-provider.mjs github --dry-run
node scripts/ci-provider.mjs github
```

The command sets and verifies `CI_PROVIDER`. Use it again with the previous provider to roll back. The legacy `CI_USE_GITHUB_HOSTED_RUNNERS` variable continues to control workflows outside the resolver that read it. To test a provider on a particular branch, dispatch `ci.yml` with `-f ci_provider=github`, `blacksmith`, or `depot-runners`. A manual dispatch runs the full plan, and an automatic pull-request run selects affected packages.

Publishing and deployment workflows keep their established runner settings, as do ApiFn reporting, FileFn container processing, CodeQL, and the mixed-OS CliFn and Swift workflows. The existing Depot CI release-tag workflow remains separate from pull-request CI.
