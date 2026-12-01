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

const FACTORY_PORT = 4440;

export type FactoryHealth = {
  ok: boolean;
  version?: string;
  pid?: number;
  port?: number;
  tailnet?: { ip: string; name: string | null } | null;
};

/** Derives a machine's direct Factory HTTP origin from the connected daemon or its synced Tailscale URL. */
export function factoryOrigin(
  connection: Connection,
  data: { node: string; nodes: readonly { id: string; url?: string }[] },
  machine: string,
): string | null {
  const sourceUrl = machine === data.node ? connection.url : data.nodes.find((n) => n.id === machine)?.url;
  if (!sourceUrl) return null;
  try {
    const parsed = new URL(sourceUrl);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) return null;
    parsed.protocol = "http:";
    parsed.port = String(FACTORY_PORT);
    parsed.username = "";
    parsed.password = "";
    parsed.pathname = "/";
    parsed.search = "";
    parsed.hash = "";
    return parsed.origin;
  } catch {
    return null;
  }
}

/** Probes a machine's local skill-factory directly over HTTP (localhost or Tailscale) through Rust. */
export function factoryHealth(origin: string): Promise<FactoryHealth> {
  if (!native) return Promise.reject(new Error("Open the Agentgate native app to connect to your setup."));
  return invoke<FactoryHealth>("factory_health", { origin });
}

/** Builds the direct embed URL for a machine's Factory page. */
export function factoryEmbedUrl(origin: string, hash: string, theme: "light" | "dark"): string {
  const cleanHash = hash.startsWith("#") ? hash : `#${hash}`;
  return `${origin}/?embed=1&theme=${theme}${cleanHash}`;
}
