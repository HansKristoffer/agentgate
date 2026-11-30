import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { atomicWrite } from "../files.ts";
import { googleEmail, host } from "./host.ts";
import { defineLogin } from "./kind.ts";

/**
 * agy keeps a Google OAuth token with go-keyring: in the Keychain on macOS, and in this file on Linux without a D-Bus
 * session, which is every headless server.
 * ponytail: a Linux desktop with a keyring keeps it in the Secret Service instead, which is neither read nor written here.
 */
const AGY = { service: "gemini", account: "antigravity", prefix: "go-keyring-base64:" };
const agyFile = () => join(host.home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
const agyToken = z.object({
  token: z.object({ access_token: z.string().optional(), refresh_token: z.string().min(1) }),
  auth_method: z.string().optional(),
  id_token_email: z.string().optional(),
});

/** agy's saved login on this machine, or undefined when it has none it can use. */
async function antigravityToken() {
  let raw: string | undefined;
  if (host.platform === "darwin") {
    raw = await host.keychain(AGY.service, AGY.account);
    if (raw?.startsWith(AGY.prefix)) raw = Buffer.from(raw.slice(AGY.prefix.length), "base64").toString("utf8");
  } else if (existsSync(agyFile())) {
    raw = readFileSync(agyFile(), "utf8");
  }
  try {
    return raw ? agyToken.parse(JSON.parse(raw)) : undefined;
  } catch {
    return undefined;
  }
}

/** The Antigravity CLI's (agy) login. Only the refresh token is shared: Google keeps it valid while each machine fetches
 * its own access tokens, and the record stays the same until the user signs in again. */
export const antigravity = defineLogin("antigravity", {
  async read(s) {
    const login = await antigravityToken();
    if (!login) return "the Antigravity CLI is not logged in (run agy and sign in)";
    const refreshToken = login.token.refresh_token;
    // Looking up the account once per login is enough.
    const shared = s.get("login", "antigravity");
    const known = shared?.id === "antigravity" && shared.refreshToken === refreshToken ? shared.account : undefined;
    const account = login.id_token_email ?? (known || (await googleEmail(login.token.access_token))) ?? "";
    return { id: "antigravity", from: s.nodeId, account, refreshToken, authMethod: login.auth_method ?? "consumer" };
  },
  async apply(l) {
    // The user shared it to use it everywhere, so a machine without agy gets it.
    if (!host.hasAgy() && !(await host.installAgy())) {
      throw new Error(
        "installing the Antigravity CLI failed; install it with curl -fsSL https://antigravity.google/cli/install.sh | bash",
      );
    }
    if ((await antigravityToken())?.token.refresh_token === l.refreshToken) return;
    // agy fetches an access token with the refresh token the first time it runs.
    const saved = JSON.stringify({
      token: { refresh_token: l.refreshToken, token_type: "Bearer" },
      auth_method: l.authMethod,
    });
    if (host.platform !== "darwin") return atomicWrite(agyFile(), saved);
    await host.setKeychain(AGY.service, AGY.account, AGY.prefix + Buffer.from(saved).toString("base64"));
    if ((await antigravityToken())?.token.refresh_token !== l.refreshToken) {
      throw new Error("the Antigravity login could not be saved in the Keychain");
    }
  },
});
