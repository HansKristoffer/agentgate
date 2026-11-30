import { rmSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite } from "../files.ts";
import type { Store } from "../store.ts";
import { host } from "./host.ts";
import { defineLogin } from "./kind.ts";
import { setLoginState } from "./state.ts";

/**
 * An Infisical machine identity (Universal Auth), for tools that run unattended, since an Infisical user login expires
 * and cannot be renewed. The user enters it (setInfisicalIdentity in logins.ts) rather than sharing one. Every node,
 * the one it was set on included, keeps it in ~/.infisical/universal-auth.json, which hanzio reads when its process has
 * no client credentials; forgetting it removes that file everywhere.
 */
export const identityFile = () => join(host.home, ".infisical", "universal-auth.json");

export const identity = defineLogin("infisical-identity", {
  apply(l) {
    atomicWrite(
      identityFile(),
      JSON.stringify({ clientId: l.account, clientSecret: l.clientSecret, siteUrl: l.siteUrl }, null, 2),
    );
  },
  // A forgotten identity must stop being used here too, or tools keep authenticating with it. Only a file this node
  // wrote goes.
  tidy(s, l) {
    if (l || !s.local("login:infisical-identity")) return;
    rmSync(identityFile(), { force: true });
    setLoginState(s, "infisical-identity", undefined);
  },
});

/** What the Infisical MCP server preset signs in with: the machine identity, which is on every node. */
export function infisicalMcpEnv(s: Store) {
  const l = s.get("login", "infisical-identity");
  if (l?.id !== "infisical-identity") {
    throw new Error(
      "Infisical: set an Infisical machine identity first (agentgate logins identity, or Shared logins in the app)",
    );
  }
  return {
    INFISICAL_UNIVERSAL_AUTH_CLIENT_ID: l.account,
    INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET: l.clientSecret,
    INFISICAL_HOST_URL: l.siteUrl,
  };
}
