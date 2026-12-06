import { settingsPatchSchema } from "@agentgate/protocol";
import { z } from "zod";
import { patchSettings } from "../configuration.ts";
import { controlOp } from "./registry.ts";

/** The settings' control operation. A conflict goes on to the daemon's error handler as a 409 with its message. */
controlOp({
  name: "settings set",
  summary: "revision-safe partial settings edit",
  input: z.object({ revision: z.string().length(64).optional(), patch: settingsPatchSchema }).strict(),
  needs: "store",
  run: ({ revision, patch }, { s }) => patchSettings(s, patch, revision),
});
