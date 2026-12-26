export async function measureNetwork(
  run: (started: () => () => void) => void | Promise<void>,
  quietMs: number,
  timeoutMs: number,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  let lastActivity = performance.now();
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
        const remaining = quietMs - (now - lastActivity);
        if (remaining <= 0) return resolve();
        quietTimer = setTimeout(check, Math.ceil(remaining));
      };

      const started = () => {
        pending++;
        lastActivity = performance.now();
        clearTimeout(quietTimer);
        let finished = false;
        return () => {
          if (finished) return;
          finished = true;
          pending--;
          // An answer can cause the next request, so quiet starts over here.
          lastActivity = performance.now();
          check();
        };
      };

      deadlineTimer = setTimeout(timeout, timeoutMs);
      Promise.resolve(run(started)).then(() => {
        flowFinished = true;
        // The flow's last step can still cause a request, so quiet starts here.
        lastActivity = performance.now();
        check();
      }, reject);
    });
  } finally {
    stopped = true;
    clearTimeout(quietTimer);
    clearTimeout(deadlineTimer);
  }
}
