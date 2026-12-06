import { Store } from "../../src/store.ts";

/** An in-memory store for the node `name`. */
export function memStore(name: string) {
  const s = new Store(":memory:");
  s.setLocal("node", name);
  return s;
}

/** Everything `from` has, merged into `to` as a full pull would. */
export function copyRecords(from: Store, to: Store) {
  for (const r of from.changePage(0).records) to.merge(r);
}

/** `s` lists `node` as a paired peer at `url`, as `agentgate pair` leaves it. */
export function addPeer(s: Store, node: string, url = "http://unused", token = "tok", lastSeen: number | null = null) {
  s.db.run("insert or replace into peers values (?, ?, ?, 0, ?)", [node, url, token, lastSeen]);
}
