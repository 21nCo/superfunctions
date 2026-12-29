---
title: MCP tool commands
description: Generate Commander commands from an MCP tool registry, so one set of tool definitions serves agents and the command line.
---

Pass a registry of MCP tools and an existing Commander program to `commandsFromMcpRegistry` from `@clifn/core/mcp`. Each tool becomes a command and each top-level property of its input schema becomes an option. Declare the program's global flags before adding the generated commands.

The generator accepts any object whose `listTools()` returns the tool array synchronously, and cliFn depends on no MCP library. You supply `call`, which runs one tool with its arguments and returns the MCP result. Context and transport stay in your code.

This example runs `demo list-items --collection books --limit 1 --json` against an in-memory registry.

<!-- example -->
```ts
import assert from "node:assert/strict";
import { Command } from "commander";
import { commandsFromMcpRegistry, type McpToolLike } from "@clifn/core/mcp";

const tools: McpToolLike[] = [
  {
    name: "list_items",
    description: "List the items in a collection.",
    inputSchema: {
      type: "object",
      properties: {
        collection: { type: "string", description: "The collection to read." },
        limit: { type: "integer", description: "The most items to return." },
      },
      required: ["collection"],
    },
  },
];

const program = new Command("demo").option("--json", "print one result document");
let stdout = "";
commandsFromMcpRegistry(
  { listTools: () => tools },
  {
    program,
    call: async (name, args) => {
      assert.equal(name, "list_items");
      assert.equal(args.limit, 1);
      return { structuredContent: { collection: args.collection, items: [{ id: 1 }] } };
    },
    runnerOptions: { stdout: (text) => { stdout += text; } },
  },
);

await program.parseAsync(["list-items", "--collection", "books", "--limit", "1", "--json"], { from: "user" });
assert.equal(process.exitCode, 0);
assert.equal(stdout, '{"ok":true,"data":{"collection":"books","items":[{"id":1}]}}\n');
```

With an `@mcpfn/core` registry, call the tool in process:

```ts
import { createLocalRequestExtra } from "@mcpfn/core";

commandsFromMcpRegistry(registry, {
  program,
  call: (name, args) => registry.callTool(name, args, context, createLocalRequestExtra()),
});
```

## Command names

A tool's command is its name in kebab-case, so `list_items` and `listItems` both become `list-items`. Set `naming` to choose another name. Words separated by spaces nest the command under groups: returning `"items list"` adds `list` under an `items` group, and tools that return the same first word share the group.

```ts
commandsFromMcpRegistry(registry, {
  program,
  call,
  include: (tool) => tool.annotations?.destructiveHint !== true,
  naming: (tool) => tool.name.replace("_", " ").replaceAll("_", "-"),
});
```

`include` chooses which tools become commands; by default all of them do. The command uses the tool's `description` as its help text and falls back to `title` when `description` is absent.

Every tool is checked before any command is added. Generation throws `McpGenerationError` with `CLIFN_MCP_INVALID_TOOL` for a tool without a name or input schema or a command name that is not lowercase words of letters, digits and dashes, and with `CLIFN_MCP_NAME_CONFLICT` when two tools get one name, a name is both a command and a group, or the program already has a command or alias with that name.

## Options

| Property schema | Option | Value |
| --- | --- | --- |
| `string` | `--name <string>` | The text as given |
| `integer`, `number` | `--count <integer>`, `--ratio <number>` | Parsed and checked |
| `boolean` | `--force [boolean]` | `--force` means true; `--force false` turns it off |
| `enum` of strings or numbers | As its type | One of the listed choices, shown in the help text |
| `array` of strings or numbers | `--tag <string>` | Give the option once per item |
| `object`, other arrays, no single type | `--filter <json>` | One JSON value |

Property names become kebab-case flags, so `pageSize` and `page_size` both become `--page-size`. `call` receives the arguments under the tool's own property names. A type list such as `["string", "null"]` counts as its one named type. The help text marks required and repeatable options and shows a scalar default; the default itself is left for the tool to apply.

Commander refuses a typed option value of the wrong type or outside the choices while parsing. The action refuses malformed JSON for a JSON-valued option before calling the tool, after the program's `preAction` hooks have run. With default parser settings these errors exit 1 and write text to stderr, even with `--json`. See the [OpenAPI guide](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/openapi.md) for how to turn those errors into a JSON failure.

The generated command checks only the constraints it reads from the schema, skipping enums without a `type` and required names missing from `properties`, so the function that runs the tool must validate its own input.

A property gets no option when its flag is already taken: `--input`, `--help`, `--version`, `--json`, `--quiet`, `--verbose`, `--color`, `--yes`, an option of the program or a command above it, a flag that would start with `--no-`, or a second property with the same flag. The help text of `--input` lists those properties.

## The whole argument object

`--input` supplies every argument as one JSON object, instead of the other options:

```sh
demo list-items --input '{"collection":"books","limit":1}'
demo list-items --input @args.json
echo '{"collection":"books"}' | demo list-items --input -
```

`@file` is read relative to the working directory, and `-` reads stdin (1 MiB at most). Set `stdin` to read from another stream. When `--input` is given, `call` must validate any required arguments in the object.

These usage failures exit 2 before the tool is called:

| Failure | Code |
| --- | --- |
| A required option is missing | `CLIFN_MCP_MISSING_OPTION` |
| `--input` is not valid JSON, is not an object or cannot be read | `CLIFN_MCP_INVALID_INPUT` |
| `--input` is combined with another generated option | `CLIFN_MCP_INPUT_CONFLICT` |
| The command line has an operand | `CLIFN_MCP_UNEXPECTED_ARGUMENT` |

Errors about `--input` omit inline JSON, file contents and stdin contents. Errors from reading an `@file` or parsing its JSON include the file path.

## Results and failures

Generated commands use the program's declared global `--json`, `--quiet`, `--verbose`, `--no-color` and `--yes` flags. A flag given on the command line takes precedence over `runnerOptions`. The action runs through `runAction` and sets `process.exitCode`.

In JSON mode the action writes one [result document](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/json-output.md). Its `data` is the result's `structuredContent` when there is one, and otherwise the text blocks joined with line breaks.

In text mode, `structuredContent` prints one line per field, with arrays printed as JSON. Text prints as given with control characters made visible, also in the errors of a run and in the registry's text in the help.

A result with `isError: true` fails the run with exit code 1. Its text is the message of the `{"ok":false,"error":...}` document, with code `CLIFN_MCP_TOOL_ERROR`, or of the error line on stderr in text mode. A `call` that throws is reported the same way with the thrown error's own code and exit code, or `CLIFN_RUNNER_FAILED` and 1. A `call` that returns no result object fails with `CLIFN_MCP_INVALID_RESULT`.

## Images

By default image blocks are skipped. The run still succeeds and reports how many were skipped in a `CLIFN_MCP_IMAGES_SKIPPED` warning. JSON mode includes the warning in the document's `diagnostics`. Text mode prints it to stderr unless `--quiet` is set.

Set `writeImage` to save them. It receives each image's base64 `data`, its `mimeType` and its `index` among the result's images, with the tool, and returns the path it wrote. Each path is reported as a `CLIFN_MCP_IMAGE_WRITTEN` diagnostic with `path`.

```ts
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";

const extensions = new Map([["image/png", "png"], ["image/jpeg", "jpg"], ["image/gif", "gif"], ["image/webp", "webp"]]);
commandsFromMcpRegistry(registry, {
  program,
  call,
  writeImage: async ({ data, mimeType, index }, tool) => {
    const extension = extensions.get(mimeType) ?? "bin";
    const name = tool.name.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 64);
    const path = `image-${name}-${index}-${randomUUID()}.${extension}`;
    await writeFile(path, Buffer.from(data, "base64"));
    return path;
  },
});
```

Blocks other than text and images are not printed.

## Repeated parses

Generate commands at setup and run one parse at a time per program. Values added to a generated command with `setOptionValue` before its first parse become defaults for its tool arguments. A flag replaces its default for that run, including a repeatable flag. An explicit `--input` replaces the entire argument object. A default for `input` applies to runs with no generated options supplied.

A value that a `preSubcommand` hook sets on the command in its first run is kept as a default too. A value that such a hook sets in a later run is ignored.

Commander 12 can retain program-level options from earlier parses. Commander 13 and later reset them and require a fresh program for each parse when `storeOptionsAsProperties(true)` is enabled.
