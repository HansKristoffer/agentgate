import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { atomicWrite, backupOriginal, readText } from "../files.ts";
import { defineLocal } from "../local-state.ts";
import { sha256Hex } from "../runtime.ts";
import type { Store } from "../store.ts";
import { browserLogin, googleEmail, host, realHome } from "./host.ts";
import { defineLogin } from "./kind.ts";

/**
 * gcloud's application-default credentials, which Google's client libraries and `gcloud auth application-default
 * print-access-token` read: an `authorized_user` refresh token for gcloud's own OAuth client. Google does not rotate
 * it, so every machine can use the same one; a Workspace session policy can still end it, daily for some
 * organizations. gcloud's own account login is separate and left alone.
 */
const adcFile = () =>
  join(
    (host.home === homedir() && process.env.CLOUDSDK_CONFIG) || join(host.home, ".config", "gcloud"),
    "application_default_credentials.json",
  );
const adcSchema = z
  .object({
    type: z.literal("authorized_user"),
    client_id: z.string().min(1),
    client_secret: z.string().min(1),
    refresh_token: z.string().min(1),
    account: z.string().optional(),
    /** The project Google bills calls to (`gcloud auth application-default set-quota-project`). */
    quota_project_id: z.string().optional().catch(undefined),
  })
  .passthrough();
const adc = (text: string | undefined) => {
  try {
    return adcSchema.parse(JSON.parse(text ?? "null"));
  } catch {
    return undefined;
  }
};
/** This machine's application-default login (its own, or the shared one `apply` wrote here), else the shared record.
 * A checkout's dev daemon reads only the record, never the real home's login. */
export function localAdc(s?: Store) {
  let own: string | undefined;
  try {
    realHome("Reading gcloud's login");
    own = readText(adcFile());
  } catch {
    // a dev daemon on the real home
  }
  const shared = s?.get("login", "gcloud");
  return adc(own) ?? adc(shared?.id === "gcloud" ? shared.credentials : undefined);
}

type Adc = z.infer<typeof adcSchema>;
// The account lookup, health check and MCP can all ask at once. A definitive refusal applies to every use of
// this refresh token, including after a restart. A session's own server connects without the store.
const exchanges = new Map<string, ReturnType<typeof exchange>>();
const refused = defineLocal("gcloud:refused:", z.boolean());
const shimRefusals = new Set<string>();

export function googleTokenRefused(c: Adc, s?: Store) {
  const key = sha256Hex(c.refresh_token);
  return s ? refused.get(s, key) : shimRefusals.has(key);
}

export async function googleToken(c: Adc, s?: Store) {
  if (googleTokenRefused(c, s)) return { refused: true, token: undefined, expiresIn: undefined };
  const key = sha256Hex(c.refresh_token);
  const pending = exchanges.get(key) ?? exchange(c);
  exchanges.set(key, pending);
  try {
    const answer = await pending;
    if (answer.refused) {
      if (s) refused.set(s, key, true);
      else shimRefusals.add(key);
    }
    return answer;
  } finally {
    if (exchanges.get(key) === pending) exchanges.delete(key);
  }
}

async function exchange(c: Adc) {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: c.client_id,
      client_secret: c.client_secret,
      refresh_token: c.refresh_token,
      grant_type: "refresh_token",
    }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => undefined);
  const body = z
    .object({ access_token: z.string().optional(), expires_in: z.number().optional(), error: z.string().optional() })
    .safeParse(await res?.json().catch(() => undefined)).data;
  return {
    refused: res?.status === 400 && /^invalid_(grant|rapt)$/.test(body?.error ?? ""),
    token: res?.ok ? body?.access_token : undefined,
    expiresIn: body?.expires_in,
  };
}

export const gcloud = defineLogin("gcloud", {
  async read(s) {
    const credentials = readText(adcFile());
    const login = adc(credentials);
    if (!credentials || !login) {
      return "gcloud has no application-default login (gcloud auth application-default login)";
    }
    const shared = s.get("login", "gcloud");
    const same = shared?.id === "gcloud" && adc(shared.credentials)?.refresh_token === login.refresh_token;
    const account =
      login.account || (same && shared.account) || (await googleEmail((await googleToken(login, s)).token));
    return { id: "gcloud", from: s.nodeId, account: account || "", credentials };
  },
  apply(l) {
    const file = adcFile();
    if (readText(file) === l.credentials) return;
    backupOriginal(file);
    atomicWrite(file, l.credentials);
  },
  async check(l, s) {
    const login = adc(l.credentials);
    return login && (await googleToken(login, s)).refused
      ? {
          problem:
            "Google ended the gcloud application-default login; run agentgate logins signin gcloud on a machine with a browser",
        }
      : {};
  },
  /** `gcloud auth application-default login`. Like Infisical's, its browser login answers on this machine's loopback:
   * gcloud opens the browser on macOS, and `url` gets the address. */
  async signIn(_s, o) {
    realHome("Signing in to Google Cloud");
    // gcloud's errors name the step that failed, never a token.
    await browserLogin("gcloud", ["auth", "application-default", "login"], o, {
      address: /https:\/\/accounts\.google\.com\/\S+(?=\s)/,
      missing: "install the Google Cloud CLI (gcloud) to sign in",
    });
    return undefined;
  },
});
