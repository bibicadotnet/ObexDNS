/**
 * @file throttledWarn.ts
 * @description console.warn with a ceiling per time window, so a recurring problem (upstream down, clients
 * dropping, an attack) cannot flood the log. No `node:*` imports: also used by the Workers build.
 */

/**
 * @param prefix - Written in front of every line, e.g. "[Upstream]".
 * @param limit - Lines allowed per window.
 * @param windowMs - Window length in milliseconds.
 * @returns The logging function. The number of dropped lines is reported with the first line of a later window.
 */
export function createThrottledWarn(prefix: string, limit = 5, windowMs = 10_000): (message: string) => void {
  let windowStart = 0;
  let written = 0;
  let suppressed = 0;
  return (message: string) => {
    const now = Date.now();
    if (now - windowStart >= windowMs) {
      if (suppressed > 0) console.warn(`${prefix} ${suppressed} similar warnings suppressed`);
      windowStart = now;
      written = 0;
      suppressed = 0;
    }
    if (written >= limit) {
      suppressed++;
      return;
    }
    written++;
    console.warn(`${prefix} ${message}`);
  };
}
