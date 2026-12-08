---
title: OpenAPI commands
description: Generate Commander commands from an OpenAPI 3.1 contract with your own API client.
---

Pass an OpenAPI 3.1 document and an existing Commander program to `commandsFromOpenApi` from `@clifn/core/openapi`. Declare the program's global flags before adding generated commands. List the operation IDs or tags you want to expose in `include`. An empty list exposes no operations.

This example runs `demo items list --limit 1 --all --json` with an in-memory client. In your CLI, load your OpenAPI JSON document, implement `call` using your API client and call `await program.parseAsync()` to use the command line. Your client owns the base URL, authentication and retries. It receives the operation ID and its parsed `{ params, query, body }`, then returns the HTTP status and parsed response data.

<!-- example -->
```ts
import assert from "node:assert/strict";
import { Command } from "commander";
import { commandsFromOpenApi } from "@clifn/core/openapi";

const spec = {
  openapi: "3.1.0",
  info: { title: "Items", version: "1.0.0" },
  paths: {
    "/items": {
      get: {
        operationId: "listItems",
        tags: ["Items"],
        parameters: [{ in: "query", name: "limit", schema: { type: "integer" } }],
        responses: {
          200: { description: "A page of items", content: { "application/json": {} } },
        },
      },
    },
  },
};

const program = new Command("demo").option("--json", "print one result document");
let stdout = "";
commandsFromOpenApi(spec, {
  program,
  include: ["listItems"],
  paging: { listItems: { cursorParam: "pageToken", nextField: "nextCursor" } },
  call: (operationId, { query }) => {
    assert.equal(operationId, "listItems");
    assert.equal(query.limit, 1);
    const data = query.pageToken === "next"
      ? { items: [{ id: 2 }] }
      : { items: [{ id: 1 }], nextCursor: "next" };
    return { status: 200, data };
  },
  runnerOptions: { stdout: (text) => { stdout += text; } },
});

await program.parseAsync(["items", "list", "--limit", "1", "--all", "--json"], { from: "user" });
assert.equal(process.exitCode, 0);
assert.equal(stdout, '{"ok":true,"data":[{"id":1},{"id":2}]}\n');
```

## Command names and input

Each operation becomes `<tag> <verb>`, with its first tag converted to a lowercase, hyphenated group name. A collection GET becomes `list` and a GET whose last segment ends with a path parameter becomes `get`. POST becomes `create`, PUT and PATCH become `update`, and DELETE becomes `delete`. A GET or POST on a path ending in `/search` becomes `search`. Override a verb with `naming: { operationId: "verb" }`.

Path parameters are positional arguments. Scalar query parameters become kebab-case flags, so `pageSize` becomes `--page-size`. The generated command uses the schema's type, enum and default. Pass booleans as `true` or `false`. The callback receives parameter keys under their OpenAPI names.

Pass JSON request bodies as `--data '<json>'`, `--data @file` or `--data -` for stdin. A required body can also come from piped stdin when you omit `--data`. Use `--data=<value>` for a value that starts with a dash other than `-` itself.

Generation validates all selected operations before adding any commands. It throws `OpenApiGenerationError` for invalid specs or selections, collisions and unsupported forms such as header or cookie parameters, non-scalar query parameters and non-JSON bodies. Declare host options first so the generator can detect conflicts.

Generate commands at setup and run one parse at a time per program tree. An overlapping parse throws or rejects with `CLIFN_OPENAPI_BUSY`. The caller handles exit code 2 on that error. The generator resets query flags and `--data` between parses. If you reuse a program, Commander 12 can retain program-level options from earlier parses. Commander 13 and later reset them.

## Results and failures

Generated commands use the program's declared global `--json`, `--quiet`, `--verbose`, `--no-color` and `--yes` flags. A flag given on the command line takes precedence over `runnerOptions`. The action sets `process.exitCode`. In text mode it prints object lists as tables, nonempty records as one line per field and other values on a single `value:` line. A response with no body produces no text. In JSON mode the action writes one [result document](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/json-output.md).

HTTP responses with status 400 or higher use the codes below. In JSON mode the error includes `code`, `message`, `status` and `detail`. The detail comes from the problem body's `detail` or `title`, with a default for the status. Text mode writes one error line to stderr with the same code and status and escapes control characters in the detail.

| HTTP status | Code | Exit code |
| --- | --- | --- |
| 400 | `CLIFN_HTTP_BAD_REQUEST` | 3 |
| 422 | `CLIFN_HTTP_UNPROCESSABLE` | 3 |
| 401 | `CLIFN_HTTP_UNAUTHORIZED` | 4 |
| 403 | `CLIFN_HTTP_FORBIDDEN` | 4 |
| 404 | `CLIFN_HTTP_NOT_FOUND` | 5 |
| 409 | `CLIFN_HTTP_CONFLICT` | 6 |
| 429 | `CLIFN_HTTP_RATE_LIMITED` | 7 |
| 5xx | `CLIFN_HTTP_SERVER_ERROR` | 8 |
| Other failure status | `CLIFN_HTTP_FAILURE` | 1 |

Usage failures handled by the generated action exit 2 before the API call. Extra operands use `CLIFN_OPENAPI_UNEXPECTED_ARGUMENT`, missing required query flags use `CLIFN_OPENAPI_MISSING_QUERY`, and missing or malformed bodies use `CLIFN_OPENAPI_MISSING_DATA` or `CLIFN_OPENAPI_INVALID_DATA`.

Commander handles unknown options, missing positional arguments and invalid typed flag values such as `--limit nope` before the action runs. With default parser settings these errors exit 1 and write text to stderr, even with `--json`. If your CLI promises one document on stdout for every JSON invocation, configure `exitOverride()` and `configureOutput()` before registering commands. Catch Commander's error and emit a JSON failure as the [starter](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/getting-started.md) does with `USAGE_ERROR`.

## Cursor paging

Set `paging` by operation ID as in the example. `--cursor <value>` sets the named query parameter for the first request. If the spec declares that parameter with a type other than string, generation fails with `CLIFN_OPENAPI_UNSUPPORTED_PARAMETER`. Paging flag collisions fail during generation with `CLIFN_OPENAPI_NAME_CONFLICT`.

By default the command makes one request and returns the original body. With `--all`, the command collects each response's `items` array in server order and follows the field named by `nextField`. An absent, null or empty cursor ends paging. A malformed page fails with `CLIFN_OPENAPI_INVALID_RESPONSE` and exit code 1. An HTTP failure on any page returns the error in place of the collected items.

`--max-pages [count]` caps the requests made by `--all` and defaults to 10. Supply a positive safe integer. An invalid limit fails with `CLIFN_OPENAPI_INVALID_PAGE_LIMIT` and exit code 2 before the first request. If the last allowed page still has a cursor, the command succeeds with the items collected so far and warns on stderr unless `--quiet` is set. In JSON mode the warning has `level: "warn"` and `details.maxPages`, while stdout holds one result document with the items in `data`. If your CLI manages stderr itself, provide a shared `runnerOptions.stderr` writer to preserve ordering between its diagnostics and the paging warning.
