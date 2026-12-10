import { parseArgs } from "node:util";
import { version } from "../package.json";
import { addIcons } from "./add.js";
import { listIcons, searchIcons } from "./catalog.js";
import { diffIcons } from "./diff.js";
import { generate } from "./generate/core.js";

const defaultConfig = "iconfn.config.json";
const usage = `Usage: iconfn generate [--config path] [--check | --update-lock]
       iconfn add <prefix:name>… [--name Component] [--generate] [--config path]
       iconfn search <query> [--set prefix] [--limit n] [--json] [--config path]
       iconfn list [--json] [--config path]
       iconfn diff [--json] [--config path]
       iconfn check [--json] [--unused-fail] [--config path]
       iconfn --version`;

const commandFlags = {
  add: ["config", "name", "generate"],
  search: ["config", "set", "limit", "json"],
  list: ["config", "json"],
  diff: ["config", "json"],
  check: ["config", "json", "unused-fail"],
} satisfies Record<string, readonly string[]>;

type CliIO = Pick<Console, "log" | "error">;

async function runSelectionCommand(command: keyof typeof commandFlags, args: string[], io: CliIO): Promise<number> {
  const { values, positionals, tokens } = parseArgs({
    args,
    options: {
      config: { type: "string" },
      name: { type: "string" },
      generate: { type: "boolean" },
      set: { type: "string" },
      limit: { type: "string" },
      json: { type: "boolean" },
      "unused-fail": { type: "boolean" },
    },
    allowPositionals: true,
    tokens: true,
  });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (!commandFlags[command].includes(token.name) || seen.has(token.name)) {
      throw new Error(`Invalid option "--${token.name}" for ${command}.\n${usage}`);
    }
    seen.add(token.name);
  }
  if (values.config === "") throw new Error("Provide a path for --config.");
  const report = (message: string) => io.error(message);
  switch (command) {
    case "check": {
      if (positionals.length) throw new Error("Check does not take positional arguments.");
      const { checkIcons } = await import("./check.js");
      const output = checkIcons(values.config ?? defaultConfig);
      if (values.json) {
        io.log(JSON.stringify(output));
      } else {
        for (const { file, line, kind, name } of output.missing) io.error(`${file}:${line}: missing ${kind} icon "${name}".`);
        for (const { file, line, kind } of output.unknown) io.error(`${file}:${line}: cannot resolve dynamic ${kind} icon.`);
        if (output.unused.length) io.error(`Unused icons: ${output.unused.join(", ")}.`);
        if (!output.missing.length && !output.unused.length && !output.unknown.length) io.log("No missing or unused icons.");
      }
      return output.missing.length || (values["unused-fail"] && output.unused.length) ? 1 : 0;
    }
    case "diff": {
      if (positionals.length) throw new Error("Diff does not take positional arguments.");
      const output = await diffIcons(values.config ?? defaultConfig, report);
      if (values.json) {
        io.log(JSON.stringify(output));
      } else if (!Object.values(output).some((refs) => refs.length)) {
        io.log("No icon changes.");
      } else {
        for (const [label, refs] of Object.entries(output)) {
          for (const ref of refs) io.log(`${label}\t${ref}`);
        }
      }
      break;
    }
    case "add": {
      if (!positionals.length) throw new Error("Provide at least one prefix:name to add.");
      if (values.name !== undefined && positionals.length !== 1) throw new Error("--name requires exactly one icon.");
      const path = values.config ?? defaultConfig;
      const added = await addIcons(path, positionals, { name: values.name, report });
      if (added.length) io.log(`Added: ${added.join(", ")}`);
      if (values.generate) await generate(path, { report });
      break;
    }
    case "search": {
      if (positionals.length !== 1) throw new Error("Provide one search query.");
      const rawLimit = values.limit ?? "20";
      const limit = Number(rawLimit);
      if (!/^\d+$/.test(rawLimit) || !Number.isSafeInteger(limit) || limit < 1) {
        throw new Error("--limit must be a positive integer.");
      }
      const results = searchIcons(positionals[0], { prefix: values.set, limit, config: values.config, report });
      if (values.json) io.log(JSON.stringify({ results }));
      else if (!results.length) io.log("No matching icons.");
      else for (const result of results) io.log(`${result.icon}\t${result.set}\t${result.licenseCategory}`);
      break;
    }
    case "list": {
      if (positionals.length) throw new Error("List does not take positional arguments.");
      const output = listIcons(values.config, report);
      if (values.json) {
        io.log(JSON.stringify(output));
      } else {
        io.log("Installed sets:");
        for (const set of output.sets) {
          io.log(`  ${set.prefix}\t${set.version}\t${set.iconCount} icons\t${set.license?.spdx ?? set.license?.title ?? "unknown license"}`);
        }
        io.log("Configured icons:");
        for (const icon of output.configuredIcons) io.log(`  ${icon.icon}\t${icon.componentName}`);
      }
      break;
    }
  }
  return 0;
}

export async function runCli(args: string[], io: CliIO = console, cliVersion = version): Promise<number> {
  if (args.length === 1 && args[0] === "--version") {
    io.log(cliVersion);
    return 0;
  }
  if (args.length === 0 || (args.length === 1 && args[0] === "--help")) {
    io.log(usage);
    return 0;
  }
  try {
    const command = args[0];
    if (command === "add" || command === "search" || command === "list" || command === "diff" || command === "check") {
      return await runSelectionCommand(command, args.slice(1), io);
    }
    if (command !== "generate") {
      io.error(usage);
      return 2;
    }
    let path: string | undefined;
    let check = false;
    let updateLock = false;
    for (let index = 1; index < args.length; index++) {
      const flag = args[index];
      if (flag === "--config" && path === undefined && args[index + 1] && !args[index + 1].startsWith("--")) {
        path = args[++index];
      } else if (flag === "--check" && !check) {
        check = true;
      } else if (flag === "--update-lock" && !updateLock) {
        updateLock = true;
      } else {
        throw new Error(`Invalid option "${flag}"\n${usage}`);
      }
    }
    const changed = await generate(path ?? defaultConfig, { check, updateLock, report: (message) => io.error(message) });
    if (check && changed.length) {
      io.error(`IconFn output is stale:\n${changed.join("\n")}`);
      return 1;
    }
    return 0;
  } catch (error) {
    io.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
}
