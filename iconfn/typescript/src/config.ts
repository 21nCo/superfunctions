import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import Ajv, { type ErrorObject } from "ajv";
import schema from "../schema/iconfn.config.schema.json";
import { isPortableOutputName, isWithinDirectory } from "./paths.js";

export interface IconStyleFamily {
  name: string;
  default: string;
  variants: Record<string, string>;
}

export type IconEntry = string | { icon: string; name: string } | IconStyleFamily;

export function isIconStyleFamily(item: IconEntry): item is IconStyleFamily {
  return typeof item === "object" && "variants" in item;
}

export interface IconFnConfig {
  $schema?: string;
  icons: IconEntry[];
  targets: Array<{ framework: "svg" | "react" | "svelte" | "sprite"; outDir: string; importPath?: string }>;
  allowLicenses?: string[];
  spriteUrl?: string;
  check?: { include?: string[]; stringProps?: string[] };
  custom?: Record<string, { dir: string; license: string; author: string; monochrome?: boolean }>;
}

export interface LoadedIconFnConfig {
  config: IconFnConfig;
  /** Canonical directory to use when resolving relative config paths. */
  readonly configDir: string;
}

const validate = new Ajv({ allErrors: true, ownProperties: true }).compile<IconFnConfig>(schema);

export function errorLocation(error: ErrorObject): string {
  const field = error.keyword === "required" ? error.params.missingProperty
    : error.keyword === "additionalProperties" ? error.params.additionalProperty : undefined;
  const suffix = typeof field === "string" ? `/${field.replaceAll("~", "~0").replaceAll("/", "~1")}` : "";
  return `$${error.instancePath}${suffix}`;
}

export function componentName(item: IconFnConfig["icons"][number]): string {
  return typeof item === "string"
    ? item.split(/[:-]/).map((part) => part[0].toUpperCase() + part.slice(1)).join("")
    : item.name;
}

function validateComponentNames(icons: IconFnConfig["icons"], path: string): void {
  const used = new Map<string, number>();
  icons.forEach((item, index) => {
    const name = componentName(item);
    const location = `${path} $/icons/${index}`;
    if (isIconStyleFamily(item) && !Object.hasOwn(item.variants, item.default)) {
      throw new Error(`${location}/default: "${item.default}" must be defined in variants`);
    }
    if (!/^[A-Z]/.test(name)) throw new Error(`${location}: use a PascalCase name override for "${name}"`);
    // Component files share a namespace on case-insensitive filesystems.
    const key = name.toLowerCase();
    const previous = used.get(key);
    if (previous !== undefined) throw new Error(`${location}: duplicate component name "${name}" conflicts with $/icons/${previous}`);
    used.set(key, index);
  });
}

function canonicalOutput(base: string, path: string, location: string, escape: string): string {
  const { root } = parse(path);
  const separators = sep === "\\" ? /[\\/]/ : "/";
  let current: string;
  try {
    current = realpathSync.native(root);
  } catch (error) {
    throw new Error(`${location}: cannot resolve output directory`, { cause: error });
  }
  for (const segment of path.slice(root.length).split(separators)) {
    if (!segment || segment === ".") continue;
    const candidate = join(current, segment);
    if (segment !== ".." && candidate !== base && isWithinDirectory(base, candidate) && !isPortableOutputName(segment)) {
      throw new Error(`${location}: output directory name ${JSON.stringify(segment)} is not portable across filesystems`);
    }
    try {
      lstatSync(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(`${location}: cannot inspect output directory`, { cause: error });
      }
      // Recursive creation must also keep every new parent inside the project.
      if (!isWithinDirectory(base, candidate)) throw new Error(escape);
      current = candidate;
      continue;
    }
    try {
      const real = realpathSync.native(candidate);
      if (!statSync(real).isDirectory()) throw new Error("Expected a directory");
      current = real;
    } catch (error) {
      throw new Error(`${location}: cannot resolve output directory`, { cause: error });
    }
  }
  return current;
}

export function resolveOutputDirectory(base: string, outDir: string, location: string): string {
  const absolute = isAbsolute(outDir);
  const { root } = parse(outDir);
  const driveLessRoot = sep === "\\" && (root === "\\" || root === "/");
  if (root && (!absolute || driveLessRoot)) {
    throw new Error(`${location}: use a project-relative or fully qualified output path`);
  }
  const rawPath = absolute ? outDir : `${base}${sep}${outDir}`;
  const normalizedPath = resolve(rawPath);
  const escape = `${location}: output directory must stay inside the config directory`;
  // Resolve components as the filesystem would if missing directories were
  // created. Check path.resolve semantics too, since callers may normalize.
  const directory = canonicalOutput(base, normalizedPath, location, escape);
  if (!isWithinDirectory(base, directory) ||
    (rawPath !== normalizedPath && !isWithinDirectory(base, canonicalOutput(base, rawPath, location, escape)))) {
    throw new Error(escape);
  }
  const invalid = directory.slice(base.length).split(sep).find((name) => name && !isPortableOutputName(name));
  if (invalid) {
    throw new Error(`${location}: output directory name ${JSON.stringify(invalid)} is not portable across filesystems`);
  }
  return directory;
}

export function validateConfig(config: unknown, path: string, configDir: string): asserts config is IconFnConfig {
  if (!validate(config)) {
    const details = validate.errors?.map((error) => `${errorLocation(error)}: ${error.message}`).join("\n") ?? "";
    throw new Error(`${path}: invalid IconFn config\n${details}`);
  }
  if (config.spriteUrl !== undefined) {
    const { spriteUrl } = config;
    try {
      const absolute = /^[a-z][a-z0-9+.-]*:/i.test(spriteUrl);
      if (spriteUrl.startsWith("//") || spriteUrl.startsWith("?") || /[\s\u0000-\u001f\u007f#\\]/u.test(spriteUrl) ||
        (absolute && !/^https?:\/\/[^/]/i.test(spriteUrl))) {
        throw new Error("Expected a relative path or explicit HTTP(S) URL");
      }
      const url = absolute ? new URL(spriteUrl) : new URL(spriteUrl, "https://iconfn.invalid/");
      if (url.username || url.password) throw new Error("Unexpected credentials");
    } catch {
      throw new Error(`${path} $/spriteUrl: use a relative path or an explicit HTTP(S) sprite URL without credentials, whitespace, or a fragment`);
    }
  }
  validateComponentNames(config.icons, path);
  config.targets.forEach(({ outDir }, index) => resolveOutputDirectory(configDir, outDir, `${path} $/targets/${index}/outDir`));
}

export function readConfigSnapshot(path: string): LoadedIconFnConfig & { file: string; contents: Buffer } {
  let file: string;
  let contents: Buffer;
  let config: unknown;
  try {
    file = realpathSync.native(path);
    contents = readFileSync(file);
    config = JSON.parse(contents.toString("utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${path} $: ${message}`, { cause: error });
  }
  const configDir = dirname(file);
  validateConfig(config, path, configDir);
  return { config, configDir, file, contents };
}

/** Read and validate the JSON configuration without executing project code. */
export function loadConfig(path: string): LoadedIconFnConfig {
  const { config, configDir } = readConfigSnapshot(path);
  return { config, configDir };
}

export function iconReference(item: IconFnConfig["icons"][number]): string {
  return typeof item === "string" ? item : isIconStyleFamily(item) ? item.variants[item.default] : item.icon;
}

export function iconReferences(item: IconEntry): string[] {
  return isIconStyleFamily(item) ? Object.values(item.variants) : [iconReference(item)];
}
