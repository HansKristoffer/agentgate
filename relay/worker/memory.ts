// In-process Durable Object harness for testing relay/worker/shell.js against dist/relay.wasm on bun:sqlite.
import { Database } from "bun:sqlite";
// @ts-ignore plain JavaScript, with its Cloudflare imports answered by preload.ts
import relay, { RelayAdmission, RelayChannel, RelayGroup } from "./shell.js";

/** The parts of a DurableObjectState the shell uses, on bun:sqlite. */
function fakeState() {
  const db = new Database(":memory:");
  const sockets = new Set<object>();
  return {
    db,
    sockets,
    setWebSocketAutoResponse() {},
    getWebSockets: () => [...sockets],
    storage: {
      sql: {
        exec: (query: string, ...args: (string | number | null)[]) => ({ raw: () => db.query(query).values(...args) }),
      },
      transactionSync: <T>(run: () => T): T => db.transaction(run)(),
      setAlarm: async () => {},
    },
  };
}

export function memoryRelay() {
  const env: Record<string, unknown> = {};
  const objects = (Class: any) => {
    const all = new Map<string, any>();
    const getByName = (name: string) => all.get(name) ?? (all.set(name, new Class(fakeState(), env)), all.get(name));
    return { getByName };
  };
  const [groups, channels, admissions] = [objects(RelayGroup), objects(RelayChannel), objects(RelayAdmission)];
  Object.assign(env, { GROUPS: groups, CHANNELS: channels, ADMISSION: admissions });
  const fetch = (url: string, init?: RequestInit): Promise<Response> => relay.fetch(new Request(url, init), env);
  return { fetch, group: groups.getByName, channel: channels.getByName, admission: admissions.getByName("global") };
}
