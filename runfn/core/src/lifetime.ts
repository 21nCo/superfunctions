import { RunFnError } from "./errors.js";

const DEFAULT_LEASE_MS = 5 * 60_000;
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function normalizeLifetime(
  { lifetime = "lease", maxLifeMs, leaseMs }: { lifetime?: unknown; maxLifeMs?: unknown; leaseMs?: unknown },
  limits: { maxLifeMs: number },
  capabilities: { renew?: boolean; persistent?: boolean },
): { lifetime: "lease" | "persistent"; maxLifeMs: number; leaseMs?: number } {
  if (!positiveInteger(maxLifeMs) || !positiveInteger(limits.maxLifeMs)) {
    throw new RunFnError("INVALID_INPUT");
  }
  if (lifetime !== "lease" && lifetime !== "persistent") throw new RunFnError("INVALID_INPUT");
  if (leaseMs !== undefined && (lifetime === "persistent" || !positiveInteger(leaseMs))) {
    throw new RunFnError("INVALID_INPUT");
  }
  if (maxLifeMs > limits.maxLifeMs) throw new RunFnError("UNSUPPORTED");

  if (lifetime === "persistent") {
    if (capabilities.persistent !== true) throw new RunFnError("UNSUPPORTED");
    return { lifetime, maxLifeMs };
  }
  const duration = Math.min(leaseMs ?? DEFAULT_LEASE_MS, maxLifeMs);
  if (duration < maxLifeMs && capabilities.renew !== true) throw new RunFnError("UNSUPPORTED");
  return { lifetime, maxLifeMs, leaseMs: duration };
}

export function maintainLease({
  expiresAt,
  leaseExpiresAt,
  leaseMs,
  renew,
  now = Date.now,
}: {
  expiresAt: number;
  leaseExpiresAt: number;
  leaseMs: number;
  renew: (through: number) => Promise<number>;
  now?: () => number;
}): { readonly leaseExpiresAt: number; lost: AbortSignal; refresh(confirmed: number): void; close(): void } {
  const lost = new AbortController();
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const interval = Math.max(1, Math.floor(leaseMs / 3));
  const nextRenewal = () => leaseExpiresAt < expiresAt ? leaseExpiresAt - leaseMs + interval : Infinity;
  let renewAt = nextRenewal();
  let renewing = false;

  function refresh(confirmed: number) {
    if (closed || !positiveInteger(confirmed) || confirmed > expiresAt || confirmed <= leaseExpiresAt) return;
    leaseExpiresAt = confirmed;
    if (!renewing) renewAt = nextRenewal();
    schedule(now());
  }

  function close() {
    closed = true;
    clearTimeout(timer);
    timer = undefined;
  }

  function expire() {
    close();
    lost.abort(new RunFnError("MACHINE_LOST"));
  }

  function schedule(currentTime: number) {
    clearTimeout(timer);
    const delay = Math.min(renewAt, leaseExpiresAt) - currentTime;
    timer = setTimeout(wake, Math.max(1, Math.min(delay, MAX_TIMER_DELAY_MS)));
    timer.unref?.();
  }

  function wake() {
    if (closed) return;
    const currentTime = now();
    if (currentTime >= leaseExpiresAt) {
      expire();
    } else if (currentTime >= renewAt) {
      // Keep watching the last confirmed expiry while the provider call is pending.
      renewAt = Infinity;
      schedule(currentTime);
      void attemptRenewal(currentTime);
    } else {
      schedule(currentTime);
    }
  }

  async function attemptRenewal(startedAt: number) {
    const previous = leaseExpiresAt;
    renewing = true;
    let confirmed: number | undefined;
    try {
      confirmed = await renew(Math.min(startedAt + leaseMs, expiresAt));
    } catch {
      // Retry while the last confirmed lease is still valid.
    }
    renewing = false;
    if (closed) return;
    const currentTime = now();
    if (currentTime >= leaseExpiresAt) {
      expire();
      return;
    }

    // A reply to a request sent before a refresh cannot shorten that refreshed lease.
    const actual = positiveInteger(confirmed) && confirmed <= expiresAt &&
      (previous === leaseExpiresAt || confirmed >= leaseExpiresAt) ? confirmed : leaseExpiresAt;
    const extended = actual > leaseExpiresAt;
    leaseExpiresAt = actual;
    if (currentTime >= leaseExpiresAt) {
      expire();
      return;
    }

    if (leaseExpiresAt < expiresAt) {
      const remaining = leaseExpiresAt - currentTime;
      renewAt = extended
        ? startedAt + Math.min(interval, Math.max(1, Math.floor((leaseExpiresAt - startedAt) / 3)))
        : currentTime + Math.max(1, Math.min(interval, Math.floor(remaining / 2)));
    }
    schedule(currentTime);
  }

  const currentTime = now();
  if (!positiveInteger(expiresAt) || !positiveInteger(leaseExpiresAt) || !positiveInteger(leaseMs) ||
    leaseExpiresAt > expiresAt || currentTime >= leaseExpiresAt) {
    expire();
  } else {
    schedule(currentTime);
  }
  return { get leaseExpiresAt() { return leaseExpiresAt; }, lost: lost.signal, refresh, close };
}
