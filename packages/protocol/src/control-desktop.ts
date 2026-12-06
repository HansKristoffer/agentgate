/** Claude Desktop's control operations the app calls, by name (see control.ts). A login is named by its account UUID. */
export interface DesktopOps {
  "desktop capture": { input: Record<string, never>; result: { accountUuid: string } };
  /** Signs Desktop out and waits for the next sign-in, optionally as the `expected` email. */
  "desktop add": { input: { expected?: string }; result: null };
  /** Stops waiting and puts Desktop back on the account it had. */
  "desktop add cancel": { input: Record<string, never>; result: null };
  "desktop use": { input: { accountUuid: string }; result: null };
  "desktop forget": { input: { accountUuid: string }; result: null };
  "desktop gateway": { input: { on: boolean }; result: null };
}
