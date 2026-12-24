// In-process Durable Object harness for testing relay/worker/shell.js against dist/relay.wasm on bun:sqlite.
import { Database } from "bun:sqlite";
// @ts-ignore plain JavaScript, with its Cloudflare imports answered by preload.ts
import relay, { RelayAdmission, RelayChannel, RelayGroup } from "./shell.js";

export type Config = {
  maxGroups: number;
  maxGroupBytes: number;
  retentionMs: number;
  groupsPerIpPerDay: number;
  groupRequestsPerMinute: number;
  failedAuthPerMinute: number;
  newGroupsDisabled: boolean;
};

const defaults: Config = {
  maxGroups: 1000,
  maxGroupBytes: 128 * 1024 * 1024,
  retentionMs: 180 * 86_400_000,
  groupsPerIpPerDay: 5,
  groupRequestsPerMinute: 600,
  failedAuthPerMinute: 20,
  newGroupsDisabled: false,
};

type Attached = { node: string; since: number };
/** A socket as a Durable Object has it. */
export class FakeSocket {
  readyState: number = WebSocket.OPEN;
  constructor(
    private to: { send(text: string): void; close(code: number, reason: string): void },
    private attached: Attached,
  ) {}
  deserializeAttachment() {
    return this.attached;
  }
  send(text: string) {
    this.to.send(text);
  }
  close(code: number, reason: string) {
    this.readyState = WebSocket.CLOSING;
    this.to.close(code, reason);
  }
}

/** The parts of a DurableObjectState the shell uses, on bun:sqlite. */
export function fakeState() {
  const db = new Database(":memory:");
  const state = {
    db,
    alarm: undefined as number | undefined,
    sockets: new Set<FakeSocket>(),
    setWebSocketAutoResponse() {},
    getWebSockets: () => [...state.sockets],
    storage: {
      sql: {
        exec: (query: string, ...args: (string | number | null)[]) => ({ raw: () => db.query(query).values(...args) }),
      },
      transactionSync: <T>(run: () => T): T => db.transaction(run)(),
      setAlarm: async (at: number) => void (state.alarm = at),
      deleteAlarm: async () => void (state.alarm = undefined),
      deleteAll: async () => {
        const tables = db.query("select name from sqlite_master where type = 'table'").all() as { name: string }[];
        for (const { name } of tables) db.run(`drop table "${name}"`);
      },
    },
  };
  return state;
}

const testable = (Base: any, now: () => number, env: Record<string, unknown>) =>
  class extends Base {
    constructor(ctx: unknown, envArg: unknown) {
      super(ctx, envArg);
    }
    get settings() {
      return Object.fromEntries(
        Object.entries(env).flatMap(([k, v]) => (k.startsWith("RELAY_") ? [[k, String(v)]] : [])),
      );
    }
    set settings(_) {}
    now() {
      return now();
    }
    accept({ since }: Attached) {
      return new Response(null, { status: 204, headers: { "x-agentgate-upgrade": String(since) } });
    }
  };

export function memoryRelay(overrides: Partial<Config> & { relayKey?: string; now?: () => number } = {}) {
  const cfg = { ...defaults, ...overrides };
  const now = overrides.now ?? Date.now;
  const env: Record<string, any> = {
    get RELAY_MAX_GROUPS() {
      return cfg.maxGroups;
    },
    get RELAY_GROUP_MAX_BYTES() {
      return cfg.maxGroupBytes;
    },
    get RELAY_RETENTION_DAYS() {
      return cfg.retentionMs / 86_400_000;
    },
    get RELAY_GROUPS_PER_IP_PER_DAY() {
      return cfg.groupsPerIpPerDay;
    },
    get RELAY_GROUP_REQUESTS_PER_MINUTE() {
      return cfg.groupRequestsPerMinute;
    },
    get RELAY_FAILED_AUTH_PER_MINUTE() {
      return cfg.failedAuthPerMinute;
    },
    get RELAY_DISABLE_NEW_GROUPS() {
      return cfg.newGroupsDisabled ? "1" : "0";
    },
    RELAY_CHANNEL_REQUESTS_PER_MINUTE: 100_000,
    RELAY_CHANNEL_MIB_PER_MINUTE: 100_000,
    ...(overrides.relayKey && { RELAY_KEY: overrides.relayKey }),
  };
  const objects = <T>(make: (name: string) => T) => {
    const all = new Map<string, T>();
    return { all, get: (name: string) => all.get(name) ?? (all.set(name, make(name)), all.get(name)!) };
  };

  const admissions = new (testable(RelayAdmission, now, env))(fakeState(), env);
  const admission = {
    reserve: (id: string, ip: string, limits?: { max: number; perIpPerDay: number }) =>
      admissions.reserve(id, ip, limits),
    release: (id: string) => admissions.release(id),
    count: () => admissions.step({ kind: "count" }).next.value as number,
  };
  const groups = objects(() => {
    const state = fakeState();
    return {
      core: new (testable(RelayGroup, now, env))(state, env),
      sql: { db: state.db },
      get alarm() {
        return state.alarm;
      },
    };
  });
  const channels = objects(() => {
    const state = fakeState();
    return { core: new (testable(RelayChannel, now, env))(state, env), sockets: state.sockets };
  });
  env.ADMISSION = { getByName: () => admission };
  env.GROUPS = { getByName: (name: string) => groups.get(name).core };
  env.CHANNELS = { getByName: (name: string) => channels.get(name).core };

  const app = { fetch: (req: Request): Promise<Response> => relay.fetch(req, env) };
  const fetch = (input: string, init?: RequestInit) => app.fetch(new Request(input, init));
  return { app, fetch, groups: groups.all, admission, config: cfg, channels: channels.all, channelOf: channels.get };
}
