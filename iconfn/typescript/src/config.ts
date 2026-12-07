import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import Ajv, { type ErrorObject } from "ajv";
import schema from "../schema/iconfn.config.schema.json";

export interface IconFnConfig {
  $schema?: string;
  icons: Array<string | { icon: string; name: string }>;
  targets: Array<{ framework: "svg" | "react" | "svelte" | "sprite"; outDir: string }>;
  allowLicenses?: string[];
  custom?: Record<string, { dir: string; license: string; author: string; monochrome?: boolean }>;
}

const validate = new Ajv({ allErrors: true, ownProperties: true }).compile<IconFnConfig>(schema);

function errorLocation(error: ErrorObject): string {
  const field = error.keyword === "required" ? error.params.missingProperty
    : error.keyword === "additionalProperties" ? error.params.additionalProperty : undefined;
  const suffix = typeof field === "string" ? `/${field.replaceAll("~", "~0").replaceAll("/", "~1")}` : "";
  return `$${error.instancePath}${suffix}`;
}

function inside(base: string, path: string): boolean {
  const difference = relative(base, path);
  return !isAbsolute(difference) && difference !== ".." && !difference.startsWith(`..${sep}`);
}

function validateComponentNames(icons: IconFnConfig["icons"], path: string): void {
  const used = new Set<string>();
  icons.forEach((item, index) => {
    const name = typeof item === "string"
      ? item.split(/[:-]/).map((part) => part[0].toUpperCase() + part.slice(1)).join("")
      : item.name;
    const location = `${path} $/icons/${index}`;
    if (!/^[A-Z]/.test(name)) throw new Error(`${location}: use a PascalCase name override for "${name}"`);
    if (used.has(name)) throw new Error(`${location}: duplicate component name "${name}"`);
    used.add(name);
  });
}

function validateOutDir(directory: string, base: string, outDir: string, location: string): void {
  const outputPath = resolve(directory, outDir);
  const escape = `${location}: output directory must stay inside the config directory`;
  if (!inside(directory, outputPath) && !inside(base, outputPath)) throw new Error(escape);

  // The output can be absent. Every existing prefix must still resolve inside
  // the config directory, including prefixes reached through a symlink.
  let candidate = isAbsolute(outDir) ? outDir : `${base}${sep}${outDir}`;
  for (;;) {
    try {
      lstatSync(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(`${location}: cannot inspect output directory`, { cause: error });
      }
      candidate = dirname(candidate);
      continue;
    }
    let real: string;
    try {
      real = realpathSync.native(candidate);
      if (!statSync(real).isDirectory()) throw new Error("Expected a directory");
    } catch (error) {
      throw new Error(`${location}: cannot resolve output directory`, { cause: error });
    }
    if (!inside(base, real)) throw new Error(escape);
    return;
  }
}

/** Read and validate the JSON configuration without executing project code. */
export function loadConfig(path: string): IconFnConfig {
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${path} $: ${message}`, { cause: error });
  }
  if (!validate(config)) {
    const details = validate.errors?.map((error) => `${errorLocation(error)}: ${error.message}`).join("\n");
    throw new Error(`${path}: invalid IconFn config\n${details}`);
  }

  const directory = dirname(resolve(path));
  const base = realpathSync.native(directory);
  validateComponentNames(config.icons, path);
  config.targets.forEach(({ outDir }, index) => validateOutDir(directory, base, outDir, `${path} $/targets/${index}/outDir`));
  return config;
}
