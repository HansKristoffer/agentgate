import { useEffect, useState } from "react";
import { changesSchema, TOPICS, type Connection, type Topic } from "@agentgate/protocol";
import { native, request } from "./api.ts";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A counter per topic that goes up when the daemon says that topic changed; `useDaemon` reloads on the ones it names. */
export type Versions = Record<Topic, number>;
const none = Object.fromEntries(TOPICS.map((t) => [t, 0])) as Versions;
type Snapshot = ReturnType<typeof changesSchema.parse>;

/** Counters only have meaning within one daemon run. Its token starts with a fresh boot id after every restart.
 * A topic either answer leaves out counts as moved. Topics this build does not know are ignored. */
export function moved(before: Snapshot, after: Snapshot) {
  if (before.token === after.token) return [];
  if (before.token.split(".")[0] !== after.token.split(".")[0]) return TOPICS;
  return TOPICS.filter(
    (t) =>
      before.versions[t] === undefined || after.versions[t] === undefined || before.versions[t] !== after.versions[t],
  );
}

/**
 * The daemon's changes from `GET /api/changes`, so reads follow them as they happen instead of on their next poll.
 * A daemon without the route answers 404, and the reads' own intervals are all there is.
 */
export function useChanges(connection: Connection, enabled: boolean) {
  const [versions, setVersions] = useState(none);
  useEffect(() => {
    if (!native || !enabled) return;
    let stopped = false;
    void (async () => {
      let last: Snapshot | undefined;
      let retry = 0;
      while (!stopped) {
        try {
          const query = last ? `&after=${encodeURIComponent(last.token)}` : "";
          const next = changesSchema.parse(await request<unknown>(connection, `/changes?wait=25${query}`));
          if (stopped) return;
          const topics = last ? moved(last, next) : retry ? TOPICS : [];
          if (topics.length) setVersions((v) => ({ ...v, ...Object.fromEntries(topics.map((t) => [t, v[t] + 1])) }));
          last = next;
          retry = 0;
          // A burst of changes, such as a sync, refreshes at most twice a second.
          await pause(500);
        } catch {
          if (stopped) return;
          // Reconnect with an immediate snapshot so a failed read recovers even on a quiet daemon.
          last = undefined;
          retry = retry ? Math.min(30_000, retry * 2) : 1000;
          await pause(retry);
        }
      }
    })();
    return () => {
      stopped = true;
    };
  }, [connection, enabled]);
  return versions;
}
