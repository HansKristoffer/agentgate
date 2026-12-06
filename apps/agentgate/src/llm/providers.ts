import * as claude from "./claude.ts";
import * as codex from "./codex.ts";
import * as cursor from "./cursor.ts";

export const providers = { claude: claude.claude, codex: codex.codex, cursor: cursor.cursor };
export const providerLogins = { claude, codex, cursor };
/** `/status`'s `daemon.providers`: every provider adapter implements every check. */
const every = { quota: true, models: true, session: true, probe: true };
export const providerCapabilities = () => ({ claude: every, codex: every, cursor: every });
