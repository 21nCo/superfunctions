import { join } from "node:path";
import { appDirResolver } from "./app-dirs.js";
import { resolveTerminal, type TerminalStream } from "./terminal.js";
import {
  isLinkedDirectory,
  readCache,
  recordDeliveryQuietly,
  UPDATE_CHECK_FILE,
  writeCacheQuietly,
  type CacheEntry,
  type LatestEntry,
} from "./update-check-cache.js";
import { compareParsedVersions, parseVersion, type ParsedVersion } from "./version.js";

export { UPDATE_CHECK_FILE } from "./update-check-cache.js";

/** The part of a fetch response the update check reads. A WHATWG `Response` fits. */
export interface UpdateCheckResponse {
  readonly status: number;
  readonly body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}

export interface UpdateCheckRequestInit {
  method: "GET";
  headers: Record<string, string>;
  signal: AbortSignal;
}

/** A `fetch` the check calls once per request; `globalThis.fetch` fits. */
export type UpdateCheckFetch = (url: string, init: UpdateCheckRequestInit) => Promise<UpdateCheckResponse>;

/** The streams and output mode the terminal rules read; each stream defaults to the process stream. */
export interface UpdateCheckTerminal {
  stdin?: TerminalStream;
  stdout?: TerminalStream;
  stderr?: TerminalStream;
  /** JSON output: the check is skipped. */
  json?: boolean;
}

export interface UpdateCheckOptions {
  /** The npm package name, such as `my-cli` or `@scope/my-cli`. */
  name: string;
  /** The running version; outside the version grammar the check is skipped. */
  currentVersion: string;
  /** Selects the cache directory (`resolveAppPaths(appName).state`) and the `<APP>_NO_UPDATE_CHECK` variable. */
  appName: string;
  /** Minimum time between registry requests, and between two notices. Defaults to 24 hours. */
  intervalMs?: number;
  /** Bound on the whole check, counted from the start. Defaults to 1,500 ms. */
  timeoutMs?: number;
  /** Defaults to an `https:` `npm_config_registry` / `NPM_CONFIG_REGISTRY`, else `https://registry.npmjs.org`. */
  registryUrl?: string;
  /** Defaults to `globalThis.fetch`. */
  fetch?: UpdateCheckFetch;
  /** Milliseconds since the epoch. Defaults to `Date.now`. */
  now?: () => number;
  /** Defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  terminal?: UpdateCheckTerminal;
}

export interface UpdateCheck {
  /**
   * The notice (`Update available: 1.2.0 → 1.3.0 (npm i -g my-cli)`), or `null`. Never rejects and never waits past
   * the check's timeout: a result that is not ready by then is dropped, and every later call resolves `null` too.
   *
   * The notice is claimed when the check settles, inside the timeout: the cache read that settles it (on a cache hit
   * the first read, after a refresh a read once the registry answered) and the clock at that moment decide whether a
   * delivery within `intervalMs` is known. If none is, and no other handle of this app in this process holds a claim
   * within the interval, the handle claims the notice and records the claim time as `notifiedAt` in the cache, in the
   * background (added to whatever entry the file then holds, behind this run's own refresh write; the later
   * `notifiedAt` is kept, so an earlier one never replaces it). After that, `notice()` gives the claimed notice to its
   * first call without any file access, however long the action ran, and every later call resolves `null`; a claim
   * that is `intervalMs` old or more by then is dropped, as the next interval's notice may be another run's. Once the
   * check settles, no I/O outlives it but that single write (and a refresh write queued before it settled).
   *
   * So the notice is given at most once per `intervalMs`: a claim counts as the delivery, and a run that claims it and
   * never shows it (the action crashes, the process exits, `notice()` is never called) uses up that interval's notice.
   * Two processes whose claim reads both come before either one's claim is written (the window from one run's claim
   * read to its rename) may both claim it: the last-rename-wins boundary of concurrent instances. When the state
   * directory is a symbolic link, no claim is recorded, so the limit holds within this process only and another
   * process can give the same notice again.
   */
  notice(): Promise<string | null>;
  /**
   * Says the notice will not be read, as in quiet or JSON mode: a check that has not settled yet claims nothing, so a
   * later run can give the notice; a claim already made stands. Every later `notice()` call resolves `null`. Optional:
   * `runAction` calls it when present.
   */
  discard?(): void;
}

const DEFAULT_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 1_500;
const DEFAULT_REGISTRY = "https://registry.npmjs.org";
/** A dist-tags document is a few hundred bytes; a larger body is treated as garbage. */
const MAX_BODY_BYTES = 64 * 1024;

const NO_NOTICE: UpdateCheck = Object.freeze({ notice: () => Promise.resolve(null), discard: () => undefined });

/** When a handle in this process last claimed the notice, per state directory, before the cache records it. */
const claimedAt = new Map<string, number>();

/** Set means present and not empty. */
function isSet(env: Readonly<Record<string, string | undefined>>, name: string): boolean {
  const value = env[name];
  return typeof value === "string" && value !== "";
}

/** `<APP>_NO_UPDATE_CHECK`: the app name upper-cased with `-` and `.` replaced by `_`. */
export function updateCheckOptOutVariable(appName: string): string {
  return `${appName.toUpperCase().replace(/[-.]/g, "_")}_NO_UPDATE_CHECK`;
}

function validDuration(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function httpsRegistry(value: string | undefined): string | undefined {
  if (value === undefined || value === "") {
    return undefined;
  }
  try {
    return new URL(value).protocol === "https:" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** `<registry>/-/package/<name>/dist-tags`, with a scoped name sent as `@scope%2Fname`; null for an unusable URL. */
function distTagsUrl(registry: string, name: string): string | null {
  let base: URL;
  try {
    base = new URL(registry);
  } catch {
    return null;
  }
  if (base.protocol !== "https:" && base.protocol !== "http:") {
    return null;
  }
  const encoded = name.startsWith("@") ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name);
  const path = base.pathname.replace(/\/+$/, "");
  return `${base.origin}${path}/-/package/${encoded}/dist-tags`;
}

function noticeFor(entry: CacheEntry, current: ParsedVersion, currentText: string, name: string): string | null {
  if ("error" in entry) {
    return null;
  }
  const latest = parseVersion(entry.latest);
  if (!latest || latest.prerelease.length > 0 || compareParsedVersions(latest, current) <= 0) {
    return null;
  }
  const packageArg = /^[A-Za-z0-9@._/-]+$/.test(name) ? name : `'${name.replaceAll("'", "'\\''")}'`;
  return `Update available: ${currentText} → ${entry.latest} (npm i -g ${packageArg})`;
}

/** True when `time` is not in the future and less than `intervalMs` ago; a time in the future counts as stale. */
function isRecent(time: number, now: number, intervalMs: number): boolean {
  return time <= now && now - time < intervalMs;
}

function abortRejection(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("aborted"));
      return;
    }
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
}

/**
 * Starts cancelling a body the check does not read, without waiting: a stream whose cancel never settles (or throws)
 * must not hold the result.
 */
function discard(cancel: () => unknown): void {
  try {
    const pending = cancel();
    if (pending && typeof (pending as Promise<unknown>).then === "function") {
      (pending as Promise<unknown>).then(undefined, () => undefined);
    }
  } catch {
    // Nothing to release; the request is aborted in any case.
  }
}

/** Reads at most MAX_BODY_BYTES of the body; a larger body is an error. */
async function readBody(response: UpdateCheckResponse): Promise<string> {
  const body = response.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        discard(() => reader.cancel());
        throw new Error("response body too large");
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  const text = await response.text();
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) {
    throw new Error("response body too large");
  }
  return text;
}

/** `latest` from the dist-tags document, or null for anything else. */
function latestFrom(text: string): string | null {
  const document: unknown = JSON.parse(text);
  if (typeof document !== "object" || document === null || Array.isArray(document)) {
    return null;
  }
  const latest = Object.prototype.hasOwnProperty.call(document, "latest")
    ? (document as Record<string, unknown>).latest
    : undefined;
  return typeof latest === "string" && parseVersion(latest) ? latest : null;
}

interface RequestPlan {
  url: string;
  fetch: UpdateCheckFetch;
  now: () => number;
  remainingMs: () => number;
}

/** One registry request, bounded by the remaining timeout even when `fetch` ignores its signal. */
async function requestLatest(plan: RequestPlan, remainingMs = plan.remainingMs()): Promise<CacheEntry> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(0, remainingMs));
  const aborted = abortRejection(controller.signal);
  aborted.catch(() => undefined);
  try {
    const response = await Promise.race([
      plan.fetch(plan.url, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      }),
      aborted,
    ]);
    if (response.status !== 200) {
      discard(() => response.body?.cancel?.());
      return { checkedAt: plan.now(), error: true };
    }
    const latest = latestFrom(await Promise.race([readBody(response), aborted]));
    return latest === null ? { checkedAt: plan.now(), error: true } : { checkedAt: plan.now(), latest };
  } catch {
    return { checkedAt: plan.now(), error: true };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

interface CheckPlan extends RequestPlan {
  name: string;
  current: ParsedVersion;
  currentText: string;
  stateDir: string;
  intervalMs: number;
}

interface CheckResult {
  notice: string | null;
  /** The entry the notice came from, to record its claim; null when there is no notice. */
  entry: LatestEntry | null;
  /** The delivery times (`notifiedAt`) the check's cache reads showed; weighed with the settle-time clock. */
  seen: number[];
  /** Set when the state directory is a link: its cache is neither read nor written, so the claim is not recorded. */
  skipsCache?: true;
}

function resultFor(plan: CheckPlan, entry: CacheEntry, seen: Array<CacheEntry | null>): CheckResult {
  const notice = noticeFor(entry, plan.current, plan.currentText, plan.name);
  const times = seen.flatMap((item) => (item?.notifiedAt === undefined ? [] : [item.notifiedAt]));
  return { notice, entry: notice !== null && "latest" in entry ? entry : null, seen: times };
}

/** Settles as soon as the entry and the claim read are known; the refresh write continues in the background. */
async function runCheck(plan: CheckPlan): Promise<CheckResult> {
  const file = join(plan.stateDir, UPDATE_CHECK_FILE);
  // Checked once, before any read. A cache write reads the file first, so none is queued for a linked directory either.
  if (await isLinkedDirectory(plan.stateDir)) {
    // No cache could keep an answer that comes after the deadline, so no request starts once it has passed.
    // One clock reading decides this and bounds the request.
    const remainingMs = plan.remainingMs();
    if (!(remainingMs > 0)) return { notice: null, entry: null, seen: [], skipsCache: true };
    return { ...resultFor(plan, await requestLatest(plan, remainingMs), []), skipsCache: true };
  }
  const cached = await readCache(file);
  const now = plan.now();
  if (cached && isRecent(cached.checkedAt, now, plan.intervalMs)) {
    // The claim read is this read.
    return resultFor(plan, cached, [cached]);
  }
  const fetched = await requestLatest(plan);
  // The last delivery carries over to the new entry, an error entry too, so a refresh does not give a second notice
  // within the interval; the write also keeps a later delivery another run recorded during the request.
  const entry: CacheEntry = cached?.notifiedAt === undefined ? fetched : { ...fetched, notifiedAt: cached.notifiedAt };
  // Queued now, whatever the claim decides, so the registry's answer is cached even when the claim read stalls.
  void writeCacheQuietly(plan.stateDir, entry, plan.now);
  // The claim read: a delivery another run recorded during the request. The result counts only when this read, too,
  // finishes before the timeout.
  const shared = await readCache(file);
  return resultFor(plan, entry, [entry, shared]);
}

function monotonicNow(): number {
  return performance.now();
}

/** The request plan, or null when a skip rule (D10) applies or an option cannot be used. */
function planCheck(options: UpdateCheckOptions): CheckPlan | null {
  const { name, currentVersion, appName } = options;
  const env = options.env ?? process.env;
  const terminal = options.terminal ?? {};
  const current = parseVersion(currentVersion);
  if (!current || typeof name !== "string" || name === "" || typeof appName !== "string") {
    return null;
  }
  if (terminal.json === true) {
    return null;
  }
  if (isSet(env, "CI") || isSet(env, "NO_UPDATE_NOTIFIER") || isSet(env, updateCheckOptOutVariable(appName))) {
    return null;
  }
  const state = resolveTerminal({
    env,
    ...("stdin" in terminal ? { stdin: terminal.stdin } : {}),
    ...("stdout" in terminal ? { stdout: terminal.stdout } : {}),
    ...("stderr" in terminal ? { stderr: terminal.stderr } : {}),
  });
  if (!state.interactive) {
    return null;
  }
  const fetchFn = options.fetch ?? (globalThis.fetch as unknown as UpdateCheckFetch | undefined);
  if (typeof fetchFn !== "function") {
    return null;
  }
  const registry =
    options.registryUrl ??
    httpsRegistry(env.npm_config_registry) ??
    httpsRegistry(env.NPM_CONFIG_REGISTRY) ??
    DEFAULT_REGISTRY;
  const url = distTagsUrl(registry, name);
  if (url === null) {
    return null;
  }
  // Only the state directory: the config and cache directories may need a home directory this check never uses.
  const stateDir = appDirResolver(appName, { env })("state");
  const now = options.now ?? Date.now;
  // The timeout runs on the injected clock when one is given, else on the monotonic clock, so a wall-clock jump
  // cannot stretch it; `now` still stamps the cache.
  const elapsedClock = options.now ?? monotonicNow;
  const timeoutMs = validDuration(options.timeoutMs, DEFAULT_TIMEOUT_MS);
  const deadline = elapsedClock() + timeoutMs;
  return {
    url,
    fetch: fetchFn,
    now,
    remainingMs: () => deadline - elapsedClock(),
    name,
    current,
    currentText: currentVersion,
    stateDir,
    intervalMs: validDuration(options.intervalMs, DEFAULT_INTERVAL_MS),
  };
}

/**
 * Starts a cached, non-blocking check of the npm registry's `latest` dist-tag for `name` (D10). It never throws.
 *
 * Skipped (no request, no cache access, `notice()` resolves `null`) in JSON mode (`terminal.json`), when the terminal
 * is not interactive per `resolveTerminal`, when `CI`, `NO_UPDATE_NOTIFIER` or `<APP>_NO_UPDATE_CHECK` is set to a
 * non-empty value, and when `currentVersion` is outside the version grammar. A cached result younger than
 * `intervalMs` is used without a request, and a notice is given at most once per `intervalMs` (claimed when the check
 * settles; two processes whose claim reads both come before either claim is written may both give it; see `notice()`).
 * A state directory that is a symbolic link is neither read nor written: a later run asks the registry again,
 * and the notice can repeat between processes.
 * Otherwise it sends `GET <registry>/-/package/<name>/dist-tags` with `Accept: application/json` and stores `{ checkedAt, latest }`, or `{ checkedAt, error: true }` for a network error,
 * a status other than 200, a body that is not JSON or has no valid `latest`, or a timeout, in
 * `<state>/update-check.json`, written atomically. A notice is given only when `latest` is a release greater than
 * `currentVersion`. The result is known as soon as the registry answers; cache writes finish in the background.
 */
export function startUpdateCheck(options: UpdateCheckOptions): UpdateCheck {
  let plan: CheckPlan | null;
  try {
    plan = planCheck(options);
  } catch {
    plan = null;
  }
  if (plan === null) {
    return NO_NOTICE;
  }

  const checkPlan = plan;
  const dir = checkPlan.stateDir;
  // "pending" until the check settles or its deadline passes, whichever comes first; the outcome never changes after.
  let outcome: "pending" | "ready" | "expired" = "pending";
  // The notice this handle claimed when the check settled, and when, until the first notice() call takes it.
  let claimed: string | null = null;
  let claimedTime = 0;
  // Set by discard(): no notice will be read, so none is claimed.
  let discarded = false;
  const remaining = (): number => {
    try {
      return checkPlan.remainingMs();
    } catch {
      return 0;
    }
  };
  const clock = (): number | undefined => {
    try {
      const time = checkPlan.now();
      return Number.isFinite(time) ? time : undefined;
    } catch {
      return undefined;
    }
  };

  // The claim, decided once when an on-time check settles, on the settle-time clock: the notice is claimed unless a
  // delivery within the interval is known (from the check's cache reads, or a claim by another handle of this app in
  // this process). A clock that cannot tell the time cannot show the interval has passed: no claim.
  const claim = (checked: CheckResult): number | undefined => {
    if (discarded || checked.notice === null || checked.entry === null) {
      return undefined;
    }
    const at = clock();
    if (at === undefined) {
      return undefined;
    }
    const previous = claimedAt.get(dir);
    const known = previous === undefined ? checked.seen : [...checked.seen, previous];
    if (known.some((time) => isRecent(time, at, checkPlan.intervalMs))) {
      return undefined;
    }
    claimedAt.set(dir, at);
    claimed = checked.notice;
    claimedTime = at;
    // The only I/O after the check settles: the claim's record, in the background, behind this run's refresh write.
    if (!checked.skipsCache) void recordDeliveryQuietly(dir, checked.entry, at, checkPlan.now);
    return at;
  };

  const result = runCheck(checkPlan)
    .catch((): CheckResult | null => null)
    .then((checked) => {
      if (outcome === "pending") {
        if (remaining() >= 0) {
          outcome = "ready";
          if (checked !== null) {
            claim(checked);
          }
        } else {
          outcome = "expired";
        }
      }
    });

  // The claimed notice, to the first call only. A claim that is `intervalMs` old or more (or a clock that cannot tell;
  // with a zero interval no claim ages out) is dropped: another run may have claimed the next interval's notice by then. Reading the clock is no file access.
  const take = (): string | null => {
    const notice = claimed;
    claimed = null;
    if (notice === null) {
      return null;
    }
    const at = clock();
    if (at === undefined) {
      return null;
    }
    // With a zero interval nothing is held back, so a claim never ages out.
    return checkPlan.intervalMs === 0 || isRecent(claimedTime, at, checkPlan.intervalMs) ? notice : null;
  };

  return {
    notice() {
      if (outcome !== "pending") {
        return Promise.resolve(take());
      }
      const left = remaining();
      if (!(left > 0)) {
        outcome = "expired";
        return Promise.resolve(null);
      }
      return new Promise<string | null>((resolve) => {
        const timer = setTimeout(() => {
          if (outcome === "pending") {
            outcome = "expired";
          }
          resolve(take());
        }, left);
        void result.then(() => {
          clearTimeout(timer);
          resolve(take());
        });
      });
    },
    discard() {
      discarded = true;
      claimed = null;
    },
  };
}
