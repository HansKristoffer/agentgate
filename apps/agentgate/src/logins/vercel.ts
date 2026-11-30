import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { atomicWrite } from "../files.ts";
import { fileText, host } from "./host.ts";
import { defineLogin } from "./kind.ts";

/**
 * The Vercel CLI's login: `auth.json` in its data folder (`getGlobalPathConfig` in @vercel/cli-config), unless its
 * `config.json` moved it to the system keyring. An OAuth login holds an access token with `expiresAt` (seconds) and a
 * refresh token. Vercel rotates the refresh token on every refresh and revokes the old one, so only the sharing machine
 * may ever refresh: other machines get the access token alone, and its own CLI renews it there (read).
 * ponytail: the CLI also reads a legacy `~/.now` when its data folder is missing; that one is neither read nor written.
 */
const vercelDir = () =>
  host.platform === "darwin"
    ? join(host.home, "Library", "Application Support", "com.vercel.cli")
    : join(
        (host.home === homedir() && process.env.XDG_DATA_HOME) || join(host.home, ".local", "share"),
        "com.vercel.cli",
      );
const vercelAuth = z
  .object({
    token: z.string().min(1).max(4096),
    expiresAt: z.number().int().positive().optional(),
    refreshToken: z.string().optional(),
    cachedUser: z
      .object({ username: z.string().max(320) })
      .partial()
      .optional(),
  })
  .passthrough();
function vercelLogin() {
  try {
    return vercelAuth.parse(JSON.parse(fileText(join(vercelDir(), "auth.json")) ?? "null"));
  } catch {
    return undefined;
  }
}
function vercelKeyring() {
  try {
    return JSON.parse(fileText(join(vercelDir(), "config.json")) ?? "{}").credStorage === "keyring";
  } catch {
    return false;
  }
}
/** The sharing machine renews the Vercel token this long before it expires, so other machines keep a working one. */
const VERCEL_RENEW_MS = 30 * 60_000;
const VERCEL_KEYRING =
  'the Vercel CLI keeps its login in the system keyring; set "credStorage": "file" in its config.json, then vercel login';

export const vercel = defineLogin("vercel", {
  async read(s) {
    if (vercelKeyring()) return VERCEL_KEYRING;
    let login = vercelLogin();
    if (!login) return "the Vercel CLI is not logged in (vercel login)";
    // Vercel's own CLI renews its access token when it runs, which is the only refresh any machine does.
    if (login.refreshToken && login.expiresAt && login.expiresAt * 1000 - s.now() < VERCEL_RENEW_MS) {
      await host.vercel(["whoami"]);
      login = vercelLogin();
      if (!login) return "the Vercel login expired (vercel login)";
    }
    const shared = s.get("login", "vercel");
    const known = shared?.id === "vercel" && shared.from === s.nodeId ? shared.account : undefined;
    const whoami = async () => (await host.vercel(["whoami"]))?.out.split("\n").at(-1)?.trim().slice(0, 320);
    const account = login.cachedUser?.username || known || (await whoami()) || "";
    const { token, expiresAt } = login;
    return { id: "vercel", from: s.nodeId, account, token, ...(expiresAt && { expiresAt }) };
  },
  apply(l) {
    if (vercelKeyring()) throw new Error(VERCEL_KEYRING);
    if (vercelLogin()?.token === l.token) return;
    // No refresh token: a machine that refreshed would revoke the sharing machine's (vercelDir).
    const auth = {
      "// Note": "This is your Vercel credentials file. DO NOT SHARE!",
      "// Docs": "https://vercel.com/docs/projects/project-configuration/global-configuration#auth.json",
      token: l.token,
      ...(l.expiresAt && { expiresAt: l.expiresAt }),
    };
    atomicWrite(join(vercelDir(), "auth.json"), JSON.stringify(auth, null, 2));
  },
  // The Vercel CLI empties auth.json once the shared token has expired, so a renewed one is written again.
  stale: (l) => vercelLogin()?.token !== l.token,
  // Only the sharing machine renews it, so it lapses elsewhere while that machine sleeps or is offline.
  check: async (l, now) =>
    l.expiresAt && l.expiresAt * 1000 < now
      ? { problem: `the shared Vercel token expired; ${l.from} renews it once it is online` }
      : {},
});
