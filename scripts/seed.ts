// Fills this checkout's dev store with a copy of the live one, so the dev daemon has real accounts, MCP servers,
// projects, skills and activity to show:
//   bun scripts/seed.ts [--force] [--from <store>]     with the dev daemon stopped
// Everything a dev daemon could act on stays behind: logins, MCP secrets, env files, remote endpoint keys, peers, relay
// membership, handoffs, registered checkouts and other state of the machine. It must never refresh a real token, sync
// with a real machine, delete a real endpoint or link skills into a real repository. What is kept is listed here, so a
// new kind of record or table stays behind until someone decides it may come along.
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const RECORDS = ["account", "usage", "mcp", "skill", "project", "node", "setting", "tokens"];
const TABLES = [
  "records",
  "local_seq",
  "token_usage",
  "cursor_tokens",
  "antigravity_tokens",
  "token_records",
  "proxy_requests",
  "proxy_attempts",
];

/** The address without what may carry a credential: its user, password and query. */
function withoutCredentials(url: string) {
  const u = URL.parse(url);
  return u ? `${u.origin}${u.pathname}` : "https://configure.invalid/mcp";
}

function scrub(db: Database) {
  db.transaction(() => {
    db.run(`delete from records where kind not in (${RECORDS.map(() => "?").join(", ")})`, RECORDS);
    const tables = db
      .query("select name from sqlite_master where type = 'table' and name not like 'sqlite_%'")
      .all() as { name: string }[];
    for (const { name } of tables) if (!TABLES.includes(name)) db.run(`delete from "${name}"`);
    const change = (kind: string, edit: (data: any) => object) => {
      for (const row of db.query("select id, data from records where kind = ? and deleted = 0").all(kind) as {
        id: string;
        data: string;
      }[])
        db.run("update records set data = ? where kind = ? and id = ?", [
          JSON.stringify(edit(JSON.parse(row.data))),
          kind,
          row.id,
        ]);
    };
    change("mcp", ({ secrets: _s, headers: _h, env: _e, ...config }) => ({
      ...config,
      ...(config.url && { url: withoutCredentials(config.url) }),
      secrets: {},
    }));
    change("project", ({ remote: _r, files: _f, ...project }) => project);
  })();
  // What was deleted stays readable in the file's free pages until it is rewritten.
  db.run("vacuum");
  db.run("pragma wal_checkpoint(truncate)");
}

function die(message: string): never {
  console.error(message);
  process.exit(1);
}
const args = process.argv.slice(2);
const from = args.indexOf("--from");
const live = from < 0 ? join(homedir(), ".config/agentgate/agentgate.db") : resolve(args[from + 1]!);
const root = realpathSync(join(import.meta.dir, ".."));
if (!existsSync(join(root, ".git"))) die(`${root} is not a Git checkout.`);
if (!existsSync(live)) die(`No store at ${live}.`);
const target = join(root, ".agentgate/agentgate.db");
if (existsSync(target) && !args.includes("--force")) die(`${target} exists; pass --force to replace it.`);
// The port of a checkout's daemon (`dev_port` in daemon/kit/home.blood).
const url = `http://127.0.0.1:${17_000 + (Bun.hash.crc32(root) % 1000)}/api/status`;
if (
  await fetch(url).then(
    () => true,
    () => false,
  )
)
  die(`Stop the dev daemon at ${url} first.`);

for (const suffix of ["", "-wal", "-shm"]) rmSync(target + suffix, { force: true });
mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
// A read-only snapshot: the live daemon keeps writing while we copy, and nothing flows back.
const source = new Database(live, { readonly: true });
source.run(`vacuum into '${target.replaceAll("'", "''")}'`);
source.close();
const db = new Database(target);
scrub(db);
const count = (kind: string) =>
  (db.query("select count(*) as n from records where kind = ? and deleted = 0").get(kind) as { n: number }).n;
console.log(
  `Seeded ${target}: ${count("account")} accounts (signed out), ${count("mcp")} MCP servers (no secrets), ${count("project")} projects, ${count("skill")} skills.`,
);
db.close();
// Names the node and gives it a token of its own.
process.exit(
  Bun.spawnSync([join(import.meta.dir, "dev.sh"), "init", "--name", "dev"], { stdio: ["ignore", "inherit", "inherit"] })
    .exitCode ?? 1,
);
