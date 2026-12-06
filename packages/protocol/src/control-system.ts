import type { z } from "zod";
import type { settingsPatchSchema, SettingsUpdateResult } from "./index.ts";

/** The settings' control operations the app calls, by name (see control.ts). */
export interface SystemOps {
  /** A partial settings change. With `revision`, refused if the settings changed since; without, one key at a time. */
  "settings set": {
    input: { revision?: string; patch: z.input<typeof settingsPatchSchema> };
    result: SettingsUpdateResult;
  };
}
