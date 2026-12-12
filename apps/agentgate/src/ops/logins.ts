import { isSignInLogin, loginIdSchema } from "@agentgate/protocol";
import { z } from "zod";
import {
  forgetLogin,
  infisicalSite,
  removeInfisicalProfile,
  setInfisicalIdentity,
  shareLogins,
  startSignIn,
} from "../logins.ts";
import { asUserError, controlOp, UserError } from "./registry.ts";

/** The shared logins' control operations. The logins word their failures for the caller as plain Errors
 * (plainMessage). The CLI's `logins` command (cli/accounts.ts) calls these, and signs in in its own terminal. */

// Sharing reads this machine's own gh and Infisical logins, like coding-tool setup: loopback only.
controlOp({
  name: "logins share",
  summary: "share this machine's logins; every machine signs in with them",
  input: z.object({ id: loginIdSchema.optional() }).strict(),
  needs: "store",
  loopbackOnly: true,
  run: async ({ id }, { s }) => ({ results: await asUserError(() => shareLogins(s, id)) }),
});

// A tool's browser login answers on this machine's loopback, so it signs in where the app's browser is: loopback only.
controlOp({
  name: "logins signin",
  summary: "start a login's browser sign-in on this machine, then share it",
  input: z
    .object({ id: loginIdSchema, profile: z.string().min(1).max(320).optional(), add: z.boolean().optional() })
    .strict(),
  needs: "daemon",
  loopbackOnly: true,
  async run({ id, ...options }, { s, daemon }) {
    if (!daemon) throw new UserError("Start the daemon first");
    if (!isSignInLogin(id)) throw new UserError(`${id} has no browser sign-in`);
    const url = await asUserError(() =>
      startSignIn(s, id, { signal: daemon.abort.signal, ...options }, daemon.pending),
    );
    // On macOS the tool opens the browser itself.
    return { url, opened: process.platform === "darwin" };
  },
});

// Runs this machine's Infisical CLI and shares its config, like signing in: loopback only.
controlOp({
  name: "logins remove",
  summary: "delete an Infisical CLI profile here and revoke its session, then share the rest",
  input: z.object({ profile: z.string().min(1).max(320) }).strict(),
  needs: "store",
  loopbackOnly: true,
  async run({ profile }, { s }) {
    await asUserError(() => removeInfisicalProfile(s, profile));
    return null;
  },
});

// Receives a client secret: loopback only.
controlOp({
  name: "logins identity",
  summary: "an Infisical machine identity for every machine",
  input: z
    .object({
      clientId: z.string().min(1).max(512),
      clientSecret: z.string().min(1).max(4096),
      siteUrl: z.string().url().max(2048).optional(),
    })
    .strict(),
  needs: "store",
  loopbackOnly: true,
  async run({ siteUrl, ...identity }, { s }) {
    await asUserError(() => setInfisicalIdentity(s, { ...identity, siteUrl: siteUrl ?? infisicalSite() }));
    return null;
  },
});

controlOp({
  name: "logins forget",
  summary: "stop sharing a login (machines stay signed in)",
  input: z.object({ id: loginIdSchema }).strict(),
  needs: "store",
  run({ id }, { s }) {
    asUserError(() => forgetLogin(s, id));
    return null;
  },
});
