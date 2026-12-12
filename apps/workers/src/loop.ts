/**
 * Runs `task` repeatedly until `signal` aborts. When a pass reports a full batch the next pass starts
 * straight away; otherwise it waits `idleMs`. Errors are logged and retried after the wait.
 */
export async function runLoop(name: string, task: () => Promise<{ busy: boolean }>, idleMs: number, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    let busy = false;
    try {
      busy = (await task()).busy;
    } catch (e) {
      console.error(`[${name}] pass failed`, e);
    }
    if (!busy && !signal.aborted) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, idleMs);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(t);
            resolve();
          },
          { once: true },
        );
      });
    }
  }
}
