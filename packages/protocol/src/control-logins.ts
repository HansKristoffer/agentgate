import type { LoginId, SignInLoginId } from "./logins.ts";

/** The shared logins' control operations the app calls, by name (see control.ts). */
export interface LoginOps {
  /** Shares this machine's logins, or only `id`. One it cannot read is `skipped`, with the reason. */
  "logins share": {
    input: { id?: LoginId };
    result: { results: { id: LoginId; account?: string; skipped?: string }[] };
  };
  /** Starts a login's browser sign-in on the daemon's own machine, which then shares it. `url` is the page to open
   * unless the tool `opened` it. Infisical takes a `profile` (by default the next one that expired), or with `add`
   * another account or organization as that new profile. */
  "logins signin": {
    input: { id: SignInLoginId; profile?: string; add?: boolean };
    result: { url?: string; opened: boolean };
  };
  /** Deletes an Infisical CLI profile on the daemon's machine, then shares the rest. */
  "logins remove": { input: { profile: string }; result: null };
  /** An Infisical machine identity for every machine. The site defaults to the Infisical CLI's. */
  "logins identity": { input: { clientId: string; clientSecret: string; siteUrl?: string }; result: null };
  "logins forget": { input: { id: LoginId }; result: null };
}
