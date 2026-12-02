# Changelog

## 0.1.1

- Release through trusted publishing (provenance); no functional change.

## 0.1.0

- First release (CLI-16): `npm create @clifn@latest my-cli` writes a TypeScript CLI on `@clifn/core` 0.11.0 and commander 12 with `--json` result documents, an update notice, `config get|set`, bash, zsh and fish completion, a Vitest suite that runs the built CLI, and a GitHub Actions workflow. It prompts for the name and description only in an interactive terminal, takes `--name`, `--description`, `--yes`, `--force` and `--json`, rejects names outside npm's rules with `CLIFN_CREATE_INVALID_NAME`, and refuses a non-empty directory unless `--force`, which never deletes a file.
