import { createRequire } from "node:module";
import { resolve, toNamespacedPath } from "node:path";

const SHARE_ALL = 7; // FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE
const SHARE_READ_WRITE = 3;
const OPEN_REPARSE_POINT = 0x00200000;
const CREATE_NEW = 1;
const OPEN_EXISTING = 3;
const GENERIC_READ = 0x80000000;
const GENERIC_WRITE = 0x40000000;
const READ_ATTRIBUTES = 0x80;
const DELETE = 0x10000;
const APPEND_DATA = 4;
const ACCESS = {
  identify: READ_ATTRIBUTES, read: GENERIC_READ, replace: GENERIC_WRITE | READ_ATTRIBUTES,
  create: GENERIC_WRITE, append: APPEND_DATA | READ_ATTRIBUTES,
};
let api;

function win32() {
  if (api !== undefined) return api;
  const kernel = createRequire(import.meta.url)("koffi").load("kernel32.dll");
  return api = {
    open: kernel.func("intptr_t __stdcall CreateFileW(str16 path, uint32_t access, uint32_t share, void *security, uint32_t disposition, uint32_t flags, void *templateFile)"),
    info: kernel.func("int __stdcall GetFileInformationByHandle(intptr_t handle, void *info)"),
    infoEx: kernel.func("int __stdcall GetFileInformationByHandleEx(intptr_t handle, int kind, void *info, uint32_t length)"),
    type: kernel.func("uint32_t __stdcall GetFileType(intptr_t handle)"),
    close: kernel.func("int __stdcall CloseHandle(intptr_t handle)"),
    read: kernel.func("int __stdcall ReadFile(intptr_t handle, void *buffer, uint32_t length, _Out_ uint32_t *count, void *overlapped)"),
    write: kernel.func("int __stdcall WriteFile(intptr_t handle, void *buffer, uint32_t length, _Out_ uint32_t *count, void *overlapped)"),
    truncate: kernel.func("int __stdcall SetEndOfFile(intptr_t handle)"),
    reopen: kernel.func("intptr_t __stdcall ReOpenFile(intptr_t handle, uint32_t access, uint32_t share, uint32_t flags)"),
    finalPath: kernel.func("uint32_t __stdcall GetFinalPathNameByHandleW(intptr_t handle, void *path, uint32_t length, uint32_t flags)"),
    longPath: kernel.func("uint32_t __stdcall GetLongPathNameW(str16 path, void *longPath, uint32_t length)"),
    disposition: kernel.func("int __stdcall SetFileInformationByHandle(intptr_t handle, int kind, void *info, uint32_t length)"),
    error: kernel.func("uint32_t __stdcall GetLastError()"),
  };
}

const ERROR_CODES = { 2: "ENOENT", 3: "ENOENT", 5: "EPERM", 19: "EROFS", 32: "EBUSY", 80: "EEXIST", 112: "ENOSPC", 183: "EEXIST", 1920: "EACCES" };

function fail(path, operation, number, code = ERROR_CODES[number] ?? "EIO") {
  throw Object.assign(new Error(`${code}: ${operation} '${path}' (Win32 error ${number})`), { code });
}

function regularFileIdentity(fs, handle, path) {
  const info = Buffer.alloc(52); // BY_HANDLE_FILE_INFORMATION
  if (!fs.info(handle, info)) fail(path, "inspect handle", fs.error());
  const attributes = info.readUInt32LE(0);
  const extended = Buffer.alloc(24); // FILE_ID_INFO, including the full 128-bit file identifier used on ReFS.
  if (attributes & 0x400) {
    if (!fs.infoEx(handle, 9, extended, 8)) fail(path, "inspect reparse tag", fs.error()); // FileAttributeTagInfo
    if (extended.readUInt32LE(4) & 0x20000000) fail(path, "open reparse point", 0, "ELOOP"); // IsReparseTagNameSurrogate
  }
  if (attributes & 0x10) fail(path, "open directory", 0, "EISDIR");
  if (fs.infoEx(handle, 18, extended, extended.length)) {
    return extended.subarray(8).some(Boolean) ? extended.toString("hex") : "";
  }
  const error = fs.error();
  if (error !== 1 && error !== 50 && error !== 87) fail(path, "identify handle", error);
  return info.readBigUInt64LE(44) !== 0n ? `${info.readUInt32LE(28)}:${info.subarray(44).toString("hex")}` : "";
}

// CreateFileW's HANDLE stays private to this module. A Windows CRT fd from a different DLL cannot be used by Node.
export function openWindowsFile(path, mode) {
  if (path.includes("\0")) throw new TypeError("A filesystem path cannot contain a null byte.");
  const permission = mode === "read" || mode === "identify" ? "fs.read" : "fs.write";
  const requestedPath = resolve(path);
  const nativePath = toNamespacedPath(requestedPath);
  if (process.permission?.has(permission, requestedPath) === false) {
    throw Object.assign(new Error(`Node denied ${permission} access to '${path}'`), { code: "ERR_ACCESS_DENIED" });
  }
  const fs = win32();
  const handle = fs.open(nativePath, ACCESS[mode], SHARE_ALL, null, mode === "create" ? CREATE_NEW : OPEN_EXISTING, OPEN_REPARSE_POINT, null);
  if (handle === -1 || handle === -1n) fail(path, "open", fs.error());

  let identity = "";
  try {
    if (fs.type(handle) !== 1) fail(path, "open regular file", 0, "EISDIR"); // FILE_TYPE_DISK
    // CREATE_NEW already binds this handle to a new file, without needing attribute-read access.
    if (mode !== "create") identity = regularFileIdentity(fs, handle, path);
  } catch (error) {
    fs.close(handle);
    throw error;
  }

  return {
    identity,
    isCurrent() {
      const current = openWindowsFile(path, "identify");
      try {
        return identity !== "" && current.identity === identity;
      } finally {
        current.close();
      }
    },
    read() {
      const chunks = [];
      const count = [0];
      for (;;) {
        const bytes = Buffer.allocUnsafe(64 * 1024);
        const ok = fs.read(handle, bytes, bytes.length, count, null);
        const error = ok ? 0 : fs.error();
        if (!ok && error !== 38) fail(path, "read", error); // ERROR_HANDLE_EOF
        if (!ok || count[0] === 0) return Buffer.concat(chunks);
        chunks.push(bytes.subarray(0, count[0]));
      }
    },
    write(bytes) {
      const count = [0];
      for (let offset = 0; offset < bytes.length; offset += count[0]) {
        const chunk = bytes.subarray(offset, offset + 64 * 1024);
        if (!fs.write(handle, chunk, chunk.length, count, null)) fail(path, "write", fs.error());
        if (count[0] === 0) fail(path, "write", 0);
      }
    },
    truncate() {
      if (!fs.truncate(handle)) fail(path, "truncate", fs.error());
    },
    close() {
      if (!fs.close(handle)) fail(path, "close", fs.error());
    },
    rollback() {
      if (mode !== "create") return;
      // Reopen the created object without delete sharing to keep its final name stable through disposition.
      const removable = fs.reopen(handle, DELETE | READ_ATTRIBUTES, SHARE_READ_WRITE, OPEN_REPARSE_POINT);
      if (removable === -1 || removable === -1n) fail(path, "reopen for rollback", fs.error());
      try {
        const name = Buffer.alloc(65_536);
        const capacity = name.length / 2;
        const length = fs.finalPath(removable, name, capacity, 0); // Normalized DOS path, in UTF-16 code units.
        if (length === 0 || length >= capacity) fail(path, "get rollback path", length === 0 ? fs.error() : 206);
        const currentPath = name.toString("utf16le", 0, length * 2);
        const permissions = process.permission;
        if (permissions?.has("fs.write", currentPath) === false) {
          // An exact Node write grant can use an 8.3 spelling of the same path.
          const expanded = fs.longPath(nativePath, name, capacity);
          if (expanded === 0 || expanded >= capacity || name.toString("utf16le", 0, expanded * 2) !== currentPath ||
              !permissions.has("fs.write", requestedPath)) fail(path, "authorize rollback", 0, "ERR_ACCESS_DENIED");
        }
        // FileDispositionInfo contains one BOOLEAN.
        if (!fs.disposition(removable, 4, Buffer.from([1]), 1)) fail(path, "delete during rollback", fs.error());
      } finally {
        if (!fs.close(removable)) fail(path, "close rollback handle", fs.error());
      }
    },
  };
}
