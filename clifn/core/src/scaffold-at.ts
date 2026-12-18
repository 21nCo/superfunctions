import { createRequire } from "node:module";
import { basename } from "node:path";
import { getSystemErrorName } from "node:util";

let api: {
  open(dir: number, name: string, flags: number, modeType: "int", mode: number): number;
  mkdir(dir: number, name: string, mode: number): number;
  errno(): number;
} | undefined;

function posix() {
  if (api) return api;
  const koffi = createRequire(import.meta.url)("koffi") as typeof import("koffi");
  const libc = koffi.load(null);
  return api = {
    open: libc.func("int openat(int dir, str name, int flags, ...)"),
    mkdir: libc.func("mkdirat", "int", ["int", "str", process.platform === "darwin" ? "uint16_t" : "uint32_t"]),
    errno: koffi.errno,
  };
}

function assertWritable(path: string, physicalPath: string): void {
  for (const candidate of [path, physicalPath]) {
    if (process.permission?.has("fs.write", candidate) === false) {
      throw Object.assign(new Error(`Node denied fs.write access to '${candidate}'`), { code: "ERR_ACCESS_DENIED" });
    }
  }
}

function fail(operation: string, path: string): never {
  const errno = -posix().errno();
  const code = getSystemErrorName(errno);
  throw Object.assign(new Error(`${code}: ${operation} '${path}'`), { code, errno, path, syscall: operation });
}

// Node's fs bindings do not expose directory-relative opens or mkdir. Use the existing native dependency
// for these two calls and return a normal POSIX fd to the shared no-follow writer.
function openRelative(dir: number, path: string, flags: number, mode: number, verify: () => void): number {
  const name = basename(path);
  const closeOnExec = process.platform === "darwin" ? 0x01000000 : 0x80000; // O_CLOEXEC
  const { open } = posix();
  verify();
  // The mode is a variadic argument, which uses different calling conventions on macOS arm64.
  const fd = open(dir, name, flags | closeOnExec, "int", mode);
  if (fd === -1) fail("openat", path);
  return fd;
}

export function openDirectoryAt(dir: number, path: string, flags: number, verify: () => void): number {
  return openRelative(dir, path, flags, 0, verify);
}

export function openAt(dir: number, path: string, physicalPath: string, flags: number, mode: number | undefined, verify: () => void): number {
  assertWritable(path, physicalPath);
  return openRelative(dir, physicalPath, flags, mode ?? 0, verify);
}

export function mkdirAt(dir: number, path: string, physicalPath: string, verify: () => void): void {
  assertWritable(path, physicalPath);
  const name = basename(physicalPath);
  const { mkdir } = posix();
  verify();
  if (mkdir(dir, name, 0o777) === -1) fail("mkdirat", path);
}
