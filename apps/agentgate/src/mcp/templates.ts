import type { Data, McpInstance } from "../store.ts";

/** A one-click server: a hosted MCP URL (login happens through its OAuth), or a local command. */
export interface Preset {
  id: string;
  label: string;
  url?: string;
  command?: string;
  args?: string[];
  mode?: McpInstance["mode"];
  note?: string;
  /** A heading the app lists the preset under, e.g. a vendor with several servers. */
  group?: string;
}

const GCLOUD = "uses the gcloud login from Shared logins; its quota project pays for the calls";

// Each hosted URL was checked to offer MCP OAuth with dynamic client registration (2026-09-30).
export const presets: Preset[] = [
  { id: "posthog", label: "PostHog", url: "https://mcp.posthog.com/mcp" },
  { id: "linear", label: "Linear", url: "https://mcp.linear.app/mcp" },
  { id: "sentry", label: "Sentry", url: "https://mcp.sentry.dev/mcp" },
  { id: "notion", label: "Notion", url: "https://mcp.notion.com/mcp" },
  { id: "supabase", label: "Supabase", url: "https://mcp.supabase.com/mcp" },
  { id: "stripe", label: "Stripe", url: "https://mcp.stripe.com" },
  { id: "vercel", label: "Vercel", url: "https://mcp.vercel.com" },
  { id: "cloudflare", label: "Cloudflare", url: "https://mcp.cloudflare.com/mcp" },
  { id: "neon", label: "Neon", url: "https://mcp.neon.tech/mcp" },
  { id: "railway", label: "Railway", url: "https://mcp.railway.com" },
  { id: "context7", label: "Context7", url: "https://mcp.context7.com/mcp" },
  // A workspace answers only on its own region's server (checked 2026-12-03); AU workspaces have none yet.
  {
    id: "intercom",
    label: "Intercom (US)",
    url: "https://mcp.intercom.com/mcp",
    note: "workspaces on app.intercom.com",
  },
  {
    id: "intercom-eu",
    label: "Intercom (EU)",
    url: "https://mcp.eu.intercom.com/mcp",
    note: "workspaces on app.eu.intercom.com",
  },
  // Figma's hosted server (mcp.figma.com) registers only clients on its allowlist, and refuses agentgate
  // (checked 2026-11-30). The desktop app's server needs no login: each node reaches the Figma app on itself.
  {
    id: "figma",
    label: "Figma",
    url: "http://127.0.0.1:3845/mcp",
    note: "the Figma desktop app on this machine: open a file, switch to Dev Mode and enable the desktop MCP server",
  },
  // Shopify's documented server is local: its docs and Admin/Storefront API schemas, no login.
  {
    id: "shopify",
    label: "Shopify",
    command: "npx",
    args: ["-y", "@shopify/dev-mcp@latest"],
    note: "Shopify docs and API schemas",
  },
  // Signs in with the Infisical machine identity set under Shared logins (infisicalMcpEnv in logins.ts).
  {
    id: "infisical",
    label: "Infisical",
    command: "npx",
    args: ["-y", "@infisical/mcp"],
    note: "uses the Infisical machine identity from Shared logins",
  },
  {
    id: "filesystem",
    label: "Filesystem",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
    mode: "perSession",
    note: "runs in each session's worktree",
  },
  // Firebase's server is local and uses the machine's `firebase login`; in the worktree it finds the repo's firebase.json.
  {
    id: "firebase",
    label: "Firebase",
    group: "Google",
    command: "npx",
    args: ["-y", "firebase-tools@latest", "mcp"],
    mode: "perSession",
    note: "runs in each session's worktree and signs in with firebase login on each machine",
  },
  // Google's hosted servers sign in with the shared gcloud login (google.ts), not MCP OAuth.
  { id: "firestore", label: "Firestore", group: "Google", url: "https://firestore.googleapis.com/mcp", note: GCLOUD },
  {
    id: "cloud-logging",
    label: "Cloud Logging",
    group: "Google",
    url: "https://logging.googleapis.com/mcp",
    note: GCLOUD,
  },
  {
    id: "developer-knowledge",
    label: "Developer Knowledge",
    group: "Google",
    url: "https://developerknowledge.googleapis.com/mcp",
    note: GCLOUD,
  },
  { id: "cloud-cli", label: "Cloud CLI", group: "Google", url: "https://cloudcli.googleapis.com/mcp", note: GCLOUD },
];

export const preset = (id: string) => presets.find((p) => p.id === id);

export const validId = (id: string) => /^[a-z0-9][a-z0-9_-]*$/i.test(id);

/** `Name: value` lines (or `name=value` pairs) into a header map. */
export function parseHeaders(text: string | string[] = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of (Array.isArray(text) ? text : text.split("\n")).map((l) => l.trim()).filter(Boolean)) {
    const m = line.match(/^([^:=\s]+)\s*[:=]\s*(.*)$/);
    if (!m) throw new Error(`bad header: ${line} (use Name: value)`);
    const name = m[1]!;
    const value = m[2]!;
    // Headers throws on a name or value HTTP does not allow, which is the check here.
    new Headers().set(name, value);
    out[name] = value;
  }
  return out;
}

/** Build an instance record from a URL or a command. */
export function newInstance(o: {
  id: string;
  template?: string;
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  mode?: McpInstance["mode"];
}): Data<"mcp"> {
  if (!validId(o.id)) throw new Error("name: letters, digits, - and _ (it becomes the tool prefix)");
  const base = { id: o.id, template: o.template ?? "custom", secrets: {}, fields: {} };
  if (o.url) {
    const url = new URL(o.url.trim()); // throws on a bad URL
    if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))
      throw new Error("use an https:// URL");
    return { ...base, transport: "http", mode: "shared", url: url.href, headers: o.headers ?? {} };
  }
  if (!o.command) throw new Error("a URL or a command is required");
  return { ...base, transport: "stdio", mode: o.mode ?? "shared", command: o.command, args: o.args ?? [] };
}

export function fromPreset(p: Preset, id = p.id): Data<"mcp"> {
  return newInstance({ id, template: p.id, url: p.url, command: p.command, args: p.args, mode: p.mode });
}

/** A server's address without what may carry a credential: the query, the user and password. */
export function readableEndpoint(url?: string) {
  if (!url) return "Local command";
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return "HTTP server";
  }
}

// Older instances may use `{{x}}` / `{{secret.x}}` placeholders filled from fields and secrets.
const fill = (s: string, inst: McpInstance) =>
  s.replace(
    /\{\{(secret\.)?(\w+)\}\}/g,
    (_, secret: string | undefined, key: string) => (secret ? inst.secrets[key] : inst.fields[key]) ?? "",
  );

const fillAll = (o: Record<string, string> | undefined, inst: McpInstance) => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(o ?? {})) {
    const f = fill(v, inst);
    if (f && !/^Bearer\s*$/.test(f)) out[k] = f; // drop headers whose optional value was left empty
  }
  return out;
};

/** The instance with every placeholder filled in, ready to connect. */
export function resolve(inst: McpInstance) {
  return {
    ...inst,
    url: inst.url && fill(inst.url, inst),
    headers: fillAll(inst.headers, inst),
    env: fillAll(inst.env, inst),
    args: (inst.args ?? []).map((a) => fill(a, inst)),
  };
}
