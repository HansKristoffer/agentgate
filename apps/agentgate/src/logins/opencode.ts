import type { LoginRecord } from "@agentgate/protocol";
import { getErrorMessage } from "hanzio";
import { host } from "./host.ts";
import { defineLogin } from "./kind.ts";

type OpencodeKey = LoginRecord<"opencode">["credentials"][number];
/** A credential or integration id goes on OpenCode's command line, so it can never read as a flag. */
const OPENCODE_ID = /^[A-Za-z0-9_][\w.:@-]{0,255}$/;
/**
 * The API keys OpenCode keeps on this machine (`opencode auth export`), sorted so an unchanged set hashes the same, or
 * undefined without OpenCode. OAuth logins stay behind: they refresh, and two machines refreshing one rotating token log
 * each other out.
 */
async function opencodeKeys(): Promise<OpencodeKey[] | undefined> {
  const run = await host.opencode(["auth", "export"]);
  if (!run) return undefined;
  if (!run.ok) throw new Error("opencode auth export failed; sharing API keys needs OpenCode 2 or later");
  let all: unknown;
  try {
    // Anything the CLI prints before the list is skipped.
    all = JSON.parse(run.out.slice(run.out.indexOf("[")));
  } catch {
    throw new Error("opencode auth export printed something other than JSON");
  }
  if (!Array.isArray(all)) throw new Error("opencode auth export printed something other than a list");
  return all
    .flatMap((c) => {
      const key = c?.value?.type === "key" ? c.value.key : undefined;
      const usable =
        typeof key === "string" &&
        key &&
        typeof c.id === "string" &&
        OPENCODE_ID.test(c.id) &&
        typeof c.integrationID === "string" &&
        OPENCODE_ID.test(c.integrationID);
      if (!usable) return [];
      const label = typeof c.label === "string" ? c.label.slice(0, 256) : "";
      return [{ id: c.id, integrationID: c.integrationID, label, active: c.active === true, key }];
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** OpenCode's API keys, which every machine with OpenCode imports. */
export const opencode = defineLogin("opencode", {
  async read(s) {
    let credentials;
    try {
      credentials = await opencodeKeys();
    } catch (e) {
      return getErrorMessage(e);
    }
    if (!credentials) return "OpenCode is not installed";
    if (!credentials.length) return "OpenCode has no API keys (opencode auth login)";
    const integrations = [...new Set(credentials.map((c) => c.integrationID))].join(", ");
    return { id: "opencode", from: s.nodeId, account: integrations.slice(0, 320), credentials };
  },
  async apply(l) {
    const here = await opencodeKeys();
    if (!here) throw new Error("install OpenCode to use its shared API keys");
    const run = async (args: string[], stdin?: string) => {
      if (!(await host.opencode(args, stdin))?.ok) throw new Error(`opencode ${args.slice(0, 2).join(" ")} failed`);
    };
    // Import skips an id it already has, so a key changed under the same id is logged out first.
    for (const c of l.credentials) {
      const old = here.find((h) => h.id === c.id);
      if (old && old.key !== c.key) await run(["auth", "logout", c.integrationID, c.id]);
    }
    const value = l.credentials.map(({ key, ...c }) => ({ ...c, value: { type: "key", key } }));
    await run(["auth", "import"], JSON.stringify(value));
    // An imported key does not take over from one this machine already uses for the same provider; the shared one wins.
    for (const c of l.credentials.filter((c) => c.active)) {
      if (here.some((h) => h.integrationID === c.integrationID && h.id !== c.id && h.active)) {
        await run(["auth", "switch", c.integrationID, c.id]);
      }
    }
  },
});
