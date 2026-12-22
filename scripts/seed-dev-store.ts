// Seeds this checkout's dev store from a scrubbed copy of the live one, so the dev daemon has real
// accounts, MCP servers, projects, skills and activity to show. Credentials, shared logins, MCP secrets, env files,
// remote endpoint keys, peers, relay membership, registered checkouts and other node-local state stay behind: the dev
// daemon must never refresh a real token, sync with a real machine, delete a real endpoint, or link skills into a real
// repository.
// Usage, with the dev daemon stopped: bun scripts/seed-dev-store.ts [--force]
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  CONFIG_DIR,
  DEV,
  type Kind,
  LOCAL_URL,
  NODE_PROTOCOL,
  SECRET_KINDS,
  Store,
} from "../apps/agentgate/src/store.ts";

/** Drops everything a dev daemon must not act on: secrets, peers, relay membership, node-local state and MCP secrets. */
export function scrubDevStore(s: Store) {
  s.transaction(() => {
    s.db.run(`delete from records where kind in (${SECRET_KINDS.map(() => "?").join(", ")})`, SECRET_KINDS);
    s.db.run("delete from peers");
    s.db.run("delete from local");
    // Node-local tables. A handoff in flight on the live machine would otherwise resume in the dev daemon on start.
    for (const table of ["relay_counters", "relay_pending", "handoffs"]) s.db.run(`delete from ${table}`);

    for (const row of s.db.query("select id, data from records where kind = 'mcp' and deleted = 0").all() as {
      id: string;
      data: string;
    }[]) {
      const { secrets: _secrets, headers: _headers, env: _env, ...config } = JSON.parse(row.data);
      s.db.run("update records set data = ? where kind = 'mcp' and id = ?", [
        JSON.stringify({ ...config, ...(config.url && { url: withoutCredentials(config.url) }), secrets: {} }),
        row.id,
      ]);
    }
    for (const row of s.db.query("select id, data from records where kind = 'project' and deleted = 0").all() as {
      id: string;
      data: string;
    }[]) {
      const { remote: _remote, files: _files, ...project } = JSON.parse(row.data);
      s.db.run("update records set data = ? where kind = 'project' and id = ?", [JSON.stringify(project), row.id]);
    }

    s.setLocal("node", "dev");
    s.setLocal("adminToken", crypto.randomUUID().replace(/-/g, ""));
    s.put("node", "dev", { id: "dev", alwaysOn: false, protocol: NODE_PROTOCOL });
  });
  // What was deleted stays readable in the file's free pages until it is rewritten.
  s.db.run("vacuum");
  s.db.run("pragma wal_checkpoint(truncate)");
}

/** The address without what may carry a credential: its user, password and query. */
function withoutCredentials(url: string) {
  const u = URL.parse(url);
  return u ? `${u.origin}${u.pathname}` : "https://configure.invalid/mcp";
}

async function main() {
  const die = (message: string) => {
    console.error(message);
    process.exit(1);
  };
  if (!DEV) die("Run this from a checkout without AGENTGATE_HOME set; it only writes a checkout's dev store.");
  const live = join(homedir(), ".config", "agentgate", "agentgate.db");
  if (!existsSync(live)) die(`No live store at ${live}.`);
  const daemonRunning = await fetch(`${LOCAL_URL}/api/status`).then(
    () => true,
    () => false,
  );
  if (daemonRunning) die(`Stop the dev daemon at ${LOCAL_URL} first.`);

  const target = join(CONFIG_DIR, "agentgate.db");
  if (existsSync(target) && !Bun.argv.includes("--force")) die(`${target} exists; pass --force to replace it.`);

  for (const suffix of ["", "-wal", "-shm"]) rmSync(target + suffix, { force: true });
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  // A read-only snapshot: the live daemon keeps writing while we copy, and nothing flows back.
  const source = new Database(live, { readonly: true });
  source.run(`vacuum into '${target.replaceAll("'", "''")}'`);
  source.close();

  const s = new Store(target);
  scrubDevStore(s);
  const count = (kind: Kind) => s.list(kind).length;
  console.log(
    `Seeded ${target}: ${count("account")} accounts (signed out), ${count("mcp")} MCP servers (no secrets), ${count("project")} projects, ${count("skill")} skills.`,
  );
  s.close();
}

if (import.meta.main) await main();
