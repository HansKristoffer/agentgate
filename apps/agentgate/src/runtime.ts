import { setTimeout as delay } from "node:timers/promises";
import { anySignal } from "hanzio";

export const MAX_BODY = 16 * 1024 * 1024;
// Model requests resend the whole conversation, screenshots included, so they get far more room than control traffic.
export const MAX_PROXY_BODY = 128 * 1024 * 1024;
export class BodyTooLarge extends Error {}
export class Unavailable extends Error {}
/** An error whose message we wrote from values that cannot hold a secret, so it may be shown to the user. */
export class Shown extends Error {}
/** A provider answered with a non-2xx status; the message names only that status. */
export class Refused extends Shown {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** Why a provider call failed, in words safe for status and the app: never the text of an error we did not write. */
export function failureReason(error: unknown): string {
  if (error instanceof Shown) return error.message;
  if (error instanceof Unavailable) return error.message;
  if (!(error instanceof Error)) return "unexpected error";
  if (error.name === "TimeoutError" || error.name === "AbortError") return "timed out";
  if (error instanceof SyntaxError) return "unreadable response";
  if (error instanceof BodyTooLarge) return "response too large";
  if (error instanceof TypeError) return "network error";
  return "unexpected error";
}
export const sleep = (ms: number, signal?: AbortSignal) => delay(Math.max(0, ms), undefined, { signal });

export async function readBody(
  body: ReadableStream<Uint8Array> | null,
  limit = MAX_BODY,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const abort = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new BodyTooLarge(`request exceeds ${Math.round(limit / 1024 / 1024)} MiB`);
      chunks.push(value);
    }
    const out = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  } catch (e) {
    await reader.cancel(e).catch(() => {});
    throw e;
  } finally {
    signal?.removeEventListener("abort", abort);
    reader.releaseLock();
  }
}

/** A body as text, capped and read under `signal`. */
export async function readText(body: ReadableStream<Uint8Array> | null, maxBytes: number, signal?: AbortSignal) {
  return new TextDecoder().decode(await readBody(body, maxBytes, signal));
}
/** A body parsed as JSON, capped and read under `signal`. */
export async function readJson(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<unknown> {
  return JSON.parse(await readText(body, maxBytes, signal));
}

/**
 * JSON from an endpoint that answers 2xx with it. `timeoutMs` covers the headers and the body together; without it the
 * caller's `signal` bounds the whole call (several pages share one), and headers still get 30 s. The body is capped,
 * and a refused response is cancelled unread and thrown as `refused(status)`, so its text (which may echo a token)
 * never reaches an error. Network errors pass through unwrapped for the caller to word.
 */
export async function fetchJson(
  url: string,
  refused: (status: number) => string,
  {
    signal,
    timeoutMs,
    maxBytes = 256 * 1024,
    ...init
  }: Omit<RequestInit, "signal"> & { signal?: AbortSignal; timeoutMs?: number; maxBytes?: number } = {},
): Promise<unknown> {
  // One clock for the whole call, started before the request: fetchHeaders' own timer bounds the headers, this the body.
  const deadline = timeoutMs === undefined ? signal : anySignal(signal, AbortSignal.timeout(timeoutMs));
  const res = await fetchHeaders(url, { ...init, signal }, timeoutMs);
  if (!res.ok) {
    await res.body?.cancel();
    throw new Refused(refused(res.status), res.status);
  }
  return readJson(res.body, maxBytes, deadline);
}

/** Whether `url` names this machine, whichever machine asks. */
export const isLoopback = (url: string | undefined) =>
  ["localhost", "127.0.0.1", "[::1]"].includes(URL.parse(url ?? "")?.hostname ?? "");

/** Stop waiting for headers while allowing an established response stream to continue. */
export async function fetchHeaders(
  url: string | URL | Request,
  init: RequestInit = {},
  timeout = 30_000,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Unavailable("upstream response timeout")), timeout);
  const signal = anySignal(init.signal ?? undefined, controller.signal);
  try {
    return await fetch(url, { ...init, signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Backpressure and a per-chunk deadline, with cancellation propagated to the upstream. */
interface StreamHooks {
  chunk?: (bytes: Uint8Array) => void;
  end?: (reason: "eof" | "idle-timeout" | "upstream-error" | "cancelled") => void;
}
export function streamBody(
  body: ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
  idle = 5 * 60_000,
  hooks: StreamHooks = {},
): ReadableStream<Uint8Array> | null {
  // A hook that throws must not break the stream it reports on.
  const notify = (reason: Parameters<NonNullable<StreamHooks["end"]>>[0]) => {
    try {
      hooks.end?.(reason);
    } catch {
      // Ignored on purpose, see above.
    }
  };
  if (!body) {
    notify("eof");
    return null;
  }
  const reader = body.getReader();
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let target: ReadableStreamDefaultController<Uint8Array>;
  const clean = () => {
    finished = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  };
  const fail = (reason: unknown, outcome: "idle-timeout" | "upstream-error" | "cancelled" = "upstream-error") => {
    if (finished) return;
    clean();
    notify(outcome);
    void reader
      .cancel(reason)
      .catch(() => {})
      .finally(() => {
        try {
          reader.releaseLock();
        } catch {
          // The lock stays taken while a read is still pending; the stream has failed either way.
        }
      });
    target.error(reason);
  };
  const abort = () => fail(signal.reason, "cancelled");
  return new ReadableStream({
    start(controller) {
      target = controller;
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    },
    async pull(controller) {
      if (finished) return;
      timer = setTimeout(() => fail(new Unavailable("upstream stream idle timeout"), "idle-timeout"), idle);
      try {
        const { done, value } = await reader.read();
        clearTimeout(timer);
        if (finished) return;
        if (done) {
          clean();
          reader.releaseLock();
          notify("eof");
          controller.close();
        } else {
          try {
            hooks.chunk?.(value);
          } catch {
            // A hook that throws must not break the stream, as in `notify`.
          }
          controller.enqueue(value);
        }
      } catch (e) {
        fail(e);
      }
    },
    async cancel(reason) {
      if (finished) return;
      clean();
      notify("cancelled");
      await reader.cancel(reason).catch(() => {});
      reader.releaseLock();
    },
  });
}

/** Stop a process spawned with `detached: true` together with what it started: a helper such as ssh, or a server a
 * script put in the background, keeps the output pipes open after the process itself is gone. */
export function killGroup(child: { pid: number; kill(signal?: number | NodeJS.Signals): void }) {
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

/** A finished child process. `ok` is false after a deadline kill even when the process itself exited 0. */
interface ProcessResult {
  ok: boolean;
  code: number | null;
  out: string;
  err: string;
  timedOut: boolean;
}
/** More output on one stream than `maxOutput` allows; the caller words it. */
export class OutputTooLarge extends Error {
  constructor(readonly stream: "stdout" | "stderr") {
    super(`the command's ${stream} exceeds its limit`);
  }
}

export interface ProcessOptions {
  /** Every caller picks its own deadline: a Keychain read, a clone and an installer need very different ones. */
  timeoutMs: number;
  cwd?: string;
  /** Merged over this process's environment. */
  env?: Record<string, string>;
  /** stdin; without it stdin is closed, never inherited. Secrets go here rather than in argv. */
  input?: string | Uint8Array;
  /** A browser login prints the URL to open on stderr, then waits for the user before it exits. */
  onStderr?: (chunk: string) => void;
  /** Aborting kills the process and rejects with the signal's reason. */
  signal?: AbortSignal;
  /** The most bytes each of stdout and stderr may hold; past it the process is killed and the run rejects with
   * `OutputTooLarge`. No cap without it. */
  maxOutput?: number;
  /** Its own process group, so a deadline or abort also kills what it started (git's ssh, npm's children). Only for
   * processes without the terminal: a detached child cannot read it and never sees the user's Ctrl-C. */
  detached?: boolean;
}

/** Runs a command to completion and returns its raw output. The process must already be found: `Bun.spawn` throws for
 * a missing one. This function's own errors never carry argv, input or output. */
export async function runProcess(argv: string[], o: ProcessOptions): Promise<ProcessResult> {
  o.signal?.throwIfAborted();
  const child = Bun.spawn(argv, {
    cwd: o.cwd,
    env: o.env && { ...process.env, ...o.env },
    stdin: typeof o.input === "string" ? new TextEncoder().encode(o.input) : (o.input ?? "ignore"),
    stdout: "pipe",
    stderr: "pipe",
    detached: o.detached,
  });
  let failure: unknown;
  let timedOut = false;
  let grace: ReturnType<typeof setTimeout> | undefined;
  let giveUp!: () => void;
  const gaveUp = new Promise<undefined>((resolve) => (giveUp = () => resolve(undefined)));
  const kill = () => {
    if (grace) return;
    if (o.detached) killGroup(child);
    else child.kill("SIGKILL");
    // A helper that left the group can hold the pipes open forever: stop waiting for them a second after the kill.
    grace = setTimeout(giveUp, 1000);
  };
  const timer = setTimeout(() => {
    timedOut = true;
    kill();
  }, o.timeoutMs);
  const abort = () => {
    failure ??= o.signal!.reason;
    kill();
  };
  o.signal?.addEventListener("abort", abort, { once: true });
  const readers = [child.stdout.getReader(), child.stderr.getReader()] as const;
  const read = async (reader: (typeof readers)[number], stream: OutputTooLarge["stream"]) => {
    const chunks: Uint8Array[] = [];
    const decoder = stream === "stderr" && o.onStderr ? new TextDecoder() : undefined;
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks).toString();
      size += value.byteLength;
      if (o.maxOutput !== undefined && size > o.maxOutput) {
        failure ??= new OutputTooLarge(stream);
        kill();
        return "";
      }
      if (decoder) o.onStderr!(decoder.decode(value, { stream: true }));
      chunks.push(value);
    }
  };
  try {
    const finished = await Promise.race([
      Promise.all([read(readers[0], "stdout"), read(readers[1], "stderr"), child.exited]),
      gaveUp,
    ]);
    if (failure !== undefined) throw failure;
    const [out, err, code] = finished ?? ["", "", null];
    return { ok: code === 0 && !timedOut, code, out, err, timedOut };
  } catch (e) {
    kill();
    throw e;
  } finally {
    clearTimeout(timer);
    clearTimeout(grace);
    o.signal?.removeEventListener("abort", abort);
    for (const reader of readers) void reader.cancel().catch(() => {});
  }
}

/** A macOS Keychain password, trimmed, or undefined when there is none or `security` gives no answer in time. */
export async function keychainPassword(service: string, o: { account?: string; timeoutMs: number }) {
  const account = o.account === undefined ? [] : ["-a", o.account];
  const r = await runProcess(["security", "find-generic-password", "-s", service, ...account, "-w"], {
    timeoutMs: o.timeoutMs,
  }).catch(() => undefined);
  return r?.ok ? r.out.trim() : undefined;
}

/** The last lines of a command's output, fit for an error message: ANSI escapes removed, lines trimmed and blank ones
 * dropped, joined with "; ", anything shaped like a GitHub token or a URL's credentials taken out, then capped. */
export function outputLine(text: string, { cap = 300, lines = 1 } = {}) {
  return text
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-lines)
    .join("; ")
    .replace(/\b(?:gh[a-z]_|github_pat_)\w+/g, "[redacted]")
    .replace(/:\/\/[^/\s@]*@/g, "://")
    .slice(0, cap);
}

export const sha256Hex = (data: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex");

export function serialTask(task: () => Promise<unknown>): () => Promise<void> {
  let running: Promise<void> | undefined;
  let again = false;
  return () => {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          again = false;
          // Wrapped, so a task that throws before its first await still yields here before `finally` clears `running`.
          await (async () => task())();
        } while (again);
      } finally {
        // In the same step as the last check of `again`: a promise's .finally() runs later, and a call in between
        // would set `again` on a loop that has already stopped.
        running = undefined;
      }
    })();
    return running;
  };
}
