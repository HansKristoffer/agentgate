import { z } from "zod";
import * as desktop from "../desktop.ts";
import { asUserError, controlOp, plainOr } from "./registry.ts";

/** Claude Desktop's control operations. Loopback only: a remote connection must never drive another Mac's Desktop. They
 * need only the store: a switch takes a lease that the CLI and the daemon share, and either one saves the login an add
 * waits for. */

/** The Desktop helpers word their failures as plain Errors, and a half-finished switch as HalfSwitched. */
const shown = <T>(fn: () => T) => asUserError(fn, plainOr(desktop.HalfSwitched));
const account = z.string().min(1).max(64);

controlOp({
  name: "desktop capture",
  summary: "save the login Claude Desktop has now",
  input: z.object({}).strict(),
  needs: "store",
  loopbackOnly: true,
  run: (_input, { s }) => ({ accountUuid: shown(() => desktop.capture(s)) }),
});

controlOp({
  name: "desktop add",
  summary: "sign Claude Desktop out and save the next account signed in to it",
  input: z.object({ expected: z.string().max(320).optional() }).strict(),
  needs: "store",
  loopbackOnly: true,
  async run({ expected }, { s }) {
    await shown(() => desktop.add(s, expected));
    return null;
  },
});

controlOp({
  name: "desktop add cancel",
  summary: "stop waiting for a Claude Desktop sign-in and switch back",
  input: z.object({}).strict(),
  needs: "store",
  loopbackOnly: true,
  async run(_input, { s }) {
    await shown(() => desktop.cancelAdd(s));
    return null;
  },
});

controlOp({
  name: "desktop use",
  summary: "switch Claude Desktop to a saved login",
  input: z.object({ accountUuid: account }).strict(),
  needs: "store",
  loopbackOnly: true,
  async run({ accountUuid }, { s }) {
    await shown(() => desktop.use(s, accountUuid));
    return null;
  },
});

controlOp({
  name: "desktop forget",
  summary: "delete a saved Claude Desktop login",
  input: z.object({ accountUuid: account }).strict(),
  needs: "store",
  loopbackOnly: true,
  run({ accountUuid }, { s }) {
    shown(() => desktop.forget(s, accountUuid));
    return null;
  },
});

controlOp({
  name: "desktop gateway",
  summary: "Desktop's Code tab uses the pool, or its own sign-in again",
  input: z.object({ on: z.boolean() }).strict(),
  needs: "store",
  loopbackOnly: true,
  async run({ on }, { s }) {
    await shown(() => desktop.gateway(s, on));
    return null;
  },
});
