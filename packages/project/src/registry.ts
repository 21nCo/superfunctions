import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { readMetadataFile } from './files/metadata.js';

const DEFAULT_REGISTRY = 'https://registry.npmjs.org';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 15_000;

export interface RegistryOptions {
  offline?: boolean;
  registry?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

type RegistryErrorCode = 'offline' | 'timeout' | 'network' | 'http' | 'invalid-input' | 'invalid-response';

export type RegistryResult<T> =
  | { ok: true; data: T; source: 'cache' | 'registry' }
  | { ok: false; error: { code: RegistryErrorCode; message: string } };

export interface VersionManifest extends Record<string, unknown> {
  name: string;
  version: string;
}

type Validator<T> = (data: unknown) => data is T;

function isRecord(data: unknown): data is Record<string, unknown> {
  return data !== null && typeof data === 'object' && !Array.isArray(data);
}

function isDistTags(data: unknown): data is Record<string, string> {
  return isRecord(data) && Object.values(data).every((value) => typeof value === 'string');
}

function failure(code: RegistryErrorCode, message: string): RegistryResult<never> {
  return { ok: false, error: { code, message } };
}

async function readCached<T>(file: string, valid: Validator<T>): Promise<T | undefined> {
  try {
    const entry: unknown = JSON.parse(await readMetadataFile(file) ?? 'null');
    if (isRecord(entry) && typeof entry.savedAt === 'number') {
      const age = Date.now() - entry.savedAt;
      if (age >= 0 && age < CACHE_TTL_MS && valid(entry.data)) return entry.data;
    }
  } catch {
    // A missing, unreadable or incomplete entry is a cache miss.
  }
  return undefined;
}

/** The user's own cache folder: a project must not be able to supply the answers. */
function defaultCacheDir(): string | undefined {
  const configured = process.env.XDG_CACHE_HOME;
  if (configured && isAbsolute(configured)) return join(configured, 'superfunctions');
  try {
    const home = homedir();
    return isAbsolute(home) ? join(home, '.cache', 'superfunctions') : undefined;
  } catch {
    return undefined;
  }
}

async function writeCached(cacheDir: string, mode: number, file: string, data: unknown): Promise<void> {
  await mkdir(cacheDir, { recursive: true, mode });
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify({ savedAt: Date.now(), data }));
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

function encodePackage(name: string): string | undefined {
  if (!/^(?:@[\w~-][\w.~\-]*\/)?[\w~-][\w.~\-]*$/i.test(name)) return undefined;
  return encodeURIComponent(name).replace(/^%40/, '@');
}

function registryBase(registry: string): string | undefined {
  if (!URL.canParse(registry)) return undefined;
  const url = new URL(registry);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
  if (url.username || url.password || /[?#]/.test(url.href)) return undefined;
  return url.href.replace(/\/+$/, '');
}

/** Read npm metadata without installing a package. Offline reads use only fresh cache entries. */
export function createRegistryClient({ offline = false, registry = DEFAULT_REGISTRY,
  timeoutMs = DEFAULT_TIMEOUT_MS, fetch: fetcher = globalThis.fetch }: RegistryOptions = {}) {
  // A relative folder could lie in the project, which must not be able to supply the answers.
  const configured = process.env.SFS_LINT_CACHE;
  const override = configured && isAbsolute(configured) ? configured : undefined;
  const cacheDir = override ?? defaultCacheDir();
  const cacheMode = override ? 0o777 : 0o700;
  const base = registryBase(registry);

  async function request<T>(endpoint: string, valid: Validator<T>): Promise<RegistryResult<T>> {
    if (!base) return failure('invalid-input', 'Invalid npm registry URL');
    const url = `${base}/${endpoint}`;
    const file = cacheDir && join(cacheDir, `${createHash('sha256').update(url).digest('hex')}.json`);
    const cached = file ? await readCached(file, valid) : undefined;
    if (cached !== undefined) return { ok: true, data: cached, source: 'cache' };
    if (offline) return failure('offline', `No fresh cached registry response for ${endpoint}`);

    let signal: AbortSignal | undefined;
    let response: Response;
    try {
      signal = AbortSignal.timeout(timeoutMs);
      response = await fetcher(url, { headers: { accept: 'application/json' }, signal });
    } catch {
      return signal?.aborted ? failure('timeout', `Registry request timed out for ${endpoint}`)
        : failure('network', `Registry request failed for ${endpoint}`);
    }
    if (!response.ok) return failure('http', `Registry returned HTTP ${response.status} for ${endpoint}`);

    let data: unknown;
    try {
      data = await response.json();
    } catch {
      return signal.aborted ? failure('timeout', `Registry request timed out for ${endpoint}`)
        : failure('invalid-response', `Registry returned invalid JSON for ${endpoint}`);
    }
    if (!valid(data)) return failure('invalid-response', `Unexpected registry response for ${endpoint}`);
    // Cache failures must not discard a successful answer from the registry.
    if (cacheDir && file) await writeCached(cacheDir, cacheMode, file, data).catch(() => undefined);
    return { ok: true, data, source: 'registry' };
  }

  return {
    async getDistTags(name: string): Promise<RegistryResult<Record<string, string>>> {
      const encoded = encodePackage(name);
      if (!encoded) return failure('invalid-input', 'Invalid npm package name');
      return request(`-/package/${encoded}/dist-tags`, isDistTags);
    },
    async getVersionManifest(name: string, version: string): Promise<RegistryResult<VersionManifest>> {
      const encoded = encodePackage(name);
      if (!encoded || !version || version === '.' || version === '..') {
        return failure('invalid-input', 'Invalid package name or version');
      }
      let encodedVersion: string;
      try {
        encodedVersion = encodeURIComponent(version);
      } catch {
        return failure('invalid-input', 'Invalid package name or version');
      }
      return request(`${encoded}/${encodedVersion}`, (data): data is VersionManifest =>
        isRecord(data) && data.name === name && data.version === version);
    },
  };
}
