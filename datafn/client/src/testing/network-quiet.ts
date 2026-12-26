export async function measureNetwork(
  run: (started: () => () => void) => void | Promise<void>,
  quietMs: number,
  timeoutMs: number,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  let lastStart = performance.now();
  let pending = 0;
  let flowFinished = false;
  let stopped = false;
  let quietTimer: ReturnType<typeof setTimeout> | undefined;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = () => reject(new Error(`Network did not go quiet within ${timeoutMs} ms.`));
      const check = () => {
        clearTimeout(quietTimer);
        if (stopped || !flowFinished || pending !== 0) return;
        const now = performance.now();
        if (now >= deadline) return timeout();
        const remaining = quietMs - (now - lastStart);
        if (remaining <= 0) return resolve();
        quietTimer = setTimeout(check, Math.ceil(remaining));
      };

      const started = () => {
        pending++;
        lastStart = performance.now();
        clearTimeout(quietTimer);
        return () => {
          pending--;
          check();
        };
      };

      deadlineTimer = setTimeout(timeout, timeoutMs);
      Promise.resolve(run(started)).then(() => {
        flowFinished = true;
        check();
      }, reject);
    });
  } finally {
    stopped = true;
    clearTimeout(quietTimer);
    clearTimeout(deadlineTimer);
  }
}
