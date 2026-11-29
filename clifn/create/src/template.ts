import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The template shipped in the package, next to `dist`. */
export const DEFAULT_TEMPLATE_DIR = fileURLToPath(new URL("../template/", import.meta.url));

export const PLACEHOLDERS = ["name", "bin", "description", "clifnVersion", "commanderVersion"] as const;
export type TemplateValues = Record<(typeof PLACEHOLDERS)[number], string>;

const PLACEHOLDER_PATTERN = new RegExp(String.raw`\{\{(${PLACEHOLDERS.join("|")})\}\}`, "g");

/** npm leaves `.gitignore` out of published tarballs, so the template stores it as `_gitignore`. */
const RENAMED_FILES: Readonly<Record<string, string>> = { _gitignore: ".gitignore" };

export interface TemplateFile {
  /** Where the file goes in the new project, relative and with `/` separators. */
  path: string;
  content: string;
}

/** Orders strings by UTF-16 code units, as `Array.prototype.sort` does without a comparator, whatever the locale. */
export function compareCodeUnits(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

/** Every file of the template, sorted by path, with stored names such as `_gitignore` renamed. */
export async function readTemplate(templateDir: string = DEFAULT_TEMPLATE_DIR): Promise<TemplateFile[]> {
  // A plain walk: `readdir`'s `recursive` option and `Dirent.parentPath` are missing from early Node 20 releases.
  const walk = async (segments: string[]): Promise<TemplateFile[]> => {
    const entries = await readdir(path.join(templateDir, ...segments), { withFileTypes: true });
    const nested = await Promise.all(
      entries.map(async (entry): Promise<TemplateFile[]> => {
        if (entry.isDirectory()) {
          return walk([...segments, entry.name]);
        }
        if (!entry.isFile()) {
          return [];
        }
        const content = await readFile(path.join(templateDir, ...segments, entry.name), "utf8");
        const name = Object.hasOwn(RENAMED_FILES, entry.name) ? RENAMED_FILES[entry.name] : entry.name;
        return [{ path: [...segments, name].join("/"), content }];
      }),
    );
    return nested.flat();
  };
  const files = await walk([]);
  return files.sort((a, b) => compareCodeUnits(a.path, b.path));
}

/** JSON and TypeScript files hold values inside double-quoted strings, so those are escaped there. */
function escapeFor(filePath: string, value: string): string {
  return /\.(json|ts)$/.test(filePath) ? JSON.stringify(value).slice(1, -1) : value;
}

/**
 * Replaces each `{{placeholder}}` in one pass by plain string replacement, so a value that itself looks like a
 * placeholder is written as given. Anything else in braces, such as `${{ matrix.node-version }}`, is left alone.
 */
export function renderTemplate(files: readonly TemplateFile[], values: TemplateValues): TemplateFile[] {
  return files.map((file) => ({
    path: file.path,
    content: file.content.replace(PLACEHOLDER_PATTERN, (_match, key: keyof TemplateValues) =>
      escapeFor(file.path, values[key]),
    ),
  }));
}
