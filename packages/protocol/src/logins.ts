import { z } from "zod";
import { projectIdSchema } from "./skills.ts";

/**
 * The logins agentgate shares between machines: what each is called, what it can do, and the record every node keeps
 * of it. This catalog is the one list of them. The daemon's adapter for each (apps/agentgate/src/logins/) and the
 * app's Shared logins panel follow it, so a login added here without an adapter does not compile.
 */
interface LoginKind<Id extends string> {
  name: string;
  /** Read from this machine's own tool by `logins share`; otherwise entered, as the Infisical machine identity is. */
  shared: boolean;
  /** The node protocol every node must run before the record syncs, since older nodes reject it (NODE_PROTOCOL in
   * apps/agentgate/src/store.ts). Absent for logins every supported node knows. */
  since?: number;
  /** Signing in again in a browser on the daemon's own machine fixes it once it stops working. */
  signIn?: true;
  /** Its refresh token rotates, so one node, the record's `holder`, refreshes it for every machine and the others never
   * do; the record then carries `token`, `expiresAt` (ms), `refreshToken`, `holder` and `needsLogin`. */
  held?: true;
  /** The record every node keeps, made by `loginRecord` with the same id. Every field is a secret except `account`,
   * which the app shows, and `from`, the node that shared it. */
  record: z.ZodType<{ id: Id; from: string; account: string }>;
}

/** A login record's schema: its id, the node that shared it, and its own fields. */
const loginRecord = <Id extends string, Shape extends z.ZodRawShape>(id: Id, shape: Shape) =>
  z.object({ id: z.literal(id), from: z.string().min(1).max(512) }).extend(shape);
/** Checks that each login's record carries its own id. */
const defineLogins = <const T extends { [Id in keyof T]: LoginKind<Id & string> }>(kinds: T) => kinds;

/** An Infisical CLI keyring file name, which comes from another machine and becomes a file name there. */
const keyringName = z
  .string()
  .min(1)
  .max(320)
  .regex(/^[^/\\\0]+$/)
  .refine((a) => a !== "." && a !== "..");
const keyringEntry = z
  .string()
  .min(1)
  .max(64 * 1024);
const parses = (check: (value: unknown) => boolean) => (text: string) => {
  try {
    return check(JSON.parse(text));
  } catch {
    return false;
  }
};
/** An OpenCode credential or integration id, which goes on OpenCode's command line, so it can never read as a flag. */
export const OPENCODE_ID = /^[A-Za-z0-9_][\w.:@-]{0,255}$/;
const opencodeId = z.string().regex(OPENCODE_ID);

export const LOGIN_KINDS = defineLogins({
  github: {
    name: "GitHub",
    shared: true,
    record: loginRecord("github", { account: z.string().max(320), token: z.string().min(1).max(4096) }),
  },
  infisical: {
    name: "Infisical",
    shared: true,
    signIn: true,
    record: loginRecord("infisical", {
      /** The default profile's email, which names its keyring file in a config from before profiles. */
      account: keyringName,
      config: z
        .string()
        .max(64 * 1024)
        .refine(parses((c) => !!c)),
      /** The default profile's session, all an older node reads. */
      keyring: keyringEntry,
      /** Every shared profile's session by profile name, the name of its keyring file. Written only once every node runs
       * node protocol 13, since older daemons drop it (INFISICAL_PROFILES_PROTOCOL in logins/infisical.ts). */
      sessions: z
        .record(keyringName, keyringEntry)
        .refine((r) => Object.keys(r).length <= 50, "more than 50 Infisical profiles")
        .optional(),
      /** The profile the sharing machine binds each repository to (`infisical profile bind`), which every machine binds
       * its checkouts and worktrees of it to. Written with `sessions`. */
      repos: z
        .record(projectIdSchema, keyringName)
        .refine((r) => Object.keys(r).length <= 1000, "more than 1000 Infisical repository bindings")
        .optional(),
    }),
  },
  "infisical-identity": {
    name: "Infisical machine identity",
    shared: false,
    /** An Infisical machine identity (Universal Auth); `account` is its client id. */
    record: loginRecord("infisical-identity", {
      account: z.string().max(512),
      clientSecret: z.string().min(1).max(4096),
      siteUrl: z.string().url().max(2048),
    }),
  },
  opencode: {
    name: "OpenCode",
    shared: true,
    /** OpenCode's API keys (`opencode auth export`); `account` names their providers. */
    record: loginRecord("opencode", {
      account: z.string().max(320),
      credentials: z
        .array(
          z.object({
            id: opencodeId,
            integrationID: opencodeId,
            label: z.string().max(256),
            active: z.boolean(),
            key: z.string().min(1).max(4096),
          }),
        )
        .min(1)
        .max(64),
    }),
  },
  antigravity: {
    name: "Antigravity",
    shared: true,
    /** The Antigravity CLI's (agy) Google OAuth refresh token; `account` is its Google account when known. */
    record: loginRecord("antigravity", {
      account: z.string().max(320),
      refreshToken: z.string().min(1).max(4096),
      authMethod: z.string().max(64),
      /** The rest of agy's saved login besides its token, such as a Gemini Enterprise (Business) sign-in's Google Cloud
       * project and tier, without which agy treats that login as signed out. Written once every node seen in a day
       * runs node protocol 18, since older daemons drop it (SAVED_PROTOCOL in logins/antigravity.ts). */
      saved: z
        .record(z.string(), z.unknown())
        .refine((r) => JSON.stringify(r).length <= 64 * 1024, "agy's saved login is over 64 KiB")
        .optional(),
    }),
  },
  vercel: {
    name: "Vercel",
    shared: true,
    since: 16,
    held: true,
    /** The Vercel CLI's OAuth login. Vercel rotates the refresh token on every refresh and revokes the old one, so one
     * node, `holder`, refreshes it for every machine (credentials.ts), and every machine's CLI gets the access token
     * alone. A record from 0.46.0 has no refresh token: its sharing node's own CLI renewed it. */
    record: loginRecord("vercel", {
      account: z.string().max(320),
      token: z.string().min(1).max(4096),
      /** When `token` expires, in milliseconds; a record from 0.46.0 has seconds, read as milliseconds here. Absent for
       * a token that does not expire. */
      expiresAt: z
        .number()
        .int()
        .positive()
        .transform((at) => (at < 1e11 ? at * 1000 : at))
        .optional(),
      refreshToken: z.string().min(1).max(4096).optional(),
      holder: z.string().min(1).max(512).optional(),
      /** Vercel refused the refresh token: someone has to run vercel login and share it again. */
      needsLogin: z.boolean().optional(),
    }),
  },
  gcloud: {
    name: "Google Cloud (application default)",
    shared: true,
    since: 15,
    signIn: true,
    /** gcloud's application-default credentials file, as JSON text; `account` is its Google account when known. */
    record: loginRecord("gcloud", {
      account: z.string().max(320),
      credentials: z
        .string()
        .max(16 * 1024)
        .refine(parses((c) => (c as { type?: unknown } | null)?.type === "authorized_user")),
    }),
  },
});

export type LoginId = keyof typeof LOGIN_KINDS;
export const loginIds = Object.keys(LOGIN_KINDS) as [LoginId, ...LoginId[]];
export const loginIdSchema = z.enum(loginIds);
/** The logins whose catalog entry has `Flag`. */
type LoginIdWith<Flag> = { [K in LoginId]: (typeof LOGIN_KINDS)[K] extends Flag ? K : never }[LoginId];
/** Read from this machine's own tools by `logins share`. */
export type SharedLoginId = LoginIdWith<{ shared: true }>;
/** Renewed by a browser sign-in on the daemon's own machine. */
export type SignInLoginId = LoginIdWith<{ signIn: true }>;
/** Refreshed by one holder for every machine. */
export type HeldLoginId = LoginIdWith<{ held: true }>;
export const isSharedLogin = (id: LoginId): id is SharedLoginId => LOGIN_KINDS[id].shared;
export const isSignInLogin = (id: LoginId): id is SignInLoginId => "signIn" in LOGIN_KINDS[id];
export const isHeldLogin = (id: LoginId): id is HeldLoginId => "held" in LOGIN_KINDS[id];
/** In catalog order, the order `logins share` reads them in. */
export const sharedLoginIds = loginIds.filter(isSharedLogin);
export const signInLoginIds = loginIds.filter(isSignInLogin);

type RecordSchema = (typeof LOGIN_KINDS)[LoginId]["record"];
/** A shared login as every node stores it (the `login` record kind). */
export const loginSchema = z.discriminatedUnion(
  "id",
  loginIds.map((id) => LOGIN_KINDS[id].record) as [RecordSchema, ...RecordSchema[]],
);
/** One login's record, or with no id any login's. */
export type LoginRecord<Id extends LoginId = LoginId> = Id extends LoginId
  ? z.infer<(typeof LOGIN_KINDS)[Id]["record"]>
  : never;
