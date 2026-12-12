import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { tokenRequest } from "../credentials.ts";
import { readJson, writeJson } from "../files.ts";
import { host } from "./host.ts";
import { defineLogin, type Login } from "./kind.ts";

/**
 * The Vercel CLI's login: `auth.json` in its data folder (`getGlobalPathConfig` in @vercel/cli-config), unless its
 * `config.json` moved it to the system keyring. An OAuth login (`vercel login`) holds an access token, `expiresAt` in
 * seconds and a refresh token. Vercel rotates the refresh token on every refresh and revokes the old one, so this is a
 * held login: sharing hands the refresh token to agentgate, whose holder refreshes it for every machine
 * (credentials.ts), and every machine's auth.json, the sharing one's included, keeps the access token alone, so no CLI
 * or @vercel/oidc ever refreshes it behind the holder's back. A token without a refresh token (an older login) is
 * shared as it is.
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
const vercelLogin = () => readJson(join(vercelDir(), "auth.json"), vercelAuth);
const vercelKeyring = () =>
  readJson(join(vercelDir(), "config.json"), z.looseObject({ credStorage: z.unknown() }))?.credStorage === "keyring";
const VERCEL_KEYRING =
  'the Vercel CLI keeps its login in the system keyring; set "credStorage": "file" in its config.json, then vercel login';
/** The Vercel CLI's OAuth client (`VERCEL_CLI_CLIENT_ID` in CLI 68), a public client, and the token endpoint
 * https://vercel.com/.well-known/openid-configuration names. */
const CLIENT_ID = "cl_HYyOPBNtFMfHhaUn9L4QPfTZz6TP47bp";
const TOKEN_ENDPOINT = "https://api.vercel.com/login/oauth/token";

/** The access token alone into this machine's auth.json, so its CLI uses it and never refreshes. */
function writeAuth(l: Login<"vercel">) {
  const auth = {
    "// Note": "This is your Vercel credentials file. DO NOT SHARE!",
    "// Docs": "https://vercel.com/docs/projects/project-configuration/global-configuration#auth.json",
    token: l.token,
    ...(l.expiresAt && { expiresAt: Math.floor(l.expiresAt / 1000) }),
  };
  writeJson(join(vercelDir(), "auth.json"), auth);
}

export const vercel = defineLogin("vercel", {
  async read(s) {
    if (vercelKeyring()) return VERCEL_KEYRING;
    let cli = vercelLogin();
    const shared = s.get("login", "vercel");
    const held = shared?.id === "vercel" && shared.refreshToken ? shared : undefined;

    // `vercel login` here writes a refresh token agentgate does not hold: a new login, which it takes over (and stale
    // then strips from auth.json). Until then, the login it holds stays.
    const newLogin = !!cli?.refreshToken && cli.refreshToken !== held?.refreshToken;
    if (held && !newLogin) return { ...held };
    if (!cli) return "the Vercel CLI is not logged in (vercel login)";

    const known = shared?.id === "vercel" && shared.token === cli.token ? shared.account : undefined;
    let account = cli.cachedUser?.username || known;
    if (!account) {
      // Even whoami can rotate an expiring login. Only the copy it left on disk is safe to hand to the holder.
      const result = await host.vercel(["whoami"]);
      cli = vercelLogin();
      if (!cli) return "the Vercel CLI is not logged in (vercel login)";
      account = cli.cachedUser?.username || (result?.ok && result.out.split("\n").at(-1)?.trim().slice(0, 320)) || "";
    }

    const { token, expiresAt, refreshToken } = cli;
    return {
      id: "vercel",
      from: s.nodeId,
      account,
      token,
      ...(expiresAt && { expiresAt: expiresAt * 1000 }),
      ...(refreshToken && { refreshToken, holder: s.nodeId }),
    };
  },
  apply(l, s) {
    if (vercelKeyring()) throw new Error(VERCEL_KEYRING);
    // Another machine's `vercel login` is a session of its own, which overwriting would lose.
    if (l.from !== s.nodeId && vercelLogin()?.refreshToken) {
      throw new Error(
        "the Vercel CLI here has a login of its own; vercel logout to use the shared one, or agentgate logins share vercel here to share this one",
      );
    }
    writeAuth(l);
  },
  stale(l, s) {
    if (vercelKeyring()) return false;
    const cli = vercelLogin();
    const behind = cli?.token !== l.token;
    // On the sharing machine, a refresh token read leaves auth.json at once, and a held login's refreshed token goes in.
    if (l.from === s.nodeId) return !!cli?.refreshToken || (!!l.refreshToken && behind);
    // Elsewhere, a login of that machine's own (`vercel login` there) is left alone; an emptied or older file gets the
    // shared token again.
    return !cli?.refreshToken && behind;
  },
  async check(l, s) {
    if (l.needsLogin) {
      return {
        problem:
          "Vercel refused the shared login; run vercel login on one machine, then agentgate logins share vercel there",
      };
    }
    if (!l.expiresAt || l.expiresAt > s.now()) return {};
    // A held login lapses only while its holder is away; one without a refresh token cannot be renewed at all.
    return {
      problem: l.holder
        ? `the shared Vercel token expired; ${l.holder} refreshes it once it is online`
        : `the shared Vercel token expired; run vercel login on ${l.from}, then agentgate logins share vercel`,
    };
  },
  async refresh(l, s) {
    const t = await tokenRequest(
      TOKEN_ENDPOINT,
      { client_id: CLIENT_ID, grant_type: "refresh_token", refresh_token: l.refreshToken },
      true,
    );
    return {
      ...l,
      token: t.access_token,
      refreshToken: t.refresh_token ?? l.refreshToken,
      expiresAt: t.expires_in ? s.now() + t.expires_in * 1000 : undefined,
    };
  },
});
