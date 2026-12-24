// Below the ports the system gives to whoever asks for any, or a suite beside this one would be given ours in the moment
// between trying it and using it. Each process starts in a place of its own.
let next = 18_000 + (process.pid % 1_400) * 10;

/** A port of this machine that nobody listens on, for a program that has to be told one. */
export function freePort(): number {
  for (;;) {
    const port = next++;
    try {
      Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } }).stop(true);
      return port;
    } catch (e) {
      if ((e as { code?: string }).code !== "EADDRINUSE") throw e;
    }
  }
}
