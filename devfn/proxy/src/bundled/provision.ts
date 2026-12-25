import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";

/** The one Caddy release DevFn downloads, and only after consent, when `PATH` has none. */
export const CADDY_VERSION = "2.11.9";
const RELEASES = "https://github.com/caddyserver/caddy/releases/download";
const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_BINARY_BYTES = 256 * 1024 * 1024;

export interface CaddyPin {
  /** Release archive name after `caddy_<version>_`. */
  asset: string;
  archiveSha256: string;
  binarySha256: string;
}

/** Computed from the archives of the pinned release, which match its published sha512 checksums. */
const PINS: Readonly<Record<string, CaddyPin>> = {
  "darwin-arm64": { asset: "mac_arm64", archiveSha256: "d075afc620376679a77b453399bf7ada264cab3280b2833e4ed1372abc0c1c13", binarySha256: "151fe2febcc0e7baf8a88d2e206953b813975aca3b0e35dd5573d826972caecd" },
  "darwin-x64": { asset: "mac_amd64", archiveSha256: "22af256a2cc45606f6bfa8786cd89130529331319665926f4e972234a658fb30", binarySha256: "f5651143d1f06167ff9d8c8b5090a012307a10ddc49c72e50c11145eaa1bf673" },
  "linux-arm64": { asset: "linux_arm64", archiveSha256: "5e377cff994fc9362a6fcf695c53f226cfca3a3ef85bd3a3687cf252d6310165", binarySha256: "762d7763ed8e303d50bf11fb0274627266907ea8c170720d7d9a6fd0b9bf5c65" },
  "linux-x64": { asset: "linux_amd64", archiveSha256: "5b8cb7faf8726a2028ad96a66e54e6e81e8f361bc6175e5d22bbd997cc5177fb", binarySha256: "a563843e11cbce39c557bd429ebb787d56f49d51d9bbb3292cd9b36b37a60cdf" },
};

export function caddyPinFor(platform: NodeJS.Platform = process.platform, arch: string = process.arch): CaddyPin | undefined {
  return Object.hasOwn(PINS, `${platform}-${arch}`) ? PINS[`${platform}-${arch}`] : undefined;
}

/** `$XDG_DATA_HOME/devfn/caddy`, else `~/.local/share/devfn/caddy`: one directory per Caddy version, shared by every DevFn version. */
export function caddyRoot(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : path.join(env.HOME || homedir(), ".local", "share");
  return path.join(base, "devfn", "caddy");
}

/** Where the pinned Caddy is installed, whether or not it is there. */
export function provisionedCaddyPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(caddyRoot(env), CADDY_VERSION, "caddy");
}

async function isExecutableFile(file: string): Promise<boolean> {
  try { await access(file, constants.X_OK); return (await stat(file)).isFile(); } catch { return false; }
}

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

/** Digests of the copies this process has already read, by what changes when a file does. */
const digests = new Map<string, string>();

async function binaryMatches(file: string, digest: string): Promise<boolean> {
  try {
    if (!await isExecutableFile(file)) return false;
    const { ino, size, mtimeMs, ctimeMs } = await stat(file);
    const key = [file, ino, size, mtimeMs, ctimeMs].join(":");
    if (!digests.has(key)) digests.set(key, sha256(await readFile(file)));
    return digests.get(key) === digest;
  } catch { return false; }
}

/** Whether DevFn's own copy is installed and still the pinned one. */
export async function hasProvisionedCaddy(env: NodeJS.ProcessEnv, pin: CaddyPin | undefined): Promise<boolean> {
  return pin !== undefined && await binaryMatches(provisionedCaddyPath(env), pin.binarySha256);
}

/** Written beside a copy: its verified digest, and that setup let it bind ports 80 and 443. */
const digestFile = (caddy: string): string => `${caddy}.sha256`;
const mayBindFile = (caddy: string): string => `${caddy}.may-bind`;

export async function recordMayBind(caddy: string): Promise<void> { await writeFile(mayBindFile(caddy), "", { mode: 0o644 }); }
export async function recordedMayBind(caddy: string): Promise<boolean> { return await stat(mayBindFile(caddy)).then(() => true, () => false); }

/**
 * DevFn's own copies that still match their digest: the one this version pins, then those other DevFn versions
 * installed, newest first, so apps that bundle different versions need one setup between them.
 */
async function ownCopies(env: NodeJS.ProcessEnv, pin: CaddyPin | undefined): Promise<string[]> {
  const found = await hasProvisionedCaddy(env, pin) ? [provisionedCaddyPath(env)] : [];
  const others = (await readdir(caddyRoot(env)).catch(() => [] as string[])).filter((name) => name !== CADDY_VERSION && /^\d+\.\d+\.\d+$/.test(name));
  for (const version of others.sort((a, b) => b.localeCompare(a, "en", { numeric: true }))) {
    const file = path.join(caddyRoot(env), version, "caddy");
    const digest = (await readFile(digestFile(file), "utf8").catch(() => "")).trim();
    if (/^[0-9a-f]{64}$/.test(digest) && await binaryMatches(file, digest)) found.push(file);
  }
  return found;
}

/** Caddy in an absolute PATH directory. Relative entries such as "." are never searched, so the working directory cannot supply it. */
export async function caddyOnPath(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const name = process.platform === "win32" ? "caddy.exe" : "caddy";
  for (const directory of (env.PATH ?? "").split(path.delimiter)) {
    if (path.isAbsolute(directory) && await isExecutableFile(path.join(directory, name))) return path.join(directory, name);
  }
  return undefined;
}

/**
 * The Caddy DevFn runs: the one on PATH, else a verified copy of its own. On Linux a copy that setup allowed to bind
 * ports 80 and 443 comes first, because setup never gives that to the system's.
 */
export async function findCaddy(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, pin: CaddyPin | undefined = caddyPinFor(platform)): Promise<string | undefined> {
  if (platform === "linux") {
    for (const file of await ownCopies(env, pin)) if (await recordedMayBind(file)) return file;
  }
  return await caddyOnPath(env) ?? (await ownCopies(env, pin))[0];
}

export type ProvisionErrorCode = "DEVFN_CADDY_PLATFORM_UNSUPPORTED" | "DEVFN_CADDY_DOWNLOAD_FAILED" | "DEVFN_CADDY_CHECKSUM_MISMATCH" | "DEVFN_CADDY_INSTALL_FAILED";

export class ProvisionError extends Error {
  public constructor(public readonly code: ProvisionErrorCode, message: string) { super(message); this.name = "ProvisionError"; }
}

/** The regular file `name` at the root of an uncompressed tar archive. */
export function fileFromTar(archive: Uint8Array, name: string): Buffer | undefined {
  const tar = Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength);
  const text = (start: number, length: number) => tar.toString("utf8", start, start + length).split("\0", 1)[0]!;
  for (let offset = 0; offset + 512 <= tar.length && tar[offset] !== 0;) {
    const size = Number.parseInt(text(offset + 124, 12).trim() || "0", 8);
    if (!Number.isSafeInteger(size) || size < 0) return undefined;
    const start = offset + 512;
    if (start + size > tar.length) return undefined;
    const type = text(offset + 156, 1);
    if ((type === "0" || type === "") && text(offset, 100) === name && !text(offset + 345, 155)) return tar.subarray(start, start + size);
    offset = start + Math.ceil(size / 512) * 512;
  }
  return undefined;
}

export interface ProvisionOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  signal?: AbortSignal;
  /** Test seams: another release server and its digests. */
  releaseUrl?: string;
  pin?: CaddyPin;
}

async function download(url: string, signal: AbortSignal): Promise<Buffer> {
  const response = await fetch(url, { signal, redirect: "follow" });
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_ARCHIVE_BYTES) throw new Error("the download is larger than expected");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Install the pinned Caddy and return its path; an installed copy that still matches its digest is reused. Call only
 * after consent. Nothing is written until the archive matches the digest committed here, and the binary appears at
 * its path complete or not at all, so a failure or an interruption leaves no binary.
 */
export async function provisionCaddy(options: ProvisionOptions = {}): Promise<string> {
  const { env = process.env, platform = process.platform, arch = process.arch } = options;
  const pin = options.pin ?? caddyPinFor(platform, arch);
  if (!pin) throw new ProvisionError("DEVFN_CADDY_PLATFORM_UNSUPPORTED", `DevFn has no Caddy download for ${platform} ${arch}; install Caddy and put it on PATH.`);
  const target = provisionedCaddyPath(env);
  if (await hasProvisionedCaddy(env, pin)) return target;

  const url = `${options.releaseUrl ?? RELEASES}/v${CADDY_VERSION}/caddy_${CADDY_VERSION}_${pin.asset}.tar.gz`;
  const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  let archive: Buffer;
  try { archive = await download(url, options.signal ? AbortSignal.any([options.signal, timeout]) : timeout); }
  catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : error instanceof Error ? error.message : String(error);
    throw new ProvisionError("DEVFN_CADDY_DOWNLOAD_FAILED", `Could not download Caddy ${CADDY_VERSION}: ${cause}.`);
  }
  const mismatch = () => new ProvisionError("DEVFN_CADDY_CHECKSUM_MISMATCH", `The downloaded Caddy ${CADDY_VERSION} does not match its expected checksum, so it was not installed.`);
  if (sha256(archive) !== pin.archiveSha256) throw mismatch();
  let binary: Buffer | undefined;
  try { binary = fileFromTar(gunzipSync(archive, { maxOutputLength: MAX_BINARY_BYTES }), "caddy"); } catch { /* reported below */ }
  if (!binary || sha256(binary) !== pin.binarySha256) throw mismatch();

  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await mkdir(path.dirname(target), { recursive: true, mode: 0o755 });
    await writeFile(temporary, binary, { mode: 0o755, flag: "wx" });
    await writeFile(digestFile(target), `${pin.binarySha256}\n`, { mode: 0o644 });
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw new ProvisionError("DEVFN_CADDY_INSTALL_FAILED", `Could not install Caddy ${CADDY_VERSION} at ${target}: ${error instanceof Error ? error.message : String(error)}.`);
  }
  return target;
}
