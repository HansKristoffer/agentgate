import {
  API_VERSION,
  LOGIN_KINDS,
  statusSchema,
  type Connection,
  type DesktopStatus,
  type SignInLoginId,
} from "@agentgate/protocol";
import type { ControlOps } from "@agentgate/protocol/control";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";

export const native = isTauri();
export function request<T>(connection: Connection, path: string, method = "GET", body?: unknown): Promise<T> {
  if (!native) return Promise.reject(new Error("Open the Agentgate native app to connect to your setup."));
  return invoke<T>("api_request", { connection, path, method, body });
}
/** One control operation by its name, the CLI words, with the input and result `ControlOps` gives it. A refusal
 * rejects with its reason. */
export const control = <N extends keyof ControlOps>(
  connection: Connection,
  name: N,
  input: ControlOps[N]["input"],
): Promise<ControlOps[N]["result"]> =>
  request<ControlOps[N]["result"]>(connection, `/ops/${encodeURIComponent(name)}`, "POST", input);
export async function status(connection: Connection) {
  const data = await request<unknown>(connection, "/status");
  if (!data || typeof data !== "object" || !("apiVersion" in data) || data.apiVersion !== API_VERSION)
    throw new Error("This daemon uses a different API version. Update Agentgate on both machines.");
  const parsed = statusSchema.safeParse(data);
  if (!parsed.success)
    throw new Error("The daemon returned incompatible status data. Update Agentgate on both machines.");
  return parsed.data;
}
export const openExternal = (url: string) => openUrl(url);
/** What to tell the user once a login's browser sign-in has started. */
export const signInStarted = (id: SignInLoginId) =>
  `Finish signing in to ${LOGIN_KINDS[id].name} in your browser. Every machine signs in with it once you're done.`;
/** Starts a login's browser sign-in on the daemon's own machine, which then shares it with every machine. Infisical
 * takes a `profile` (by default the next one that expired), or with `add` another account or organization as that new
 * profile. */
export async function signInTo(connection: Connection, id: SignInLoginId, body?: { profile: string; add?: boolean }) {
  const r = await request<{ url?: string; opened: boolean }>(connection, `/logins/${id}/signin`, "POST", body);
  if (r.url && !r.opened) await openExternal(r.url);
}
/** The commands `local_action` in src-tauri/src/lib.rs runs with this machine's own CLI. */
export type LocalAction =
  "install" | "start" | "stop" | "setup" | "primary-on" | "primary-off" | "mcp-on" | "mcp-off" | "admin-token";
export const localAction = (action: LocalAction, connection: Connection) =>
  invoke<string>("local_action", { action, connection });
export const localConnection = () => invoke<Connection>("local_connection");
export const loadConnection = () => invoke<Connection>("load_connection");
export const saveConnection = (connection: Connection) => invoke<void>("save_connection", { connection });
export const backupFile = (connection: Connection, path: string, secrets: boolean) =>
  invoke<void>("export_backup", { connection, path, secrets });
export const restoreFile = (connection: Connection, path: string) =>
  invoke<{ restored: number }>("import_backup", { connection, path });
export const desktopStatus = (connection: Connection) => request<DesktopStatus>(connection, "/desktop");

export type FactoryHealth = {
  ok: boolean;
  version?: string;
  pid?: number;
  port?: number;
  tailnet?: { ip: string; name: string | null } | null;
};

/** Probes a machine's local skill-factory via the connected daemon (locally, over Tailscale, or through the relay). */
export const factoryHealth = (connection: Connection, node: string) =>
  request<FactoryHealth>(connection, `/factory-proxy/${encodeURIComponent(node)}/health`);

/** Encodes a node id into the RFC-safe lowercase `n-<hex>` host used by Tauri's `factory://` URI scheme handler. */
export function factoryEmbedUrl(node: string, hash: string, theme: "light" | "dark"): string {
  const bytes = new TextEncoder().encode(node);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  const cleanHash = hash.startsWith("#") ? hash : `#${hash}`;
  return `factory://n-${hex}/?embed=1&theme=${theme}${cleanHash}`;
}
