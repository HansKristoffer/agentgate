import type { HeldLoginId, LoginId, LoginRecord, SharedLoginId, SignInLoginId } from "@agentgate/protocol";
import type { Store, Stored } from "../store.ts";

/** A shared login as this node stores it. */
export type Login<Id extends LoginId = LoginId> = Stored<LoginRecord<Id>>;

/** Why a login in place on this machine does not work, asked of the service itself; nothing when it works or there is
 * no telling. `expired` names each Infisical profile that needs a new sign-in. Never holds a token. */
export type Health = { problem?: string; expired?: Record<string, string> };

/** A browser sign-in on the daemon's own machine: in a `terminal`, or from the app, where `url` gets the address to
 * open once the tool prints it. `profile` and `add` pick an Infisical profile. */
export type SignInOptions = {
  terminal?: boolean;
  signal?: AbortSignal;
  url?: (url: string) => void;
  profile?: string;
  add?: boolean;
};

interface Adapter<Id extends LoginId> {
  /** On every other machine: sign this machine in with the shared login. */
  apply(l: Login<Id>, s: Store): Promise<void> | void;
  /** Whether the login in place here works. */
  check?(l: Login<Id>, now: number): Promise<Health>;
  /** The tool undid or changed the login here, so it is applied again although the record did not change, on the
   * sharing machine too. */
  stale?(l: Login<Id>, s: Store): boolean;
  /** After every round and once the login is forgotten, with the record that is left, if any. */
  tidy?(s: Store, l: Login<Id> | undefined): void;
  /** Who it signs in as, for listings, when that is more than `account`. */
  shownAccount?(l: Login<Id>): string;
}

/** How agentgate shares one login. A login the catalog (LOGIN_KINDS) marks `signIn` must say how to sign in again:
 * the tool's browser login here, after which the login is shared again. It answers with what it signed in, when that
 * is more than the shared account (an Infisical profile). */
export type LoginAdapter<Id extends LoginId> = Adapter<Id> &
  /** On the machine sharing it: this machine's login as its record, or why it has none to share. A login the user
   * enters instead (the Infisical machine identity) has none. */
  (Id extends SharedLoginId ? { read(s: Store): Promise<LoginRecord<Id> | string> } : { read?: never }) &
  (Id extends SignInLoginId
    ? { signIn(s: Store, o: SignInOptions): Promise<string | undefined> }
    : { signIn?: never }) &
  (Id extends HeldLoginId ? { refresh: Refresh<Id> } : { refresh?: never });

/** A held login's refresh (LOGIN_KINDS `held`), run only by its holder (refreshLogin in logins.ts): the record with the
 * tokens the provider answered. A refresh token the provider refused throws InvalidGrant (credentials.ts). */
type Held<T> = T & { refreshToken: string; holder: string };
type Refresh<Id extends LoginId> = (l: Held<Login<Id>>, s: Store) => Promise<Held<LoginRecord<Id>>>;

/** Types an adapter by its login, so `read` and `apply` see that login's own record. */
export const defineLogin = <Id extends LoginId>(_id: Id, adapter: LoginAdapter<Id>) => adapter;
