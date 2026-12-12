import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { atomicWrite, readText } from "../files.ts";
import { nodesBelow } from "../store.ts";
import { lastSeen } from "../sync.ts";
import { googleEmail, host } from "./host.ts";
import { defineLogin, type Login } from "./kind.ts";

/**
 * agy keeps a Google OAuth token with go-keyring: in the Keychain on macOS, and in this file on Linux without a D-Bus
 * session, which is every headless server.
 * ponytail: a Linux desktop with a keyring keeps it in the Secret Service instead, which is neither read nor written here.
 */
const AGY = { service: "gemini", account: "antigravity", prefix: "go-keyring-base64:" };
const agyFile = () => join(host.home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
/** T3 Code runs agy with a data folder of its own per provider instance, and agy on Linux keeps the login there instead.
 * ponytail: T3's default home only; a T3 home moved elsewhere is not found. */
function t3AgyFiles() {
  const root = join(host.home, ".t3", "userdata", "providers", "antigravity");
  let instances: string[];
  try {
    instances = readdirSync(root);
  } catch {
    return [];
  }
  return instances
    .map((i) => join(root, i, "antigravity-acp", "antigravity-oauth-token"))
    .filter((f) => existsSync(dirname(f)));
}
/** The node protocol that keeps the `saved` part of the login (see NODE_PROTOCOL in store.ts). */
const SAVED_PROTOCOL = 18;
const OLD_NODE_GONE = 86_400_000;
const agyToken = z.looseObject({
  token: z.object({ access_token: z.string().optional(), refresh_token: z.string().min(1) }),
  auth_method: z.string().optional(),
  id_token_email: z.string().optional(),
});

function parseLogin(raw: string | undefined) {
  try {
    return raw ? agyToken.parse(JSON.parse(raw)) : undefined;
  } catch {
    return undefined;
  }
}

/** agy's saved login on this machine, or undefined when it has none it can use. */
async function antigravityToken() {
  if (host.platform !== "darwin") return parseLogin(readText(agyFile()));
  const raw = await host.keychain(AGY.service, AGY.account);
  return parseLogin(
    raw?.startsWith(AGY.prefix) ? Buffer.from(raw.slice(AGY.prefix.length), "base64").toString("utf8") : raw,
  );
}

function current(l: Login<"antigravity">, local: ReturnType<typeof parseLogin>) {
  return (
    local?.token.refresh_token === l.refreshToken &&
    (local.auth_method ?? "consumer") === l.authMethod &&
    Object.entries(l.saved ?? {}).every(([key, value]) => isDeepStrictEqual(local[key], value))
  );
}

/** The Antigravity CLI's (agy) login. Only the refresh token is shared: Google keeps it valid while each machine fetches
 * its own access tokens, and the record stays the same until the user signs in again. The rest of the saved login goes
 * along as is: a Gemini Enterprise (Business) sign-in keeps its Google Cloud project and tier there, and agy treats
 * one without them as signed out. */
export const antigravity = defineLogin("antigravity", {
  async read(s) {
    const login = await antigravityToken();
    if (!login) return "the Antigravity CLI is not logged in (run agy and sign in)";
    const { token, auth_method, ...saved } = login;
    const refreshToken = token.refresh_token;
    // Looking up the account once per login is enough.
    const shared = s.get("login", "antigravity");
    const known = shared?.id === "antigravity" && shared.refreshToken === refreshToken ? shared.account : undefined;
    const account = login.id_token_email ?? (known || (await googleEmail(token.access_token))) ?? "";
    // An older node drops `saved`, so while one is around an Enterprise sign-in reaches the others signed out, as
    // before. One not seen for a day does not hold the rest back: when it returns still old, this goes out without
    // `saved` again (a machine with a working copy keeps it, see apply), and once it updates, with it, which reaches it
    // as a new revision.
    const old = nodesBelow(s, SAVED_PROTOCOL).filter((n) => s.now() - lastSeen(s, n) < OLD_NODE_GONE);
    const keep = Object.keys(saved).length > 0 && !old.length;
    return {
      id: "antigravity",
      from: s.nodeId,
      account,
      refreshToken,
      authMethod: auth_method ?? "consumer",
      ...(keep && { saved }),
    };
  },
  // T3 can create a provider instance after the login was applied, including on the sharing machine.
  stale(l) {
    return host.platform === "linux" && t3AgyFiles().some((file) => !current(l, parseLogin(readText(file))));
  },
  async apply(l) {
    // The user shared it to use it everywhere, so a machine without agy gets it.
    if (!host.hasAgy() && !(await host.installAgy())) {
      throw new Error(
        "installing the Antigravity CLI failed; install it with curl -fsSL https://antigravity.google/cli/install.sh | bash",
      );
    }
    // agy fetches an access token with the refresh token the first time it runs.
    const login = JSON.stringify({
      ...l.saved,
      token: { refresh_token: l.refreshToken, token_type: "Bearer" },
      auth_method: l.authMethod,
    });
    if (host.platform !== "darwin") {
      for (const file of [agyFile(), ...t3AgyFiles()]) {
        if (!current(l, parseLogin(readText(file)))) atomicWrite(file, login);
      }
      return;
    }
    if (current(l, await antigravityToken())) return;
    await host.setKeychain(AGY.service, AGY.account, AGY.prefix + Buffer.from(login).toString("base64"));
    if ((await antigravityToken())?.token.refresh_token !== l.refreshToken) {
      throw new Error("the Antigravity login could not be saved in the Keychain");
    }
  },
});
