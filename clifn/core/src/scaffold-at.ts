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

function writableName(path: string, physicalPath: string): string {
  if (path.includes("\0")) throw new TypeError("A filesystem path cannot contain a null byte.");
  for (const candidate of [path, physicalPath]) {
    if (process.permission?.has("fs.write", candidate) === false) {
      throw Object.assign(new Error(`Node denied fs.write access to '${candidate}'`), { code: "ERR_ACCESS_DENIED" });
    }
  }
  return basename(path);
}

function fail(operation: string, path: string): never {
  const errno = -posix().errno();
  const code = getSystemErrorName(errno);
  throw Object.assign(new Error(`${code}: ${operation} '${path}'`), { code, errno, path, syscall: operation });
}

// Node's fs bindings do not expose directory-relative opens or mkdir. Use the existing native dependency
// for these two calls and return a normal POSIX fd to the shared no-follow writer.
export function openAt(dir: number, path: string, physicalPath: string, flags: number, mode = 0): number {
  const name = writableName(path, physicalPath);
  const closeOnExec = process.platform === "darwin" ? 0x01000000 : 0x80000; // O_CLOEXEC
  // The mode is a variadic argument, which uses different calling conventions on macOS arm64.
  const fd = posix().open(dir, name, flags | closeOnExec, "int", mode);
  if (fd === -1) fail("openat", path);
  return fd;
}

export function mkdirAt(dir: number, path: string, physicalPath: string): void {
  const name = writableName(path, physicalPath);
  if (posix().mkdir(dir, name, 0o777) === -1) fail("mkdirat", path);
}
