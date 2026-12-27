import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import Ajv, { type ErrorObject } from "ajv";
import schema from "../schema/iconfn.config.schema.json";
import { isPortableOutputName, isWithinDirectory } from "./paths.js";

export interface IconStyleVariants {
  default: string;
  variants: Record<string, string>;
}

export interface IconStyleFamily extends IconStyleVariants {
  name: string;
}

export type IconEntry = string | { icon: string; name: string } | IconStyleFamily;
type DeclaredIconEntry = IconEntry | { name: string };
export type IconMappings = Record<string, string | IconStyleVariants>;

type IconTarget = {
  framework: "svg" | "react" | "svelte" | "sprite";
  outDir: string;
  importPath?: string;
  /** Supported on React targets. Omit to emit .js module specifiers. */
  extensionlessImports?: boolean;
};

export type ReactIconTarget = {
  framework: "react";
  outDir: string;
  importPath?: string;
  /** Supported on React targets. Omit to emit .js module specifiers. */
  extensionlessImports?: boolean;
};

export type NonReactIconTarget = {
  framework: "svg" | "svelte" | "sprite";
  outDir: string;
  importPath?: string;
  extensionlessImports?: never;
};

export type StrictIconTarget = ReactIconTarget | NonReactIconTarget;

/** Return a target configuration typed against framework-specific options. */
export function defineIconTarget(target: ReactIconTarget): ReactIconTarget;
export function defineIconTarget(target: NonReactIconTarget): NonReactIconTarget;
export function defineIconTarget(target: StrictIconTarget): StrictIconTarget;
export function defineIconTarget(target: StrictIconTarget): StrictIconTarget {
  return target;
}

export function isIconStyleFamily(item: DeclaredIconEntry): item is IconStyleFamily {
  return typeof item === "object" && "variants" in item;
}

export interface IconFnConfig {
  $schema?: string;
  icons: IconEntry[];
  targets: IconTarget[];
  allowLicenses?: string[];
  spriteUrl?: string;
  check?: { include?: string[]; stringProps?: string[] };
  custom?: Record<string, { dir: string; license: string; author: string; monochrome?: boolean }>;
}

export interface DeclaredIconFnConfig extends Omit<IconFnConfig, "icons"> {
  icons: DeclaredIconEntry[];
  iconSets?: {
    selected: string;
    default: string;
    mappings: Record<string, IconMappings>;
    overrides?: IconMappings;
  };
}

interface ConfiguredIcon {
  entry: IconEntry;
  location: string;
  logical: boolean;
}

export interface LoadedIconFnConfig {
  config: IconFnConfig;
  /** Canonical directory to use when resolving relative config paths. */
  readonly configDir: string;
}

const validate = new Ajv({ allErrors: true, ownProperties: true }).compile<DeclaredIconFnConfig>(schema);

export function errorLocation(error: ErrorObject): string {
  const field = error.keyword === "required" ? error.params.missingProperty
    : error.keyword === "additionalProperties" ? error.params.additionalProperty : undefined;
  const suffix = typeof field === "string" ? `/${field.replaceAll("~", "~0").replaceAll("/", "~1")}` : "";
  return `$${error.instancePath}${suffix}`;
}

export function componentName(item: DeclaredIconEntry): string {
  return typeof item === "string"
    ? item.split(/[:-]/).map((part) => part[0].toUpperCase() + part.slice(1)).join("")
    : item.name;
}

function validateStyleVariants(family: IconStyleVariants, location: string): void {
  if (!Object.hasOwn(family.variants, family.default)) {
    throw new Error(`${location}/default: "${family.default}" must be defined in variants`);
  }
}

function validateComponentNames(icons: ConfiguredIcon[], path: string): void {
  const used = new Map<string, number>();
  icons.forEach(({ entry, location: source }, index) => {
    const name = componentName(entry);
    const location = `${path} $/icons/${index}`;
    if (isIconStyleFamily(entry)) validateStyleVariants(entry, source);
    if (!/^[A-Z]/.test(name)) throw new Error(`${location}: use a PascalCase name override for "${name}"`);
    // Component files share a namespace on case-insensitive filesystems.
    const key = name.toLowerCase();
    const previous = used.get(key);
    if (previous !== undefined) throw new Error(`${location}: duplicate component name "${name}" conflicts with $/icons/${previous}`);
    used.set(key, index);
  });
}

function resolveConfiguredIcons({ icons, iconSets }: DeclaredIconFnConfig, path: string): ConfiguredIcon[] {
  const location = `${path} $/iconSets`;
  if (iconSets) {
    for (const key of ["selected", "default"] as const) {
      if (!Object.hasOwn(iconSets.mappings, iconSets[key])) {
        throw new Error(`${location}/${key}: "${iconSets[key]}" must be defined in mappings`);
      }
    }
    for (const [set, mapping] of Object.entries(iconSets.mappings)) {
      for (const [name, entry] of Object.entries(mapping)) {
        if (typeof entry !== "string") validateStyleVariants(entry, `${location}/mappings/${set}/${name}`);
      }
    }
    for (const [name, entry] of Object.entries(iconSets.overrides ?? {})) {
      if (typeof entry !== "string") validateStyleVariants(entry, `${location}/overrides/${name}`);
    }
  }
  const selected = iconSets?.mappings[iconSets.selected];
  const fallback = iconSets?.mappings[iconSets.default];
  return icons.map((item, index) => {
    const iconLocation = `${path} $/icons/${index}`;
    if (typeof item === "string" || "icon" in item || isIconStyleFamily(item)) {
      return { entry: item, location: iconLocation, logical: false };
    }
    const { name } = item;
    const sources = [
      [iconSets?.overrides?.[name], `${location}/overrides/${name}`],
      [selected?.[name], `${location}/mappings/${iconSets?.selected}/${name}`],
      [fallback?.[name], `${location}/mappings/${iconSets?.default}/${name}`],
    ] as const;
    for (const [mapping, source] of sources) {
      if (mapping !== undefined) {
        const entry = typeof mapping === "string" ? { name, icon: mapping } : { name, ...mapping };
        return { entry, location: source, logical: true };
      }
    }
    throw new Error(`${iconLocation}/name: no icon mapping for "${name}"`);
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

export function validateConfig(config: unknown, path: string, configDir: string): { config: DeclaredIconFnConfig; icons: ConfiguredIcon[] } {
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
  const icons = resolveConfiguredIcons(config, path);
  validateComponentNames(icons, path);
  config.targets.forEach(({ outDir }, index) => resolveOutputDirectory(configDir, outDir, `${path} $/targets/${index}/outDir`));
  return { config, icons };
}

export function readConfigSnapshot(path: string) {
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
  return { ...validateConfig(config, path, configDir), configDir, file, contents };
}

/** Read and validate the JSON configuration without executing project code. */
export function loadConfig(path: string): LoadedIconFnConfig {
  const { config: { iconSets: _iconSets, ...config }, icons, configDir } = readConfigSnapshot(path);
  return { config: { ...config, icons: icons.map(({ entry }) => entry) }, configDir };
}

/** Read name-only icon declarations and their set mappings. */
export function loadDeclaredConfig(path: string): { config: DeclaredIconFnConfig; configDir: string } {
  const { config, configDir } = readConfigSnapshot(path);
  return { config, configDir };
}

export function iconReference(item: IconEntry): string {
  return typeof item === "string" ? item : isIconStyleFamily(item) ? item.variants[item.default] : item.icon;
}

export function iconReferences(item: IconEntry): string[] {
  return isIconStyleFamily(item) ? Object.values(item.variants) : [iconReference(item)];
}

export function iconBindings(icons: ConfiguredIcon[]): IconMappings {
  const entries = icons.filter(({ logical }) => logical).map(({ entry }) => {
    const binding = isIconStyleFamily(entry) ? {
      default: entry.default,
      variants: Object.fromEntries(Object.keys(entry.variants).sort().map((variant) => [variant, entry.variants[variant]])),
    } : iconReference(entry);
    return [componentName(entry), binding] as const;
  });
  return Object.fromEntries(entries.sort(([left], [right]) => left < right ? -1 : Number(left > right)));
}
