import type { ShellVars } from "./index.ts";

/** The shell variable family's control operations the app calls, by name (see control.ts). */
export interface EnvOps {
  "env ls": { input: Record<string, never>; result: ShellVars };
  /** Sets each variable to its value, or removes it for null, on every machine. */
  "env set": { input: { vars: Record<string, string | null> }; result: { names: string[] } };
  "env rm": { input: { names: string[] }; result: { names: string[] } };
  /** The values, for editing on the daemon's own machine. */
  "env get": { input: { names?: string[] }; result: { vars: Record<string, string> } };
  /** Hooks the variables into this machine's shells, or with `undo` takes the hooks out. */
  "env setup": { input: { undo?: boolean }; result: { changes: string[]; notes: string[] } };
}
