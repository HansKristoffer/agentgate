/** Polls `fn` until it gives a truthy value and returns it. Gives up before bun's 5 second test timeout, so a stuck
 * wait fails naming what it waited for instead of hanging silently. */
export async function until<T>(
  fn: () => T | undefined | null | false | Promise<T | undefined | null | false>,
  what: string | (() => string),
  ms = 4_000,
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${typeof what === "string" ? what : what()}`);
    await Bun.sleep(5);
  }
}
