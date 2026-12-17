import { isWellFormedId } from './client.js';
import type { DownloadDescriptor, DownloadDescriptorOptions } from './types.js';

export interface DescriptorBounds {
  /** Private: every wait of the client itself ends when this aborts. */
  signal: AbortSignal;
  /**
   * Handed to the transport only. A separate signal, so a custom fetch that
   * listens on it (even stopping propagation) cannot delay the client's waits.
   */
  transportSignal: AbortSignal;
  maxResponseBytes: number;
  /**
   * Throws once the operation is cancelled or its deadline has passed, even
   * when the deadline timer has not fired yet (a long synchronous callback
   * holds timers back).
   */
  check(): void;
}

const monotonicNow = (): number => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());

export async function descriptorOperation<T>(options: DownloadDescriptorOptions, operation: (bounds: DescriptorBounds) => Promise<T>): Promise<T> {
  const signal = options.signal;
  if (signal !== undefined && (!signal || typeof signal.aborted !== 'boolean' || typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) throw new TypeError('Invalid download descriptor signal');
  const timeout = options.timeoutMs ?? 10000;
  const maximum = options.maxResponseBytes ?? 65536;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2147483647 || !Number.isSafeInteger(maximum) || maximum < 1 || maximum > 16777216) throw new TypeError('Invalid download descriptor bounds');
  const controller = new AbortController();
  const deadline = monotonicNow() + timeout;
  const transport = new AbortController();
  // Separate reason objects: what a custom fetch does to its signal's reason never reaches the caller's error.
  const end = (message: string, name: string) => { controller.abort(new DOMException(message, name)); transport.abort(new DOMException(message, name)); };
  const expire = () => end('Download descriptor deadline exceeded', 'TimeoutError');
  const abort = () => end('Download descriptor aborted', 'AbortError');
  const timer = setTimeout(expire, timeout);
  const settleLate = () => {
    // The caller's signal is read directly too: another abort listener may stop the event reaching ours.
    if (!controller.signal.aborted && signal?.aborted) abort();
    if (!controller.signal.aborted && monotonicNow() >= deadline) expire();
  };
  const check = () => { settleLate(); controller.signal.throwIfAborted(); };
  // A private signal derived from the caller's: no listener on the caller's
  // signal can stop the abort reaching this one (where AbortSignal.any exists).
  const any = (AbortSignal as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  let forwarded: AbortSignal | undefined;
  try {
    forwarded = signal && typeof any === 'function' ? any.call(AbortSignal, [signal]) : undefined;
    signal?.addEventListener('abort', abort, { once: true });
    forwarded?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const result = await operation({ signal: controller.signal, transportSignal: transport.signal, maxResponseBytes: maximum, check });
    // A result that finished after the deadline (its timer held back) is still late.
    check();
    return result;
  }
  catch (error) {
    // So is a failure: a deadline that passed while a callback blocked the timer wins over it.
    settleLate();
    if (controller.signal.aborted) throw controller.signal.reason;
    throw error;
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); forwarded?.removeEventListener('abort', abort); }
}

/**
 * Waits for `pending` unless the operation is cancelled first. Host callbacks
 * (auth headers, send hooks) cannot be forcibly stopped: a late result is
 * ignored, a late rejection is consumed, and the caller checks the bounds
 * again before sending anything.
 */
export async function untilCancelled<T>(pending: Promise<T> | T, bounds: DescriptorBounds): Promise<T> {
  const work = Promise.resolve(pending);
  if (bounds.signal.aborted) { void work.catch(() => {}); throw bounds.signal.reason; }
  let abort!: () => void;
  const interrupted = new Promise<never>((_, reject) => { abort = () => reject(bounds.signal.reason); bounds.signal.addEventListener('abort', abort, { once: true }); });
  try { return await Promise.race([work, interrupted]); }
  finally { bounds.signal.removeEventListener('abort', abort); void work.catch(() => {}); }
}

/** Discards a response body without reading it and without waiting on its producer. */
export function discardBody(response: Response): void {
  try { void response.body?.cancel().catch(() => {}); } catch { /* already locked or released */ }
}

export async function descriptorBody(response: Response, bounds: DescriptorBounds): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Invalid download descriptor response');
  // One contiguous buffer, grown by doubling up to the cap: memory follows the
  // bytes read, not the number of chunks they arrived in.
  let bytes = new Uint8Array(Math.min(bounds.maxResponseBytes, 4096)); let size = 0;
  try {
    while (true) {
      bounds.check();
      // A custom fetch's stream may ignore the request signal: never wait on a read past cancellation.
      const item = await untilCancelled(reader.read(), bounds);
      if (item.done) break;
      if (item.value.byteLength === 0) continue;
      const next = size + item.value.byteLength;
      if (next > bounds.maxResponseBytes) throw new Error('Download descriptor response exceeds byte limit');
      if (next > bytes.length) {
        const grown = new Uint8Array(Math.min(bounds.maxResponseBytes, Math.max(next, bytes.length * 2)));
        grown.set(bytes.subarray(0, size));
        bytes = grown;
      }
      // Copied in, so the chunk and its backing buffer are not kept.
      bytes.set(item.value, size);
      size = next;
    }
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)); }
    catch { throw new Error('Invalid download descriptor encoding'); }
  } finally {
    // Start cancellation but do not wait on the producer's cleanup, then release the lock
    // (which also rejects a read still pending).
    void reader.cancel().catch(() => {});
    try { reader.releaseLock(); } catch { /* a runtime that refuses release with a pending read */ }
  }
}

/**
 * A file or version ID as the raw path segment the router matches: the
 * client's fixed well-formed ID rule (1-1024 visible ASCII characters, no
 * separators, no characters any URL parser rewrites, no dot segments).
 */
export function descriptorIdentity(value: string): string {
  if (!isWellFormedId(value)) throw new TypeError('Invalid download descriptor identity');
  return value;
}

/**
 * An absolute HTTP(S) URL, or a root-relative FileFn proxy path (one leading
 * slash, never `//` or `/\`, which name another host). Any other relative form
 * such as `download.bin` would resolve against the page, so it is refused.
 */
function isDescriptorUrl(url: string): boolean {
  if (url.startsWith('/')) return !/^\/[/\\]/.test(url);
  // An explicit scheme and authority: `https:download.bin` would resolve as a relative path.
  if (!/^https?:\/\//i.test(url)) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function validateDescriptor(value: unknown): DownloadDescriptor {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid download descriptor');
  const { url, headers } = value as Record<string, unknown>;
  if (typeof url !== 'string' || !url || url.length > 16384 || /[\u0000- \u007f]/.test(url) || !isDescriptorUrl(url)) throw new Error('Invalid download descriptor URL');
  // Keep legitimate relative proxy URLs. Resolving/fetching the destination is the caller's responsibility.
  const output: DownloadDescriptor = { url };
  if (headers !== undefined) {
    if (!headers || typeof headers !== 'object' || Array.isArray(headers)) throw new Error('Invalid download descriptor headers');
    const entries = Object.entries(headers); let bytes = 0; const names = new Set<string>();
    if (entries.length > 64) throw new Error('Download descriptor headers exceed limit');
    for (const [name, content] of entries) {
      if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || names.has(name.toLowerCase()) || typeof content !== 'string' || /[\r\n\u0000]/.test(content)) throw new Error('Invalid download descriptor headers');
      names.add(name.toLowerCase()); bytes += new TextEncoder().encode(name + content).length;
      if (bytes > 16384) throw new Error('Download descriptor headers exceed limit');
    }
    try { new Headers(entries as [string, string][]); } catch { throw new Error('Invalid download descriptor headers'); }
    output.headers = Object.fromEntries(entries) as Record<string, string>;
  }
  return output;
}
