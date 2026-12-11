import { sep } from "node:path";

// Compare canonical paths exactly because some Windows directories are case-sensitive.
export function isWithinDirectory(directory: string, path: string): boolean {
  const prefix = directory.endsWith(sep) ? directory : directory + sep;
  return path === directory || path.startsWith(prefix);
}

// Use a common component limit and reserve special device names. Preserve
// path characters that the current platform treats as ordinary names.
export function isPortableOutputName(name: string): boolean {
  const windowsDevice = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?: *\.|$)/i;
  return Buffer.byteLength(name) <= 255 &&
    (sep !== "\\" || !/[<>:"/\\|?*\u0000-\u001f]/u.test(name)) &&
    !/[. ]$/.test(name) &&
    !windowsDevice.test(name);
}
