import type { LoginId } from "@agentgate/protocol";
import type { Store } from "../store.ts";
import type { Health } from "./kind.ts";

/** What this node knows about one shared login, node-local: the record it last signed in with or shared (`hash`), why
 * that failed (`error`), and whether the login in place works (Health). */
export type LoginState = Health & { hash?: string; error?: string };
export const loginState = (s: Store, id: LoginId): LoginState => JSON.parse(s.local(`login:${id}`) ?? "{}");
export const setLoginState = (s: Store, id: LoginId, value: LoginState | undefined) =>
  s.setLocal(`login:${id}`, value && JSON.stringify(value));
