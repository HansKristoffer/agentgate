import type { LoginId } from "@agentgate/protocol";
import { z } from "zod";
import { defineLocal } from "../local-state.ts";
import type { Store } from "../store.ts";

/** What this node knows about one shared login, node-local: the record it last signed in with or shared (`hash`), why
 * that failed (`error`), and whether the login in place works (Health in kind.ts). */
const loginStateSchema = z.object({
  hash: z.string().optional(),
  failedHash: z.string().optional(),
  error: z.string().optional(),
  problem: z.string().optional(),
  expired: z.record(z.string(), z.string()).optional(),
});
export type LoginState = z.infer<typeof loginStateSchema>;
const states = defineLocal("login:", loginStateSchema, { topic: "status" });
export const loginState = (s: Store, id: LoginId): LoginState => states.get(s, id) ?? {};
export const setLoginState = (s: Store, id: LoginId, value: LoginState | undefined) => void states.set(s, id, value);
