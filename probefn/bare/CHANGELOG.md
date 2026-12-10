# Changelog

## 0.1.0

- First public release: the `probefn` command and its MCP server (`probefn mcp serve --stdio`), with the ProbeFn
  runtime bundled into the one package.
- Playwright is a dependency, but browsers are not downloaded on install: run `npx playwright install chromium`.
