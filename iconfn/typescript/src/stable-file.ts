import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, type BigIntStats } from "node:fs";

export const fileEntry = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });

function sameFileVersion(left: BigIntStats | undefined, right: BigIntStats | undefined): boolean {
  if (!left || !right) return left === right;
  return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode &&
    left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

export function readStableFile(path: string, expected: BigIntStats | undefined): Buffer {
  if (!expected?.isFile()) throw new Error(`Expected a regular file at ${path}.`);
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const fd = openSync(path, flags);
  try {
    if (sameFileVersion(expected, fstatSync(fd, { bigint: true }))) {
      const contents = readFileSync(fd);
      if (sameFileVersion(expected, fstatSync(fd, { bigint: true })) && sameFileVersion(expected, fileEntry(path))) {
        return contents;
      }
    }
    throw new Error(`File ${path} changed on disk. Retry the command.`);
  } finally {
    closeSync(fd);
  }
}
