import { afterEach, expect, test } from "bun:test";
import { lag, startLagProbe } from "../src/lag.ts";
import { until } from "./fixtures/until.ts";

let probe: ReturnType<typeof startLagProbe> | undefined;
afterEach(() => probe?.stop());

const block = (ms: number) => {
  const end = performance.now() + ms;
  while (performance.now() < end);
};

test("a stalled event loop shows in the reading and drops out once the window has passed", async () => {
  probe = startLagProbe(5, 100);
  expect(lag()).toEqual({ worstMs: 0, p99Ms: 0 });

  block(150);
  await until(() => probe!.read().worstMs > 0, "the stall to show");
  expect(probe.read().worstMs).toBeGreaterThanOrEqual(140);
  expect(lag()).toEqual(probe.read());

  await until(() => probe!.read().worstMs < 140, "the stall to drop out");

  probe.stop();
  expect(lag()).toBeUndefined();
});
