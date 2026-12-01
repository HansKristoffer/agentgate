import { Database, SQLiteError } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { sleep } from "../runtime.ts";
import { splitLines } from "./session.ts";

/** A thread that comes back to a machine reuses the T3 Code thread it had there, which lacks the messages it got
 * elsewhere. T3 Code cannot add history to an existing thread (its session import only creates threads), so these are
 * written into T3 Code's own SQLite state, the way that import writes them: per message a `message.updated` and a
 * `turn-item.updated` event, their projection rows and turn-item position, and the projection high-water mark, in one
 * transaction. Upstream T3 Code does not support this; the `t3HandoffHistory` setting turns it off. */

export class HistoryError extends Error {}

interface SessionMessage {
  role: "user" | "assistant";
  text: string;
  createdAt: string;
}

/** T3's session import keeps this many messages of a session. */
const MAX_MESSAGES = 200;
const PREFIX = "agentgate-handoff";
/** T3 sends a moved thread's first message with its context handoff for the agent in front of what the user wrote. */
const HANDOFF_CONTEXT = "Context handoff (";
const USER_MESSAGE = "\n\nUser message:\n";

const block = z.object({ type: z.string(), text: z.string().nullish() }).passthrough();
const textOf = (content: string | z.infer<typeof block>[] | null | undefined) =>
  typeof content === "string"
    ? content.trim()
    : (content ?? [])
        .filter((b) => b.type === "text" || b.type === "input_text" || b.type === "output_text")
        .map((b) => b.text?.trim() ?? "")
        .filter(Boolean)
        .join("\n");

const claudeRecord = z
  .object({
    type: z.string(),
    isSidechain: z.boolean().nullish(),
    isMeta: z.boolean().nullish(),
    isCompactSummary: z.boolean().nullish(),
    timestamp: z.string().nullish(),
    message: z
      .object({ content: z.union([z.string(), z.array(block)]).nullish() })
      .passthrough()
      .nullish(),
  })
  .passthrough();

const codexRecord = z
  .object({
    type: z.string(),
    timestamp: z.string().nullish(),
    payload: z
      .object({
        type: z.string().nullish(),
        role: z.string().nullish(),
        message: z.string().nullish(),
        content: z.array(block).nullish(),
        internal_chat_message_metadata_passthrough: z
          .object({ turn_id: z.string().nullish() })
          .passthrough()
          .nullish()
          .catch(null),
      })
      .passthrough()
      .nullish(),
  })
  .passthrough();

type Visible = { role: SessionMessage["role"]; body: string; at?: string | null };
/** Reads a provider's transcript record by record into what T3's session import shows; `end` gives what is left. */
type Reader = { record(json: unknown): Visible[]; end(): Visible[] };

const readers: Record<string, () => Reader> = {
  claudeAgent: () => ({
    record(json) {
      const r = claudeRecord.safeParse(json).data;
      // Sub-agent, meta and compaction records are not part of the conversation T3 shows.
      if (!r || r.isSidechain || r.isMeta || r.isCompactSummary) return [];
      if (r.type !== "user" && r.type !== "assistant") return [];
      return [{ role: r.type, body: textOf(r.message?.content), at: r.timestamp }];
    },
    end: () => [],
  }),
  codex: codexReader,
};

/** Codex records a typed message twice, as a `user_message` event and a user `message` item, and adds items of its own
 * (AGENTS.md, a delegated task's prompt). Like T3's import, a turn shows each event, and an item only when no event in
 * its turn repeats an item of the same turn id, and no event before it in the turn says the same. A turn ends at the
 * assistant's reply, so its messages wait until then. */
function codexReader(): Reader {
  type Entry = Visible & { item?: { turnId?: string | null } };
  let turn: Entry[] = [];
  const flush = () => {
    const said = new Set(turn.filter((e) => !e.item).map((e) => e.body));
    const repeated = new Set(turn.flatMap((e) => (e.item?.turnId && said.has(e.body) ? [e.item.turnId] : [])));
    const shown: Entry[] = [];
    for (const e of turn) {
      if (e.item) {
        if (e.item.turnId && repeated.has(e.item.turnId)) continue;
        if (shown.some((o) => !o.item && o.body === e.body)) continue;
      } else {
        const copy = shown.findLastIndex((o) => o.item && o.body === e.body);
        if (copy >= 0) shown.splice(copy, 1);
      }
      shown.push(e);
    }
    turn = [];
    return shown.map(({ item: _item, ...m }) => m);
  };
  return {
    record(json) {
      const r = codexRecord.safeParse(json).data;
      const p = r?.payload;
      if (!r || !p) return [];
      if (r.type === "event_msg" && p.type === "user_message") {
        const body = p.message?.trim();
        if (body) turn.push({ role: "user", body, at: r.timestamp });
        return [];
      }
      if (r.type !== "response_item" || p.type !== "message") return [];
      const body = textOf(p.content);
      if (p.role === "user" && body)
        turn.push({
          role: "user",
          body,
          at: r.timestamp,
          item: { turnId: p.internal_chat_message_metadata_passthrough?.turn_id },
        });
      if (p.role !== "assistant") return [];
      return [...flush(), { role: "assistant", body, at: r.timestamp }];
    },
    end: flush,
  };
}

/** The complete records in a session file. Claude Code and Codex only append, so a count marks what a thread had. */
export async function sessionLines(file: Blob): Promise<number> {
  let count = 0;
  for await (const bytes of file.stream())
    for (let i = bytes.indexOf(10); i >= 0; i = bytes.indexOf(10, i + 1)) count++;
  return count;
}

/** The messages T3's import would show for the records after the first `from`; undefined when the file has fewer
 * records, because then it was rewritten and what is new is unknown. */
export async function sessionMessages(
  file: Blob,
  from: number,
  now: string,
  driver = "claudeAgent",
): Promise<SessionMessage[] | undefined> {
  const reader = readers[driver]?.();
  if (!reader) throw new HistoryError(`${driver} sessions are not read here`);
  const messages: SessionMessage[] = [];
  const keep = (visible: Visible[]) => {
    for (const v of visible) {
      const message = sessionMessage(v, now);
      if (!message) continue;
      messages.push(message);
      // Only the newest MAX_MESSAGES are kept, as T3's own import keeps them.
      if (messages.length > MAX_MESSAGES) messages.shift();
    }
  };
  let pieces = 0;
  for await (const lines of splitLines(file))
    for (const line of lines) {
      if (pieces++ < from) continue;
      let json;
      try {
        json = JSON.parse(line);
      } catch {
        continue; // the empty piece after the last newline
      }
      keep(reader.record(json));
    }
  keep(reader.end());
  // One piece more than records: the one after the last newline.
  return pieces - 1 < from ? undefined : messages;
}

function sessionMessage(m: Visible, now: string): SessionMessage | undefined {
  let body = m.body;
  // T3 prefixes a moved thread's first message with its handoff context; the user's own text follows the last marker.
  if (m.role === "user" && body.startsWith(HANDOFF_CONTEXT) && body.includes(USER_MESSAGE)) {
    body = body.slice(body.lastIndexOf(USER_MESSAGE) + USER_MESSAGE.length).trim();
  }
  if (!body) return; // tool results and thinking
  const at = m.at && !Number.isNaN(Date.parse(m.at)) ? new Date(m.at).toISOString() : now;
  return { role: m.role, text: body, createdAt: at };
}

/** The database of the T3 Code agentgate is connected to: its state folder must belong to the server on that port. */
export function t3Database(stateDir: string, url: string | undefined): string {
  let port: unknown;
  try {
    port = JSON.parse(readFileSync(join(stateDir, "server-runtime.json"), "utf8")).port;
  } catch {
    throw new HistoryError(`T3 Code's state was not found in ${stateDir}`);
  }
  if (!url || String(port) !== new URL(url).port)
    throw new HistoryError(`the T3 Code at ${url} keeps its state outside ${stateDir}`);
  return join(stateDir, "statev2.sqlite");
}

/** The columns written or read, by table. A T3 Code whose tables lack one has changed shape: write nothing. */
const COLUMNS: Record<string, string[]> = {
  orchestration_events: [
    "sequence",
    "event_id",
    "aggregate_kind",
    "stream_id",
    "stream_version",
    "event_type",
    "occurred_at",
    "command_id",
    "causation_event_id",
    "correlation_id",
    "actor_kind",
    "payload_json",
    "metadata_json",
    "application_event_version",
  ],
  orchestration_v2_projection_messages: [
    "message_id",
    "thread_id",
    "run_id",
    "node_id",
    "role",
    "streaming",
    "created_at",
    "updated_at",
    "payload_json",
  ],
  orchestration_v2_projection_turn_items: [
    "turn_item_id",
    "thread_id",
    "run_id",
    "node_id",
    "provider_thread_id",
    "provider_turn_id",
    "parent_item_id",
    "ordinal",
    "type",
    "status",
    "updated_at",
    "payload_json",
  ],
  orchestration_v2_turn_item_positions: ["thread_id", "turn_item_id", "ordinal"],
  orchestration_v2_projection_metadata: ["projection_name", "schema_version", "last_sequence", "updated_at"],
  orchestration_v2_projection_threads: ["thread_id", "deleted_at"],
};

/** T3 numbers a run's turn items from `run ordinal × this`; items after the thread's last one stay in its last band. */
const RUN_BAND = 1_000_000;

/** How long to wait for T3's write lock; its own writer waits this long too. */
const LOCK_WAIT = 5_000;

/** Append `messages` to the end of thread `threadId`'s history. `key` names this copy: a repeated call writes nothing.
 * Returns how many messages were added. */
export async function appendToThread(
  dbPath: string,
  threadId: string,
  key: string,
  messages: SessionMessage[],
  now: string,
): Promise<number> {
  if (!messages.length) return 0;
  let db: Database;
  try {
    db = new Database(dbPath, { readwrite: true, create: false });
  } catch {
    throw new HistoryError(`T3 Code's database ${dbPath} could not be opened`);
  }
  try {
    // T3 takes the write lock with BEGIN IMMEDIATE. SQLite's busy_timeout would wait for it inside the call, with the
    // event loop stopped, so a held lock is retried between sleeps instead.
    const deadline = Date.now() + LOCK_WAIT;
    for (;;) {
      try {
        return db.transaction(() => append(db, threadId, key, messages, now)).immediate();
      } catch (e) {
        if (!(e instanceof SQLiteError && e.code === "SQLITE_BUSY") || Date.now() > deadline) throw e;
      }
      await sleep(50);
    }
  } finally {
    db.close();
  }
}

function append(db: Database, threadId: string, key: string, messages: SessionMessage[], now: string): number {
  for (const [table, columns] of Object.entries(COLUMNS)) {
    const have = new Set(
      db
        .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
        .all()
        .map((c) => c.name),
    );
    if (columns.some((c) => !have.has(c))) throw new HistoryError(`T3 Code's ${table} table has changed`);
  }

  const meta = db
    .query<{ schema_version: number; last_sequence: number }, []>(
      "SELECT schema_version, last_sequence FROM orchestration_v2_projection_metadata WHERE projection_name = 'thread-projections'",
    )
    .get();
  if (meta?.schema_version !== 2) throw new HistoryError("T3 Code's thread projections have changed");

  const latest = db
    .query<{ sequence: number | null }, []>(
      "SELECT MAX(sequence) AS sequence FROM orchestration_events WHERE application_event_version = 2 AND aggregate_kind = 'thread'",
    )
    .get();
  // T3 rebuilds its projections at startup when they lag its events; writing now could be lost or replayed out of order.
  if (meta.last_sequence !== (latest?.sequence ?? 0))
    throw new HistoryError("T3 Code's thread projections are behind its events");

  if (
    !db
      .query("SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = ? AND deleted_at IS NULL")
      .get(threadId)
  ) {
    throw new HistoryError("the thread is not in T3 Code's database");
  }

  const id = (kind: string, i: number) => `${PREFIX}:${kind}:${threadId}:${key}:${String(i).padStart(6, "0")}`;
  // The first message's event is written with the rest, so finding it means this copy is in already.
  if (db.query("SELECT 1 FROM orchestration_events WHERE event_id = ?").get(id("message", 0))) return 0;

  // New items continue after the thread's highest ordinal, in either table.
  const last =
    db
      .query<{ ordinal: number | null }, [string, string]>(
        `SELECT MAX(ordinal) AS ordinal FROM (
    SELECT MAX(ordinal) AS ordinal FROM orchestration_v2_turn_item_positions WHERE thread_id = ?
    UNION ALL SELECT MAX(ordinal) FROM orchestration_v2_projection_turn_items WHERE thread_id = ?)`,
      )
      .get(threadId, threadId)?.ordinal ?? 0;
  if ((last % RUN_BAND) + messages.length >= RUN_BAND)
    throw new HistoryError("the thread has no room for more items in its last turn");

  const insertEvent = db.query<{ sequence: number }, [string, string, string, string, string]>(`
    INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, command_id,
      causation_event_id, correlation_id, actor_kind, payload_json, metadata_json, application_event_version)
    VALUES (?1, 'thread', ?2, COALESCE((SELECT MAX(stream_version) + 1 FROM orchestration_events
      WHERE aggregate_kind = 'thread' AND stream_id = ?2), 0), ?3, ?4, NULL, NULL, NULL, 'server', ?5, '{}', 2)
    RETURNING sequence`);

  let sequence = 0;
  messages.forEach((m, i) => {
    const at = m.createdAt;
    const ordinal = last + 1 + i;
    const user = m.role === "user";
    const messageId = id("msg", i);
    const turnItemId = id("turn-item", i);

    const message = {
      createdBy: user ? "user" : "agent",
      creationSource: "server",
      id: messageId,
      threadId,
      runId: null,
      nodeId: null,
      role: m.role,
      text: m.text,
      attachments: [],
      streaming: false,
      createdAt: at,
      updatedAt: at,
    };
    const common = {
      id: turnItemId,
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed",
      title: null,
      startedAt: at,
      completedAt: at,
      updatedAt: at,
    };
    const item = user
      ? {
          ...common,
          createdBy: "user",
          creationSource: "server",
          type: "user_message",
          messageId,
          inputIntent: "turn_start",
          text: m.text,
          attachments: [],
        }
      : { ...common, type: "assistant_message", messageId, text: m.text, streaming: false };

    // The event pair goes first, then the projection rows T3 reads.
    insertEvent.get(id("message", i), threadId, "message.updated", at, JSON.stringify(message));
    sequence = insertEvent.get(id("turn-item", i), threadId, "turn-item.updated", at, JSON.stringify(item))!.sequence;
    db.run(
      `INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
      VALUES (?, ?, NULL, NULL, ?, 0, ?, ?, ?)`,
      [messageId, threadId, m.role, at, at, JSON.stringify(message)],
    );
    db.run(
      `INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
      parent_item_id, ordinal, type, status, updated_at, payload_json) VALUES (?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, 'completed', ?, ?)`,
      [turnItemId, threadId, ordinal, item.type, at, JSON.stringify(item)],
    );
    db.run("INSERT INTO orchestration_v2_turn_item_positions (thread_id, turn_item_id, ordinal) VALUES (?, ?, ?)", [
      threadId,
      turnItemId,
      ordinal,
    ]);
  });

  db.run(
    "UPDATE orchestration_v2_projection_metadata SET last_sequence = ?, updated_at = ? WHERE projection_name = 'thread-projections'",
    [sequence, now],
  );
  return messages.length;
}
