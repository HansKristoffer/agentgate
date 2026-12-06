import { copyFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { atomicWrite } from "../files.ts";
import type { Store } from "../store.ts";
import { fileText, googleEmail, host, realHome } from "./host.ts";
import { defineLogin } from "./kind.ts";
import { outputLine } from "../runtime.ts";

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
    own = fileText(adcFile());
  } catch {
    // a dev daemon on the real home
  }
  const shared = s?.get("login", "gcloud");
  return adc(own) ?? adc(shared?.id === "gcloud" ? shared.credentials : undefined);
}
/** What Google's token endpoint answers to an application-default refresh token: an access token, or why not. */
export async function googleToken(c: z.infer<typeof adcSchema>) {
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
    status: res?.status,
    token: res?.ok ? body?.access_token : undefined,
    expiresIn: body?.expires_in,
    error: body?.error,
  };
}

export const gcloud = defineLogin("gcloud", {
  async read(s) {
    const credentials = fileText(adcFile());
    const login = adc(credentials);
    if (!credentials || !login) {
      return "gcloud has no application-default login (gcloud auth application-default login)";
    }
    const shared = s.get("login", "gcloud");
    const same = shared?.id === "gcloud" && adc(shared.credentials)?.refresh_token === login.refresh_token;
    const account = login.account || (same && shared.account) || (await googleEmail((await googleToken(login)).token));
    return { id: "gcloud", from: s.nodeId, account: account || "", credentials };
  },
  apply(l) {
    const file = adcFile();
    if (fileText(file) === l.credentials) return;
    if (existsSync(file) && !existsSync(`${file}.before-agentgate`)) copyFileSync(file, `${file}.before-agentgate`);
    atomicWrite(file, l.credentials);
  },
  async check(l) {
    const login = adc(l.credentials);
    const answer = login ? await googleToken(login) : undefined;
    return answer?.status === 400 && /^invalid_(grant|rapt)$/.test(answer.error ?? "")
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
    let printed = "";
    let report = o.url;
    const login = await host.gcloud(["auth", "application-default", "login"], {
      terminal: o.terminal,
      signal: o.signal,
      timeout: 11 * 60_000,
      stderr: (text) => {
        const url = (printed += text).match(/(https:\/\/accounts\.google\.com\/\S+)\s/)?.[1];
        if (url && report) {
          report(url);
          report = undefined;
        }
      },
    });
    if (!login) throw new Error("install the Google Cloud CLI (gcloud) to sign in");
    if (!login.ok) {
      // gcloud's errors name the step that failed, never a token.
      const last = outputLine(printed, { cap: 200 });
      throw new Error(last ? `the gcloud login did not finish: ${last}` : "the gcloud login did not finish");
    }
    return undefined;
  },
});
