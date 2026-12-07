import { sep } from "node:path";

// Compare canonical paths exactly because some Windows directories are case-sensitive.
export function isWithinDirectory(directory: string, path: string): boolean {
  const prefix = directory.endsWith(sep) ? directory : directory + sep;
  return path === directory || path.startsWith(prefix);
}
