import { expect, test } from "bun:test";
import { retryAfterMs } from "../src/llm/policy.ts";
import {
  BodyTooLarge,
  OutputTooLarge,
  fetchHeaders,
  outputLine,
  readBody,
  runProcess,
  serialTask,
  streamBody,
} from "../src/runtime.ts";

test("a missing or unreadable Retry-After waits two seconds, and a readable one is kept", () => {
  for (const value of [undefined, "garbage"])
    expect(retryAfterMs(new Headers(value === undefined ? {} : { "retry-after": value }))).toBe(2000);
  expect(retryAfterMs(new Headers({ "retry-after": "0" }))).toBe(0);
});

test("stream idle deadlines cancel the upstream, while active streams continue", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true;
    },
  });
  const stream = streamBody(body, new AbortController().signal, 10)!;
  await expect(stream.getReader().read()).rejects.toThrow("idle timeout");
  expect(cancelled).toBe(true);
  const active = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode("streamed"));
      c.close();
    },
  });
  expect(await new Response(streamBody(active, new AbortController().signal, 10)).text()).toBe("streamed");
});

test("aborted and oversized request bodies cancel and release their readers", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new Uint8Array(20));
    },
    cancel() {
      cancelled = true;
    },
  });
  await expect(readBody(body, 10)).rejects.toBeInstanceOf(BodyTooLarge);
  expect(cancelled).toBe(true);
  expect(body.locked).toBe(false);
  const aborted = new AbortController();
  aborted.abort();
  const another = new ReadableStream<Uint8Array>();
  await expect(readBody(another, 10, aborted.signal)).rejects.toThrow();
  expect(another.locked).toBe(false);
});

test("missing response headers meet a deadline", async () => {
  const upstream = Bun.serve({
    port: 0,
    fetch: () => new Promise<Response>(() => {}),
  });
  try {
    await expect(fetchHeaders(`http://127.0.0.1:${upstream.port}`, {}, 10)).rejects.toThrow("timeout");
  } finally {
    upstream.stop(true);
  }
});

test("background task invocations coalesce without overlapping work", async () => {
  let active = 0,
    max = 0,
    runs = 0;
  const task = serialTask(async () => {
    max = Math.max(max, ++active);
    runs++;
    await Promise.resolve();
    active--;
  });
  await Promise.all(Array.from({ length: 10 }, () => task()));
  expect(max).toBe(1);
  expect(runs).toBe(2);
});

test("a background task call that arrives while the last run is finishing is not lost", async () => {
  // The call lands a few microtasks after the run's body ends; some count of hops hits the moment between the loop's
  // last check and the task being marked idle.
  for (let hops = 0; hops < 10; hops++) {
    let runs = 0;
    let late: Promise<void> | undefined;
    const task = serialTask(async () => {
      if (++runs > 1) return;
      let wait = Promise.resolve();
      for (let i = 0; i < hops; i++) wait = wait.then(() => {});
      late = wait.then(() => task());
    });
    await task();
    await late;
    expect(runs).toBe(2);
  }
});

test("a browser login reports its address while waiting and stops on cancellation", async () => {
  const cancel = new AbortController();
  let printed = "";
  const login = runProcess([process.execPath, "-e", 'console.error("ready"); setInterval(() => {}, 1000);'], {
    timeoutMs: 2000,
    detached: true,
    signal: cancel.signal,
    onStderr(chunk) {
      printed += chunk;
      if (printed.includes("ready")) cancel.abort(new Error("login cancelled"));
    },
  });
  await expect(login).rejects.toThrow("login cancelled");
});

test("child processes meet their output cap, deadline and abort, even when a grandchild holds the pipes", async () => {
  const bun = (code: string) => [process.execPath, "-e", code];
  // Exits 0 at once while a child that left its process group keeps stdout and stderr open for three seconds.
  const orphan = ["perl", "-MPOSIX", "-e", "exit 0 if fork; POSIX::setsid(); sleep 3"];
  await expect(
    runProcess(bun("console.log('x'.repeat(10000))"), { timeoutMs: 5000, maxOutput: 100, detached: true }),
  ).rejects.toBeInstanceOf(OutputTooLarge);

  let started = Date.now();
  expect(await runProcess(bun("setInterval(() => {}, 1000)"), { timeoutMs: 50, detached: true })).toMatchObject({
    ok: false,
    timedOut: true,
  });
  expect(Date.now() - started).toBeLessThan(1000);

  started = Date.now();
  expect(await runProcess(orphan, { timeoutMs: 100, detached: true })).toMatchObject({ ok: false, timedOut: true });
  expect(Date.now() - started).toBeLessThan(2500);

  const reason = new Error("stopping");
  await expect(runProcess(orphan, { timeoutMs: 5000, signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
  const stop = new AbortController();
  setTimeout(() => stop.abort(reason), 50);
  await expect(runProcess(orphan, { timeoutMs: 5000, detached: true, signal: stop.signal })).rejects.toBe(reason);

  const good = await runProcess(bun("console.log(await Bun.stdin.text())"), { timeoutMs: 5000, input: "[]" });
  expect(good).toMatchObject({ ok: true, code: 0, timedOut: false });
  expect(JSON.parse(good.out)).toEqual([]);
  // Two waits of a second each for pipes a grandchild holds, on a busy CI machine.
}, 15_000);

test("a command's output line loses colors, tokens and URL credentials, and is capped", () => {
  const printed = "progress\n\x1b[31mfatal: unable to access 'https://me:ghp_abc123@github.com/o/r/'\x1b[0m\n\n";
  expect(outputLine(printed)).toBe("fatal: unable to access 'https://github.com/o/r/'");
  expect(outputLine("token github_pat_XYZ leaked")).toBe("token [redacted] leaked");
  expect(outputLine("a\nb\nc", { lines: 2 })).toBe("b; c");
  expect(outputLine("x".repeat(500))).toHaveLength(300);
});
