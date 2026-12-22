import { afterAll, afterEach, expect, onTestFinished, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { Hono } from "hono";
import { z } from "zod";
import { repos, sh, tmp, removeTmp } from "./fixtures/git.ts";
import { addPeer } from "./fixtures/store.ts";
import { until } from "./fixtures/until.ts";
import { fakeT3, type FakeThread } from "./fixtures/t3.ts";
import { t3StateDir, timeline } from "./fixtures/t3-state.ts";
import { Handoffs, peerCall } from "../src/handoff/jobs.ts";
import { handoffRoutes } from "../src/handoff/routes.ts";
import { CONTINUE, abort, cloneProject, restartTasks, type Manifest } from "../src/handoff/destination.ts";
import { createBundle, snapshot } from "../src/handoff/code.ts";
import { startHandoff } from "../src/handoff/source.ts";
import { CODEX_PROTOCOL, claudeProjectKey } from "../src/handoff/session.ts";
import { connectT3 } from "../src/handoff/t3.ts";
import {
  cancelHandoffOn,
  connectNode,
  disconnectNode,
  handoffJob,
  localView,
  requestHandoff,
  resolveTarget,
  sidebarOrder,
} from "../src/handoff/threads.ts";
import { handoffSource } from "../src/handoff/tools.ts";
import { NODE_PROTOCOL, Store } from "../src/store.ts";
import { peerRoutes } from "../src/sync.ts";
import { handoffTargets, type NodeThreads } from "@agentgate/protocol";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Gateway } from "../src/mcp/gateway.ts";
import { saveProject } from "../src/operations.ts";
import { disconnectT3, hostedThreadLink, t3State } from "../src/handoff/t3.ts";
import { memoryRelay, serveRelay } from "../../relay/test/memory.ts";
import { createRelay, deriveKeys, joinRelay, parseInvite, syncAll } from "../src/relay.ts";
import { NodeChannel } from "../src/channel.ts";
import { relayedRoutes } from "../src/handoff/routes.ts";
import { handoffFile } from "../src/handoff/destination.ts";
import { parseRemote } from "../src/git.ts";
import { keyForProject, writeStore } from "../src/checkout-files.ts";

afterAll(removeTmp);

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const SID = "7d1f0c2e-9a7b-4c51-8e3d-2b6f4a9c0e11";

/**
 * One node: a store, a fake T3 Code with a project for its checkout, a Claude home, and its peer listener. `peer`
 * stands in front of the node's peer routes, to lose or delay answers.
 */
async function node(
  name: string,
  main: string,
  options: {
    server?: boolean;
    setup?: string;
    peer?: (req: Request, next: (req: Request) => Promise<Response>) => Promise<Response>;
  } = {},
) {
  const root = tmp(),
    claudeDir = join(root, "claude"),
    codexDir = join(root, "codex");
  mkdirSync(claudeDir);
  const s = new Store(":memory:");
  s.setLocal("node", name);
  const t3 = fakeT3({ claudeDir, codexDir });
  const project = t3.addProject(
    main,
    options.setup
      ? [{ id: "setup", name: "Setup", command: options.setup, icon: "configure", runOnWorktreeCreate: true }]
      : [],
  );
  await connectT3(s, { url: t3.url, token: t3.pairingToken() });
  const registered: string[] = [];
  const h = new Handoffs(
    s,
    {
      claudeDir,
      codexDir,
      worktreesDir: join(root, "worktrees"),
      cloneDir: join(root, "clones"),
      tempDir: join(root, "handoffs"),
      filesRoot: join(root, ".buncargo", "files"),
      pollMs: 20,
      retryPauseMs: 100,
    },
    (checkouts) => registered.push(...checkouts.map((c) => c.path)),
  );
  const routes = new Hono().route("/peer", peerRoutes(s).route("/", handoffRoutes(h)));
  const next = async (req: Request) => routes.fetch(req);
  const server = Bun.serve({ port: 0, fetch: (req) => (options.peer ? options.peer(req, next) : next(req)) });
  cleanup.push(async () => {
    await h.close();
    server.stop(true);
    t3.stop();
    s.close();
  });
  return {
    name,
    s,
    t3,
    project,
    claudeDir,
    codexDir,
    h,
    registered,
    url: `http://127.0.0.1:${server.port}`,
    server: !!options.server,
  };
}
type Node = Awaited<ReturnType<typeof node>>;

/** A node's handoffs with only a store: no T3 Code, peers or listener. */
function bare(name: string) {
  const s = new Store(":memory:");
  s.setLocal("node", name);
  const h = new Handoffs(s, {
    claudeDir: tmp(),
    codexDir: tmp(),
    worktreesDir: tmp(),
    cloneDir: tmp(),
    tempDir: tmp(),
  });
  cleanup.push(async () => {
    await h.close();
    s.close();
  });
  return { s, h };
}

function pair(...nodes: Node[]) {
  for (const n of nodes)
    for (const m of nodes) {
      n.s.put("node", m.name, { id: m.name, alwaysOn: m.server, protocol: NODE_PROTOCOL });
      if (n !== m)
        addPeer(n.s, m.name, m.url, [n.name, m.name].sort().join("-") + "-token-0123456789abcdef", Date.now());
    }
}

/** A Claude session recorded in `cwd`, with a subagent transcript, under the node's Claude home. */
function session(n: Node, cwd: string, words: string[]) {
  const dir = join(n.claudeDir, "projects", claudeProjectKey(cwd));
  mkdirSync(join(dir, SID, "subagents"), { recursive: true });
  writeFileSync(
    join(dir, `${SID}.jsonl`),
    words.map((w) => JSON.stringify({ type: "user", cwd, message: w })).join("\n") + "\n",
  );
  writeFileSync(join(dir, SID, "subagents", "agent-1.jsonl"), JSON.stringify({ cwd }) + "\n");
}

async function done(n: Node, id: string, role: "source" | "destination" = "source") {
  return until(
    () => {
      const j = n.h.load(role, id);
      return j && ["done", "failed"].includes(j.step) && j;
    },
    () => `${role} job on ${n.name}, still at ${n.h.load(role, id)?.step ?? "no job"}`,
  );
}

test("a working thread moves to the server with its session and code, continues there, and comes back and goes again", async () => {
  const r = repos("a", "b");
  const setupLog = join(r.root, "setup.log");
  const a = await node("a", r.a),
    b = await node("b", r.b, { server: true, setup: `echo ran >> ${setupLog}` });
  pair(a, b);
  // A's T3 Code leaves its Claude provider on Claude's default home; B's names one.
  a.t3.homePath = undefined;

  // A thread in its own worktree, working, with an unpushed commit and uncommitted files.
  const wtA = join(r.root, "wt-a");
  sh(r.a, "worktree", "add", wtA, "-b", "feature", "main");
  writeFileSync(join(wtA, "feature.txt"), "committed\n");
  sh(wtA, "add", "-A");
  sh(wtA, "commit", "-m", "unpushed");
  writeFileSync(join(wtA, "notes.txt"), "uncommitted\n");
  session(a, wtA, ["code word: falcon"]);
  const thread = a.t3.addThread({
    projectId: a.project.id,
    sessionId: SID,
    branch: "feature",
    worktreePath: wtA,
    runs: [{ id: "run-1", status: "running" }],
    background: [{ kind: "command", description: "gh pr checks 72 --watch" }],
  });
  // A's T3 Code keeps its state where the history of a returning thread is written.
  a.h.options.t3StateDir = t3StateDir(new URL(a.t3.url).port, [thread.id]);

  // Started through the agent's own MCP tool, which returns before the job ends.
  const tools = await handoffSource(a.h);
  cleanup.push(() => tools.client.close());
  const listed = await tools.client.callTool({ name: "handoff_targets", arguments: {} });
  expect(JSON.parse((listed.content as { text: string }[])[0]!.text)).toEqual([
    { node: "b", server: true, available: true },
  ]);
  const started = JSON.parse(
    (
      (await tools.client.callTool({ name: "handoff_thread", arguments: { threadId: thread.id } })).content as {
        text: string;
      }[]
    )[0]!.text,
  );
  expect(started).toMatchObject({ status: "started", node: "a", to: "b" });
  expect(a.h.load("source", started.handoffId)!.step).not.toBe("done");

  const source = await done(a, started.handoffId);
  expect(source.error).toBeUndefined();
  const dest = await done(b, started.handoffId, "destination");
  expect(dest.error).toBeUndefined();

  // B: the imported thread runs in a new worktree on the branch, with A's settings and code.
  const imported = b.t3.threads.get(`import:claudeAgent:${SID}`)!;
  const wtB = imported.worktreePath!;
  expect(wtB.startsWith(join(b.h.options.worktreesDir, "b"))).toBe(true);
  // T3 imports into Settled; the handed-over thread is back in the active list.
  expect(imported).toMatchObject({
    archivedAt: null,
    settledOverride: "active",
    branch: "feature",
    title: "Fix the bug",
    runtimeMode: "full-access",
    modelSelection: { instanceId: "claudeAgent", model: "opus" },
  });
  expect(readFileSync(join(wtB, "feature.txt"), "utf8")).toBe("committed\n");
  expect(readFileSync(join(wtB, "notes.txt"), "utf8")).toBe("uncommitted\n");
  // The session sits under the worktree's key with cwd rewritten, where Claude resumes it. The main checkout's copy
  // was only for T3's import and is gone.
  const resumed = join(b.claudeDir, "projects", claudeProjectKey(wtB));
  expect(JSON.parse(readFileSync(join(resumed, `${SID}.jsonl`), "utf8").split("\n")[0]!)).toEqual({
    type: "user",
    cwd: wtB,
    message: "code word: falcon",
  });
  expect(existsSync(join(resumed, SID, "subagents", "agent-1.jsonl"))).toBe(true);
  expect(existsSync(join(b.claudeDir, "projects", claudeProjectKey(r.b), `${SID}.jsonl`))).toBe(false);
  // B continued the working agent and named the background work that A stopped, retrying once on an older T3's first-turn failure.
  const prompt = `${CONTINUE}\n\n${restartTasks(["command: gh pr checks 72 --watch"])}`;
  expect(imported.messages).toEqual([prompt, prompt]);
  // The retry waited for the failed turn's Claude process to go down; one started right after it finds no login.
  expect(imported.runs[1]!.dispatchedAt! - imported.runs[0]!.settledAt!).toBeGreaterThanOrEqual(100);
  // Import found the session directly without walking every project with agentSessions.scan.
  expect(b.t3.reads.get("agentSessions.scan") ?? 0).toBe(0);
  expect(a.t3.threads.get(thread.id)!.background).toEqual([]);
  expect(readFileSync(setupLog, "utf8")).toBe("ran\n");

  // A: archived, its worktree clean (the sent changes parked in a stash), and timings for every step on both sides.
  expect(a.t3.threads.get(thread.id)!.archivedAt).not.toBeNull();
  expect(a.t3.commands.some((c) => c.type === "run.interrupt" && c.runId === "run-1")).toBe(true);
  expect(sh(wtA, "status", "--porcelain")).toBe("");
  expect(sh(wtA, "stash", "list")).toContain("agentgate: handed to b");
  const view = a.h.view(source);
  expect(view).toMatchObject({ status: "done", destThreadId: imported.id, from: "a", to: "b" });
  expect(view.timings.map((t) => `${t.node}:${t.step}`)).toEqual(
    expect.arrayContaining([
      "a:resolve",
      "a:stop",
      "a:package",
      "a:send",
      "a:await b",
      "b:prepare",
      "b:apply",
      "b:place",
      "b:import",
    ]),
  );
  expect(existsSync(a.h.dir(started.handoffId)) || existsSync(b.h.dir(started.handoffId))).toBe(false);

  // Work on B, then hand it back: A reuses its original thread and its worktree takes B's code.
  writeFileSync(join(wtB, "from-b.txt"), "b's work\n");
  sh(wtB, "add", "-A");
  sh(wtB, "commit", "-m", "b's work");
  appendFileSync(
    join(resumed, `${SID}.jsonl`),
    [
      { type: "user", cwd: wtB, message: { content: "what's next?" } },
      { type: "assistant", cwd: wtB, message: { content: [{ type: "text", text: "Tests." }] } },
    ]
      .map((r) => JSON.stringify(r) + "\n")
      .join(""),
  );
  const back = await requestHandoff(b.h, { threadId: imported.id, to: "a" });
  expect(back).toMatchObject({ node: "b", to: "a" });
  expect((await done(b, back.handoffId)).error).toBeUndefined();
  expect((await done(a, back.handoffId, "destination")).error).toBeUndefined();
  expect(a.t3.threads.get(thread.id)).toMatchObject({ archivedAt: null, worktreePath: wtA });
  // A's thread shows what was said on B, after what it already had.
  expect(timeline(a.h.options.t3StateDir!, thread.id).map((i) => i.text)).toEqual([
    "earlier",
    "what's next?",
    "Tests.",
  ]);
  expect(a.h.view(a.h.load("destination", back.handoffId)!).warnings).toEqual([]);
  // A's own thread came back; T3's import, which would have duplicated it, was not asked.
  expect(a.t3.threads.has(`import:claudeAgent:${SID}`)).toBe(false);
  expect(readFileSync(join(wtA, "from-b.txt"), "utf8")).toBe("b's work\n");
  expect(b.t3.threads.get(imported.id)!.archivedAt).not.toBeNull();
  // The changes A parked when the thread left came back with it, so their stash is gone.
  expect(sh(wtA, "stash", "list")).toBe("");

  // And to B again: the archived import is unarchived, the worktree reused, setup not run again.
  const again = await requestHandoff(a.h, { threadId: thread.id });
  expect((await done(a, again.handoffId)).error).toBeUndefined();
  expect((await done(b, again.handoffId, "destination")).error).toBeUndefined();
  expect(b.t3.threads.get(imported.id)).toMatchObject({ archivedAt: null, worktreePath: wtB });
  expect(readFileSync(setupLog, "utf8")).toBe("ran\n");
  expect(b.h.view(b.h.load("destination", again.handoffId)!).timings.some((t) => t.step === "setup")).toBe(false);
});

const CODEX_SID = "01a229bc-61bd-7742-9a6e-893e2983516b";

/** A Codex rollout recorded in `cwd` under the node's Codex home, `session_meta` first as Codex writes it. */
function codexSession(n: Node, cwd: string, records: object[], meta: object = {}) {
  const dir = join(n.codexDir, "sessions", "2026", "11", "30");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `rollout-2026-11-30T00-55-41-${CODEX_SID}.jsonl`);
  const all = [{ type: "session_meta", payload: { id: CODEX_SID, cwd, ...meta } }, ...records];
  writeFileSync(file, all.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return file;
}

const codexThread = (n: Node, t: Partial<FakeThread> = {}) =>
  n.t3.addThread({
    projectId: n.project.id,
    sessionId: CODEX_SID,
    driver: "codex",
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-6" },
    ...t,
  });

test("a thread handed back to a machine where its copy was deleted lands in a new thread, or stays where it is", async () => {
  const r = repos("a", "b");
  const a = await node("a", r.a, { server: true }),
    b = await node("b", r.b, { server: true });
  pair(a, b);
  session(a, r.a, ["hello"]);
  const thread = a.t3.addThread({ projectId: a.project.id, sessionId: SID, branch: "main" });
  const importId = `import:claudeAgent:${SID}`;
  const there = await requestHandoff(a.h, { threadId: thread.id, to: "b" });
  expect((await done(a, there.handoffId)).step).toBe("done");

  a.t3.threads.get(thread.id)!.deletedAt = new Date().toISOString();
  const back = await requestHandoff(b.h, { threadId: importId, to: "a" });
  expect((await done(b, back.handoffId)).step).toBe("done");
  expect(a.t3.threads.get(importId)).toMatchObject({ archivedAt: null, sessionId: SID });

  // T3 Code never imports a session twice, so once its import on b was deleted too, the thread stays on a.
  b.t3.threads.get(importId)!.deletedAt = new Date().toISOString();
  const again = await requestHandoff(a.h, { threadId: importId, to: "b" });
  const refused = await done(a, again.handoffId);
  expect(refused.step).toBe("failed");
  expect(refused.error).toContain("this thread was deleted in T3 Code on b");
  expect(a.t3.threads.get(importId)!.archivedAt).toBeNull();
});

test("a Codex thread moves with its rollout, lands as T3's Codex import, and comes back with what was said there", async () => {
  const r = repos("a", "b");
  const a = await node("a", r.a),
    b = await node("b", r.b, { server: true });
  pair(a, b);
  const wtA = join(r.root, "wt-a");
  sh(r.a, "worktree", "add", wtA, "-b", "feature", "main");
  const fileA = codexSession(a, wtA, [
    { type: "turn_context", payload: { cwd: wtA, model: "gpt-6" } },
    { type: "event_msg", payload: { type: "user_message", message: "code word: heron" } },
  ]);
  const thread = codexThread(a, { branch: "feature", worktreePath: wtA });
  a.h.options.t3StateDir = t3StateDir(new URL(a.t3.url).port, [thread.id]);
  // The source's view of its threads lists it as one that can move.
  expect((await localView(a.h)).threads.find((t) => t.id === thread.id)?.claude).toBe(true);

  const { handoffId } = await requestHandoff(a.h, { threadId: thread.id, to: "b" });
  expect((await done(a, handoffId)).error).toBeUndefined();
  expect((await done(b, handoffId, "destination")).error).toBeUndefined();

  // B: T3 imported it as a Codex thread, moved into the new worktree with A's branch, title and model.
  const imported = b.t3.threads.get(`import:codex:${CODEX_SID}`)!;
  const wtB = imported.worktreePath!;
  expect(wtB.startsWith(join(b.h.options.worktreesDir, "b"))).toBe(true);
  expect(imported).toMatchObject({
    archivedAt: null,
    settledOverride: "active",
    branch: "feature",
    title: "Fix the bug",
    modelSelection: { instanceId: "codex", model: "gpt-6" },
  });
  // One rollout, at A's path, imported from B's main checkout and then recorded in the worktree it resumes in.
  const sessionsB = join(b.codexDir, "sessions");
  const placed = (readdirSync(sessionsB, { recursive: true }) as string[]).filter((f) => f.endsWith(".jsonl"));
  expect(placed).toEqual([relative(join(a.codexDir, "sessions"), fileA)]);
  const fileB = join(sessionsB, placed[0]!);
  const records = readFileSync(fileB, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  expect(records.slice(0, 2).map((rec) => rec.payload.cwd)).toEqual([wtB, wtB]);
  expect(records[2].payload.message).toBe("code word: heron");
  expect(a.t3.threads.get(thread.id)!.archivedAt).not.toBeNull();

  // Back to A after a turn on B: A's own thread returns, its rollout recorded in its worktree, with B's turn in its history.
  appendFileSync(
    fileB,
    [
      { type: "turn_context", payload: { cwd: wtB, model: "gpt-6" } },
      { type: "event_msg", payload: { type: "user_message", message: "what's next?" } },
      {
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "what's next?" }] },
      },
      {
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Tests." }] },
      },
    ]
      .map((rec) => JSON.stringify(rec) + "\n")
      .join(""),
  );
  const back = await requestHandoff(b.h, { threadId: imported.id, to: "a" });
  expect((await done(b, back.handoffId)).error).toBeUndefined();
  expect((await done(a, back.handoffId, "destination")).error).toBeUndefined();
  expect(a.t3.threads.get(thread.id)).toMatchObject({ archivedAt: null, worktreePath: wtA });
  expect(a.t3.threads.has(`import:codex:${CODEX_SID}`)).toBe(false);
  expect(timeline(a.h.options.t3StateDir!, thread.id).map((i) => i.text)).toEqual([
    "earlier",
    "what's next?",
    "Tests.",
  ]);
  expect(a.h.view(a.h.load("destination", back.handoffId)!).warnings).toEqual([]);
  const returned = readFileSync(fileA, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  expect(returned.length).toBe(7);
  expect(returned.filter((rec) => rec.payload.cwd).map((rec) => rec.payload.cwd)).toEqual([wtA, wtA, wtA]);
});

test("a Codex thread on an instance sharing the default home is found under the import T3 names after the default", async () => {
  const r = repos("a", "b");
  const a = await node("a", r.a),
    b = await node("b", r.b, { server: true });
  pair(a, b);
  // Both machines run a second Codex instance that keeps sessions in Codex's default home (a shadow home holds only
  // its login), so T3 imports them as `import:codex:<id>`.
  for (const n of [a, b])
    n.t3.settings.providerInstances = { "codex-work": { driver: "codex", config: { shadowHomePath: tmp() } } };
  codexSession(a, r.a, [{ type: "event_msg", payload: { type: "user_message", message: "hello" } }]);
  const thread = codexThread(a, { providerInstanceId: "codex-work", modelSelection: { instanceId: "codex-work" } });

  const { handoffId } = await requestHandoff(a.h, { threadId: thread.id, to: "b" });
  expect((await done(a, handoffId)).error).toBeUndefined();
  expect((await done(b, handoffId, "destination")).error).toBeUndefined();
  expect(b.t3.threads.get(`import:codex:${CODEX_SID}`)!.modelSelection).toEqual({ instanceId: "codex-work" });
});

test("Antigravity threads and forked Codex sessions stay put, and Codex threads wait for the destination's agentgate", async () => {
  const r = repos("a", "b");
  const a = await node("a", r.a),
    b = await node("b", r.b, { server: true });
  pair(a, b);
  const agy = a.t3.addThread({
    projectId: a.project.id,
    sessionId: "agy-1",
    driver: "antigravity",
    providerInstanceId: "antigravity",
  });
  await expect(requestHandoff(a.h, { threadId: agy.id, to: "b" })).rejects.toThrow(
    "Antigravity threads cannot be handed off yet: T3 Code cannot import Antigravity sessions",
  );
  expect((await localView(a.h)).threads.find((t) => t.id === agy.id)?.claude).toBe(false);

  codexSession(a, r.a, [], { history_base: { thread_id: "01a229bc-0000-7742-9a6e-893e2983516b", end_byte_offset: 9 } });
  const codex = codexThread(a);
  await expect(requestHandoff(a.h, { threadId: codex.id, to: "b" })).rejects.toThrow("fork of another Codex session");

  codexSession(a, r.a, []);
  a.s.put("node", "b", { id: "b", alwaysOn: true, protocol: CODEX_PROTOCOL - 1 });
  await expect(requestHandoff(a.h, { threadId: codex.id, to: "b" })).rejects.toThrow(
    "update agentgate on b to hand off Codex threads",
  );
  // None was interrupted or archived.
  expect(a.t3.commands.filter((c) => c.type === "run.interrupt" || c.type === "thread.archive")).toEqual([]);
});

test("when the destination keeps its own code, the source keeps its uncommitted changes in place", async () => {
  const r = repos("a", "b");
  const a = await node("a", r.a),
    b = await node("b", r.b, { server: true });
  pair(a, b);
  const wtA = join(r.root, "wt-a");
  sh(r.a, "worktree", "add", wtA, "-b", "feature", "main");
  writeFileSync(join(wtA, "mine.txt"), "only on a\n");
  // B already has a worktree on the branch, with work of its own.
  const wtB = join(r.root, "wt-b");
  sh(r.b, "worktree", "add", wtB, "-b", "feature", "main");
  writeFileSync(join(wtB, "theirs.txt"), "only on b\n");
  session(a, wtA, ["hello"]);
  const thread = a.t3.addThread({ projectId: a.project.id, sessionId: SID, branch: "feature", worktreePath: wtA });

  const { handoffId } = await requestHandoff(a.h, { threadId: thread.id, to: "b" });
  const job = await done(a, handoffId);
  expect(job.step).toBe("done");
  expect(a.h.view(job).warnings.some((w) => w.includes("Kept b's code") && w.includes("uncommitted changes"))).toBe(
    true,
  );
  expect(readFileSync(join(wtA, "mine.txt"), "utf8")).toBe("only on a\n");
  expect(sh(wtA, "stash", "list")).toBe("");
  expect(existsSync(join(wtB, "mine.txt"))).toBe(false);
});

test("gitignored files the thread changed travel with it; the store's other files fill the new worktree", async () => {
  const r = repos("a", "b");
  const a = await node("a", r.a),
    b = await node("b", r.b, { server: true });
  pair(a, b);
  for (const main of [r.a, r.b]) appendFileSync(join(main, ".git", "info", "exclude"), ".env*\n");
  const project = parseRemote(r.url)!,
    key = keyForProject(project)!;
  // A repository without buncargo: .env.local is on the project's file list, and A's copy differs from the store.
  a.s.put("project", project, { id: project, fileList: [".env.local"] });
  writeStore(
    join(a.h.options.filesRoot!, key),
    [{ path: ".env.local", data: Buffer.from("API=old\n"), updatedAt: "2026-10-01T00:00:00.000Z" }],
    [],
  );
  writeStore(
    join(b.h.options.filesRoot!, key),
    [{ path: ".env.shared", data: Buffer.from("SHARED=1\n"), updatedAt: "2026-10-01T00:00:00.000Z" }],
    [],
  );
  const wtA = join(r.root, "wt-a");
  sh(r.a, "worktree", "add", wtA, "-b", "feature", "main");
  writeFileSync(join(wtA, ".env.local"), "API=edited\n");
  session(a, wtA, ["hello"]);
  const thread = a.t3.addThread({ projectId: a.project.id, sessionId: SID, branch: "feature", worktreePath: wtA });

  const { handoffId } = await requestHandoff(a.h, { threadId: thread.id, to: "b" });
  expect((await done(a, handoffId)).error).toBeUndefined();
  // B fills the worktree after it reports the import, once setup is done.
  expect((await done(b, handoffId, "destination")).error).toBeUndefined();
  const wtB = b.t3.threads.get(`import:claudeAgent:${SID}`)!.worktreePath!;
  expect(readFileSync(join(wtB, ".env.local"), "utf8")).toBe("API=edited\n");
  expect(readFileSync(join(wtB, ".env.shared"), "utf8")).toBe("SHARED=1\n");
  // B made the worktree, so later store updates reach it.
  expect(JSON.parse(b.s.local("checkoutFiles:checkouts")!)).toEqual({ [wtB]: key });
});

test("handed-off checkout files are plain paths inside the checkout", () => {
  expect(handoffFile("checkout-files/apps/expo-app/.env")).toBe(true);
  for (const path of ["checkout-files/../x", "checkout-files//x", "checkout-files/.git/config", "checkout-files/"])
    expect(handoffFile(path)).toBe(false);
});

test("a repository the destination clones runs its setup script from t3.json", async () => {
  const r = repos("a"),
    other = repos("b");
  const setupLog = join(r.root, "setup.log");
  writeFileSync(
    join(r.a, "t3.json"),
    JSON.stringify({ scripts: [{ name: "Setup", command: `echo ran >> ${setupLog}`, runOnWorktreeCreate: true }] }),
  );
  sh(r.a, "add", "-A");
  sh(r.a, "commit", "-m", "t3.json");
  sh(r.a, "push", "origin", "main");
  // B's T3 Code has a project for another repository only, so it clones this one.
  const a = await node("a", r.a),
    b = await node("b", other.b, { server: true });
  pair(a, b);
  session(a, r.a, ["hello"]);
  const thread = a.t3.addThread({ projectId: a.project.id, sessionId: SID, branch: "main" });

  const { handoffId } = await requestHandoff(a.h, { threadId: thread.id, to: "b" });
  expect((await done(a, handoffId)).error).toBeUndefined();
  expect((await done(b, handoffId, "destination")).error).toBeUndefined();
  expect(b.t3.threads.get(`import:claudeAgent:${SID}`)!.worktreePath).toBeNull();
  expect(readFileSync(setupLog, "utf8")).toBe("ran\n");
  // The clone gets the repo's skills before the thread continues in it.
  expect(b.registered).toContain(b.t3.projects.at(-1)!.workspaceRoot);
});

test("an idle thread's background work is stopped on the source and named on the destination", async () => {
  const r = repos("a", "b");
  const a = await node("a", r.a),
    b = await node("b", r.b, { server: true });
  pair(a, b);
  session(a, r.a, ["watch the PR"]);
  const thread = a.t3.addThread({
    projectId: a.project.id,
    sessionId: SID,
    branch: "main",
    runs: [{ id: "run-1", status: "completed" }],
    background: [{ kind: "monitor", description: "CI checks on PR #72" }],
  });

  const { handoffId } = await requestHandoff(a.h, { threadId: thread.id, to: "b" });
  expect((await done(a, handoffId)).step).toBe("done");
  expect((await done(b, handoffId, "destination")).step).toBe("done");
  expect(a.t3.threads.get(thread.id)!.background).toEqual([]);
  expect(b.t3.threads.get(`import:claudeAgent:${SID}`)!.messages).toEqual([
    restartTasks(["monitor: CI checks on PR #72"]),
    restartTasks(["monitor: CI checks on PR #72"]),
  ]);
});

test("queued messages move with the thread and queue again behind the continued turn", async () => {
  const r = repos("a", "b");
  const a = await node("a", r.a),
    b = await node("b", r.b, { server: true });
  pair(a, b);
  session(a, r.a, ["build it"]);
  const thread = a.t3.addThread({
    projectId: a.project.id,
    sessionId: SID,
    branch: "main",
    runs: [
      { id: "run-1", status: "running", ordinal: 1 },
      { id: "q-later", status: "queued", userMessageId: "m-later", ordinal: 2, queuePosition: 3 },
      { id: "q-result", status: "queued", userMessageId: "m-result", ordinal: 3, queuePosition: 1 },
      { id: "q-first", status: "queued", userMessageId: "m-first", ordinal: 4, queuePosition: 2 },
    ],
    conversation: [
      { id: "m-later", text: "then add tests", attachments: [] },
      { id: "m-result", text: "a child task finished", attachments: [], delegatedCompletion: { parentRunId: "run-1" } },
      { id: "m-first", text: "use the new API", attachments: [{ type: "image" }] },
    ],
  });

  const { handoffId } = await requestHandoff(a.h, { threadId: thread.id, to: "b" });
  const source = await done(a, handoffId);
  expect((await done(b, handoffId, "destination")).step).toBe("done");

  // Cancelled on A, queued on B in the user's order behind "Continue"; a child task's result stays with A's thread.
  expect(
    a.t3.threads
      .get(thread.id)!
      .runs.filter((run) => run.id.startsWith("q-"))
      .map((run) => run.status),
  ).toEqual(["cancelled", "cancelled", "cancelled"]);
  expect(b.t3.threads.get(`import:claudeAgent:${SID}`)!.messages).toEqual([
    CONTINUE,
    CONTINUE,
    "use the new API",
    "then add tests",
  ]);
  const queued = b.t3.commands.filter(
    (c) => c.type === "message.dispatch" && (c.dispatchMode as { type: string }).type === "queue_after_active",
  );
  expect(queued.map((c) => c.text)).toEqual(["use the new API", "then add tests"]);
  expect(source.state.warnings).toContain("1 attachment on queued messages stayed on a");
});

test("a lost answer to start never leaves the thread on both machines: the source waits for the destination", async () => {
  const r = repos("a", "b");
  // B takes the manifest, but its answer is lost on the way back, and so is any abort that follows.
  const lossy = async (req: Request, next: (req: Request) => Promise<Response>) => {
    if (req.method === "DELETE") return new Response("bad gateway", { status: 502 });
    const res = await next(req);
    return new URL(req.url).pathname.endsWith("/start") ? new Response("bad gateway", { status: 502 }) : res;
  };
  const a = await node("a", r.a),
    b = await node("b", r.b, { server: true, peer: lossy });
  pair(a, b);
  session(a, r.a, ["hello"]);
  const thread = a.t3.addThread({ projectId: a.project.id, sessionId: SID, branch: "main" });

  const { handoffId } = await requestHandoff(a.h, { threadId: thread.id, to: "b" });
  expect((await done(a, handoffId)).step).toBe("done");
  expect(a.t3.threads.get(thread.id)!.archivedAt).not.toBeNull();
  expect(b.t3.threads.get(`import:claudeAgent:${SID}`)!.archivedAt).toBeNull();
});

test("a failure on the destination after import finishes there with a warning, so the source never aborts", async () => {
  const r = repos("a", "b");
  // A cannot see B's progress for now, so it misses the moment B reports the import.
  let hidden = true;
  const peer = async (req: Request, next: (req: Request) => Promise<Response>) =>
    hidden && req.method === "GET" && /\/handoff\/[^/]+$/.test(new URL(req.url).pathname)
      ? new Response("bad gateway", { status: 502 })
      : next(req);
  // A setup script that takes a moment keeps B in its last step until T3 Code goes away there.
  const a = await node("a", r.a),
    b = await node("b", r.b, { server: true, setup: "sleep 1", peer });
  pair(a, b);
  const wtA = join(r.root, "wt-a");
  sh(r.a, "worktree", "add", wtA, "-b", "feature", "main");
  session(a, wtA, ["hello"]);
  const thread = a.t3.addThread({
    projectId: a.project.id,
    sessionId: SID,
    branch: "feature",
    worktreePath: wtA,
    runs: [{ id: "run-1", status: "running" }],
  });

  const { handoffId } = await requestHandoff(a.h, { threadId: thread.id, to: "b" });
  await until(() => b.h.load("destination", handoffId)?.step === "continue", "B imported");
  disconnectT3(b.s);
  const dest = await done(b, handoffId, "destination");
  expect(dest.step).toBe("done");
  expect(dest.state.warnings.join("\n")).toContain("continue it in T3 Code");

  hidden = false;
  expect((await done(a, handoffId)).step).toBe("done");
  expect(a.t3.threads.get(thread.id)!.archivedAt).not.toBeNull();
});

test("a failure on the destination once T3 Code has the thread finishes there with a warning, and abort is refused", async () => {
  const r = repos("a", "b");
  const a = await node("a", r.a),
    b = await node("b", r.b, { server: true });
  pair(a, b);
  session(a, r.a, ["hello"]);
  const thread = a.t3.addThread({ projectId: a.project.id, sessionId: SID, branch: "main" });
  b.t3.failCommands.add("thread.runtime-mode.set");

  const { handoffId } = await requestHandoff(a.h, { threadId: thread.id, to: "b" });
  const dest = await done(b, handoffId, "destination");
  expect(dest.step).toBe("done");
  expect(dest.state.warnings.join("\n")).toContain("thread.runtime-mode.set failed; the thread is here");
  expect(b.t3.threads.get(`import:claudeAgent:${SID}`)!.settledOverride).toBe("active");
  expect((await done(a, handoffId)).step).toBe("done");
  expect(a.t3.threads.get(thread.id)!.archivedAt).not.toBeNull();

  // From the import step on, T3 Code here may have the thread, so the source can no longer abort.
  const { source, prepare, manifest } = b.h.load("destination", handoffId)!.state;
  const importing = b.h.create({
    id: crypto.randomUUID(),
    role: "destination",
    thread: "t",
    target: "b",
    step: "import",
    state: {
      source: source!,
      prepare: prepare!,
      manifest: manifest!,
      main: r.b,
      cwd: r.b,
      instanceId: "claudeAgent",
      claudeHome: b.claudeDir,
      imported: true,
      warnings: [],
      timings: [],
    },
  });
  expect(() => abort(b.h, importing)).toThrow("already imported");
  expect(b.h.load("destination", importing.id)!.step).toBe("import");
});

const queuedThread = (n: Node) =>
  n.t3.addThread({
    projectId: n.project.id,
    sessionId: SID,
    branch: "main",
    runs: [
      { id: "run-1", status: "running", ordinal: 1 },
      { id: "q-1", status: "queued", userMessageId: "m-1", ordinal: 2, queuePosition: 1 },
      { id: "q-2", status: "queued", userMessageId: "m-2", ordinal: 3, queuePosition: 2 },
    ],
    conversation: [
      { id: "m-1", text: "use the new API", attachments: [] },
      { id: "m-2", text: "then add tests", attachments: [] },
    ],
  });
const requeued = (n: Node) =>
  n.t3.commands
    .filter((c) => c.type === "message.dispatch" && (c.dispatchMode as { type: string }).type === "queue_after_active")
    .map((c) => c.text);

test("a failure on the destination before import aborts, leaves the source as it was and queues its queued messages again, once", async () => {
  const r = repos("a", "b");
  const a = await node("a", r.a),
    b = await node("b", r.b, { server: true });
  pair(a, b);
  writeFileSync(join(r.a, "notes.txt"), "uncommitted\n");
  session(a, r.a, ["hello"]);
  const thread = queuedThread(a);
  // B's T3 Code settings name a Claude home its import does not read, so the import finds nothing.
  b.t3.homePath = tmp();

  const { handoffId } = await requestHandoff(a.h, { threadId: thread.id, to: "b" });
  const job = await done(a, handoffId);
  expect(job.step).toBe("failed");
  expect(job.error).toContain("import on b: T3 Code on b did not import the session");
  expect(a.t3.threads.get(thread.id)!.archivedAt).toBeNull();
  expect(readFileSync(join(r.a, "notes.txt"), "utf8")).toBe("uncommitted\n");
  expect(existsSync(a.h.dir(handoffId))).toBe(false);
  expect((await done(b, handoffId, "destination")).step).toBe("failed");
  expect(existsSync(b.h.dir(handoffId))).toBe(false);
  await until(() => requeued(a).length === 2, "queued again");
  expect(requeued(a)).toEqual(["use the new API", "then add tests"]);
  expect(requeued(b)).toEqual([]);
  // A later tick never brings the failed job back to queue them twice; closing waits for every step loop.
  a.h.tick();
  await a.h.close();
  expect(requeued(a)).toHaveLength(2);
});

test("a retry after a failed handoff brings the newer code and runs the setup the first attempt still owed", async () => {
  const r = repos("a", "b");
  const setupLog = join(r.root, "setup.log");
  const go = join(r.root, "go");
  const a = await node("a", r.a),
    // Waits for `go`, so the first attempt's setup is still running when that attempt fails.
    b = await node("b", r.b, {
      server: true,
      setup: `while [ ! -f ${go} ]; do sleep 0.02; done; echo ran >> ${setupLog}`,
    });
  pair(a, b);
  const wtA = join(r.root, "wt-a");
  sh(r.a, "worktree", "add", wtA, "-b", "feature", "main");
  const commit = (file: string, text: string, ...flags: string[]) => {
    writeFileSync(join(wtA, file), text);
    sh(wtA, "add", file);
    sh(wtA, "commit", "-m", file, ...flags);
  };
  commit("feature.txt", "v1\n");
  writeFileSync(join(wtA, "notes.txt"), "first notes\n");
  session(a, wtA, ["hello"]);
  const thread = a.t3.addThread({ projectId: a.project.id, sessionId: SID, branch: "feature", worktreePath: wtA });

  // The code arrives, then the import finds nothing.
  const home = b.t3.homePath;
  b.t3.homePath = tmp();
  const first = await requestHandoff(a.h, { threadId: thread.id, to: "b" });
  expect((await done(a, first.handoffId)).step).toBe("failed");
  expect((await done(b, first.handoffId, "destination")).state.codeTaken).toBe(true);

  // Meanwhile the thread's commit is amended and its notes change on a.
  b.t3.homePath = home;
  commit("feature.txt", "v2\n", "--amend");
  writeFileSync(join(wtA, "notes.txt"), "newer notes\n");
  writeFileSync(go, "");
  const second = await requestHandoff(a.h, { threadId: thread.id, to: "b" });
  expect((await done(a, second.handoffId)).step).toBe("done");
  const there = await done(b, second.handoffId, "destination");
  expect(there.state.warnings).toEqual([]);
  const wtB = b.t3.threads.get(`import:claudeAgent:${SID}`)!.worktreePath!;
  expect(readFileSync(join(wtB, "feature.txt"), "utf8")).toBe("v2\n");
  expect(readFileSync(join(wtB, "notes.txt"), "utf8")).toBe("newer notes\n");
  expect(sh(wtB, "stash", "list")).toBe("");
  // The first attempt's setup was stopped with it, and the second ran it to the end.
  expect(readFileSync(setupLog, "utf8")).toBe("ran\n");
});

test("a retry keeps what was changed in the destination's worktree after the failed attempt", async () => {
  const r = repos("a", "b");
  const a = await node("a", r.a),
    b = await node("b", r.b, { server: true });
  pair(a, b);
  const wtA = join(r.root, "wt-a");
  sh(r.a, "worktree", "add", wtA, "-b", "feature", "main");
  writeFileSync(join(wtA, "notes.txt"), "from a\n");
  session(a, wtA, ["hello"]);
  const thread = a.t3.addThread({ projectId: a.project.id, sessionId: SID, branch: "feature", worktreePath: wtA });
  const home = b.t3.homePath;
  b.t3.homePath = tmp();
  const first = await requestHandoff(a.h, { threadId: thread.id, to: "b" });
  await done(a, first.handoffId);
  const wtB = (await done(b, first.handoffId, "destination")).state.cwd!;

  b.t3.homePath = home;
  writeFileSync(join(wtB, "notes.txt"), "edited on b\n");
  const second = await requestHandoff(a.h, { threadId: thread.id, to: "b" });
  expect((await done(a, second.handoffId)).step).toBe("done");
  expect((await done(b, second.handoffId, "destination")).state.warnings.join()).toContain("Kept b's code");
  expect(readFileSync(join(wtB, "notes.txt"), "utf8")).toBe("edited on b\n");
});

test("queued messages are named when the agent could not be continued on the destination", async () => {
  const r = repos("a", "b");
  const a = await node("a", r.a),
    b = await node("b", r.b, { server: true });
  pair(a, b);
  session(a, r.a, ["hello"]);
  const thread = queuedThread(a);
  b.t3.failCommands.add("message.dispatch");

  const { handoffId } = await requestHandoff(a.h, { threadId: thread.id, to: "b" });
  expect((await done(a, handoffId)).step).toBe("done");
  const there = await done(b, handoffId, "destination");
  expect(there.step).toBe("done");
  expect(there.state.warnings.join()).toContain("2 queued messages were not sent again");
});

test("a handoff waiting for a destination that never got it can be cancelled; the thread and its queue stay", async () => {
  const r = repos("a", "b");
  // B never sees the manifest, so it never imports, and A waits for it.
  const peer = async (req: Request, next: (req: Request) => Promise<Response>) =>
    new URL(req.url).pathname.endsWith("/start") ? new Response("bad gateway", { status: 502 }) : next(req);
  const a = await node("a", r.a),
    b = await node("b", r.b, { server: true, peer });
  pair(a, b);
  session(a, r.a, ["hello"]);
  const thread = queuedThread(a);

  const { handoffId } = await requestHandoff(a.h, { threadId: thread.id, to: "b" });
  await until(() => a.h.load("source", handoffId)?.step === "await", "A waiting");
  const result = await cancelHandoffOn(a.h, handoffId);
  expect(result).toEqual({ aborted: true, message: "Cancelled: the thread stays on a." });
  const job = a.h.load("source", handoffId)!;
  expect(job.step).toBe("failed");
  expect(job.error).toContain("cancelled on a");
  expect(b.h.load("destination", handoffId)!.step).toBe("failed");
  expect(a.t3.threads.get(thread.id)!.archivedAt).toBeNull();
  await until(() => requeued(a).length === 2, "queued again");
  await expect(cancelHandoffOn(a.h, handoffId)).rejects.toThrow("already ended");
});

test("a handoff whose destination is gone can be given up without taking the thread back", async () => {
  const r = repos("a", "b");
  // B takes the manifest, then nothing reaches it any more.
  let gone = false;
  const peer = async (req: Request, next: (req: Request) => Promise<Response>) => {
    if (gone) return new Response("bad gateway", { status: 502 });
    const res = await next(req);
    if (new URL(req.url).pathname.endsWith("/start")) gone = true;
    return res;
  };
  const a = await node("a", r.a),
    b = await node("b", r.b, { server: true, peer });
  pair(a, b);
  session(a, r.a, ["hello"]);
  const thread = queuedThread(a);

  const { handoffId } = await requestHandoff(a.h, { threadId: thread.id, to: "b" });
  await until(() => gone && a.h.load("source", handoffId)?.step === "await", "A waiting");
  const result = await cancelHandoffOn(a.h, handoffId);
  expect(result.aborted).toBe(false);
  expect(result.message).toContain("b, which may already have the thread");
  expect(a.h.load("source", handoffId)!.step).toBe("failed");
  // B may have queued them behind the continued turn: A does not queue them as well, once its step loop has ended.
  await a.h.close();
  expect(requeued(a)).toEqual([]);
});

test("the tick leaves a handoff alone while it is being started, so the agent is interrupted only after", async () => {
  const r = repos("a", "b");
  const a = await node("a", r.a),
    b = await node("b", r.b, { server: true });
  pair(a, b);
  session(a, r.a, ["hello"]);
  const thread = a.t3.addThread({
    projectId: a.project.id,
    sessionId: SID,
    branch: "main",
    runs: [{ id: "run-1", status: "running" }],
  });
  // The start's own resolve answers late; a tick in the meantime must not run the job ahead of it.
  a.t3.delayNext = { tag: "orchestration.getThreadProjection", ms: 400 };
  const started = startHandoff(a.h, thread.id, "b");
  a.h.tick();
  const handoffId = await started;
  expect(a.t3.commands.filter((c) => c.type === "run.interrupt")).toEqual([]);
  expect((await done(a, handoffId)).step).toBe("done");
});

test("a setup script past its deadline is stopped with what it started, and the thread carries on", async () => {
  const r = repos("a", "b");
  const a = await node("a", r.a),
    b = await node("b", r.b, { server: true, setup: "(sleep 30 &); sleep 30" });
  b.h.options.setupTimeoutMs = 300;
  pair(a, b);
  const wtA = join(r.root, "wt-a");
  sh(r.a, "worktree", "add", wtA, "-b", "feature", "main");
  session(a, wtA, ["hello"]);
  const thread = a.t3.addThread({
    projectId: a.project.id,
    sessionId: SID,
    branch: "feature",
    worktreePath: wtA,
    runs: [{ id: "run-1", status: "running" }],
  });

  const { handoffId } = await requestHandoff(a.h, { threadId: thread.id, to: "b" });
  const dest = await done(b, handoffId, "destination");
  expect(dest.step).toBe("done");
  expect(dest.state.warnings.join("\n")).toContain("Setup in");
  expect(b.t3.threads.get(`import:claudeAgent:${SID}`)!.messages).toContain(CONTINUE);
});

test("a daemon stopped during setup runs it again on restart before the agent goes on", async () => {
  const r = repos("a", "b");
  const log = join(r.root, "setup.log");
  // The first run is still going when the daemon stops; the run after the restart finishes at once.
  const marker = join(r.root, "setup.once");
  const a = await node("a", r.a),
    b = await node("b", r.b, {
      server: true,
      setup: `echo started >> ${log}; [ -e ${marker} ] || { touch ${marker}; sleep 30; }; echo finished >> ${log}`,
    });
  pair(a, b);
  const wtA = join(r.root, "wt-a");
  sh(r.a, "worktree", "add", wtA, "-b", "feature", "main");
  session(a, wtA, ["hello"]);
  const thread = a.t3.addThread({
    projectId: a.project.id,
    sessionId: SID,
    branch: "feature",
    worktreePath: wtA,
    runs: [{ id: "run-1", status: "running" }],
  });

  const { handoffId } = await requestHandoff(a.h, { threadId: thread.id, to: "b" });
  // The script must have begun before the stop; on a busy machine the job reaches continue before its shell runs.
  await until(() => b.h.load("destination", handoffId)?.step === "continue" && existsSync(marker), "B running setup");
  await b.h.close(); // the daemon stops; its setup with it
  const restarted = new Handoffs(b.s, b.h.options);
  cleanup.push(() => restarted.close());
  restarted.tick();
  const dest = await until(() => {
    const j = restarted.load("destination", handoffId);
    return j && ["done", "failed"].includes(j.step) && j;
  }, "resumed destination");
  expect(dest.step).toBe("done");
  expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["started", "started", "finished"]);
  expect(b.t3.threads.get(`import:claudeAgent:${SID}`)!.messages).toContain(CONTINUE);
});

test("a daemon restart resumes a handoff from the step it reached", async () => {
  const r = repos("a", "b");
  const a = await node("a", r.a),
    b = await node("b", r.b, { server: true });
  pair(a, b);
  session(a, r.a, ["hello"]);
  const thread = a.t3.addThread({ projectId: a.project.id, sessionId: SID, branch: "main" });

  const { handoffId } = await requestHandoff(a.h, { threadId: thread.id, to: "b" });
  await a.h.close(); // the daemon stops mid-handoff
  const restarted = new Handoffs(a.s, a.h.options);
  cleanup.push(() => restarted.close());
  restarted.tick();
  const job = await until(() => {
    const j = restarted.load("source", handoffId);
    return j && ["done", "failed"].includes(j.step) && j;
  }, "resumed job");
  expect(job.error).toBeUndefined();
  expect(b.t3.threads.get(`import:claudeAgent:${SID}`)!.worktreePath).toBeNull();
  expect(restarted.list("source").filter((j) => j.thread === thread.id)).toHaveLength(1);
});

test("a server's T3 Code is connected from the main machine: the pairing link goes over the peer channel", async () => {
  const a = await node("a", tmp()),
    b = await node("b", tmp(), { server: true });
  pair(a, b);
  disconnectT3(b.s);
  expect(t3State(b.s).connected).toBe(false);

  // The link shows the server's LAN address, as T3 Code does; b redeems it with its own T3 Code over loopback.
  const link = `http://192.168.1.20:${new URL(b.t3.url).port}/pair#token=${b.t3.pairingToken()}`;
  expect(await connectNode(a.s, "b", { pairingUrl: link })).toMatchObject({ connected: true });
  expect(t3State(b.s)).toMatchObject({ connected: true, url: b.t3.url });
  expect(a.s.local("t3:url")).toBe(a.t3.url); // a's own connection is untouched

  await expect(connectNode(a.s, "b", { pairingUrl: link })).rejects.toThrow("single-use");
  await disconnectNode(a.s, "b");
  expect(t3State(b.s).connected).toBe(false);
});

test("the thread list matches T3's sidebar: settled and subagent threads are left out", async () => {
  const a = await node("a", tmp());
  const active = a.t3.addThread({ projectId: a.project.id, sessionId: SID, title: "Active" });
  a.t3.addThread({ projectId: a.project.id, sessionId: "other", title: "Settled", settledOverride: "settled" });
  a.t3.addThread({ projectId: a.project.id, sessionId: "kept", title: "Kept active", settledOverride: "active" });
  a.t3.addThread({ projectId: a.project.id, sessionId: "child", title: "Subagent", subagent: true });
  expect((await localView(a.h)).threads.map((t) => t.title).sort()).toEqual(["Active", "Kept active"]);
  expect((await localView(a.h)).threads.some((t) => t.id === active.id)).toBe(true);
});

test("snoozed threads are marked with their wake time, settled ones included, until they wake or need the user", async () => {
  const a = await node("a", tmp());
  const later = new Date(a.s.now() + 3_600_000).toISOString();
  const add = (title: string, extra = {}) =>
    a.t3.addThread({ projectId: a.project.id, sessionId: title, title, ...extra });
  add("Snoozed", { snoozedUntil: later });
  add("Snoozed and settled", { snoozedUntil: later, settledOverride: "settled" });
  add("Woke up", { snoozedUntil: new Date(a.s.now() - 1000).toISOString() });
  add("Asks a question", { snoozedUntil: later, pendingRuntimeRequest: { kind: "approval" } });
  const listed = Object.fromEntries((await localView(a.h)).threads.map((t) => [t.title, t.snoozedUntil]));
  expect(listed).toEqual({
    Snoozed: later,
    "Snoozed and settled": later,
    "Woke up": undefined,
    "Asks a question": undefined,
  });
});

test("a listed thread links to it on app.t3.codes under its T3 Code's environment, encoded as T3 encodes it", async () => {
  const a = await node("a", tmp());
  const thread = a.t3.addThread({ projectId: a.project.id, sessionId: SID, title: "Active" });
  const [listed] = (await localView(a.h)).threads;
  expect(listed?.link).toBe(`https://app.t3.codes/threads/env/${encodeURIComponent(thread.id)}`);
  expect(hostedThreadLink("env", "import:claude.agent(1)")).toBe(
    "https://app.t3.codes/threads/env/import%3Aclaude%2Eagent%281%29",
  );
});

test("threads keep T3's sidebar order: pinned by pin key, then dragged threads, unarranged ones newest first", () => {
  const t = (id: string, createdAt: string, extra = {}) => ({
    id,
    createdAt: `2026-10-0${createdAt}T00:00:00Z`,
    ...extra,
  });
  const order = sidebarOrder([
    t("old", "1"),
    t("new", "3"),
    t("dragged-b", "2", { activeOrderKey: "b" }),
    t("dragged-a", "1", { activeOrderKey: "a" }),
    t("pin-late", "3", { pinnedAt: "x", pinOrderKey: "z" }),
    t("pin-first", "1", { pinnedAt: "x", pinOrderKey: "a" }),
    t("revived", "1", { unsettledAt: "2026-10-04T00:00:00Z" }),
  ]);
  expect(order.map((x) => x.id)).toEqual(["pin-first", "pin-late", "revived", "new", "old", "dragged-a", "dragged-b"]);
});

test("target selection: the first available server by node id, here, or a node; with the reason when unavailable", async () => {
  const view = (node: string, extra: Partial<NodeThreads> = {}): NodeThreads => ({
    node,
    server: false,
    online: true,
    t3: { connected: true },
    threads: [],
    jobs: [],
    ...extra,
  });
  const views = [
    view("laptop"),
    view("srv-a", { server: true, error: "offline" }),
    view("srv-b", { server: true, t3: { connected: false, url: "http://127.0.0.1:3773" } }),
    view("srv-c", { server: true }),
    view("srv-d", { server: true }),
    view("desk", { t3: { connected: false } }),
  ];
  expect(handoffTargets(views, "laptop")).toEqual([
    { node: "desk", server: false, available: false, reason: "T3 Code not connected" },
    { node: "srv-a", server: true, available: false, reason: "offline" },
    { node: "srv-b", server: true, available: false, reason: "T3 Code token expired; pair T3 Code again there" },
    { node: "srv-c", server: true, available: true },
    { node: "srv-d", server: true, available: true },
  ]);
  const { h } = bare("laptop");
  expect(await resolveTarget(h, "laptop", "server", views)).toBe("srv-c");
  // A server's own thread goes to another server.
  expect(await resolveTarget(h, "srv-c", "server", views)).toBe("srv-d");
  expect(await resolveTarget(h, "srv-c", "here", views)).toBe("laptop");
  await expect(resolveTarget(h, "laptop", "here", views)).rejects.toThrow("already runs on laptop");
  await expect(resolveTarget(h, "laptop", "desk", views)).rejects.toThrow("desk: T3 Code not connected");
  await expect(resolveTarget(h, "laptop", "server", views.slice(0, 3))).rejects.toThrow(
    "no server available: srv-a (offline), srv-b (T3 Code token expired",
  );
  await expect(resolveTarget(h, "laptop", "server", [view("laptop")])).rejects.toThrow(
    "no server: mark an always-on node",
  );
});

test("each step a handoff takes marks threads changed; activity and writes after a failure do not", () => {
  const { s, h } = bare("b");
  const bumps: string[] = [];
  s.onChange = (topic) => bumps.push(topic);
  const job = h.create({
    id: "j",
    role: "source",
    thread: "t",
    target: "srv",
    step: "resolve",
    state: { warnings: [], timings: [] },
  });
  expect(bumps).toEqual(["threads"]);
  h.advance(job, "stop");
  h.touch("source", "j");
  expect(bumps).toEqual(["threads", "threads"]);
  h.fail(job, "aborted");
  h.advance(job, "stop");
  expect(bumps).toEqual(["threads", "threads", "threads"]);
  expect(h.load("source", "j")!.step).toBe("failed");
});

test("the handoff tools reach local sessions once T3 Code is connected, never a virtual project's public endpoint", async () => {
  const a = await node("a", tmp());
  const gateway = new Gateway(a.s);
  gateway.builtin = () => handoffSource(a.h);
  cleanup.push(() => gateway.close());
  const openSession = async () => {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://127.0.0.1/mcp?project=*"), {
        fetch: (url, init) => gateway.handle(new Request(String(url), init)),
      }),
    );
    cleanup.push(() => client.close());
    return client;
  };
  const tools = async () => (await (await openSession()).listTools()).tools.map((t) => t.name);
  const agentsMd = ["agentgate__agents_md_read", "agentgate__agents_md_write"];
  expect(await tools()).toEqual([...agentsMd, "agentgate__handoff_targets", "agentgate__handoff_thread"]);
  // An agent reads the global AGENTS.md, then replaces it with the revision it read.
  const client = await openSession();
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    JSON.parse(((await client.callTool({ name, arguments: args })).content as { text: string }[])[0]!.text);
  const read = await call("agentgate__agents_md_read");
  expect(read).toMatchObject({ text: "", path: expect.stringMatching(/AGENTS\.md$/) });
  expect(await call("agentgate__agents_md_write", { text: "Use bun.\n", revision: read.revision })).toMatchObject({
    status: "saved",
  });
  expect(a.s.get("project", "*")!.agentsMd).toBe("Use bun.\n");
  const stale = await client.callTool({
    name: "agentgate__agents_md_write",
    arguments: { text: "x", revision: read.revision },
  });
  expect(stale.isError).toBe(true);
  saveProject(a.s, "@grok", { mcp: {} });
  const { body } = await gateway.handleRemote(
    "@grok",
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    {},
    new AbortController().signal,
  );
  expect(body).not.toContain("handoff");
  expect(() => saveProject(a.s, "o/r", { mcp: { agentgate: "x" } })).toThrow("reserved");
  disconnectT3(a.s);
  expect(await tools()).toEqual(agentsMd);
});

test("a handoff works through the relay alone; the relay sees only sealed calls and cannot replay one", async () => {
  process.env.AGENTGATE_RELAY_ALLOW_HTTP = "1";
  cleanup.push(() => {
    delete process.env.AGENTGATE_RELAY_ALLOW_HTTP;
  });
  const relay = memoryRelay();
  const calls: { path: string; body: string }[] = [];
  const server = serveRelay(relay, async (req) => {
    if (req.method === "POST" && new URL(req.url).pathname.endsWith("/call"))
      calls.push({ path: new URL(req.url).pathname, body: await req.clone().text() });
    return undefined;
  });
  cleanup.push(() => server.stop(true));
  const r = repos("a", "b");
  const a = await node("a", r.a),
    b = await node("b", r.b, { server: true });
  for (const n of [a, b]) for (const m of [a, b]) n.s.put("node", m.name, { id: m.name, alwaysOn: m.server });
  const invite = await createRelay(a.s, `http://127.0.0.1:${server.port}`);
  await joinRelay(b.s, invite);
  await syncAll(a.s);
  for (const n of [a, b]) {
    const channel = new NodeChannel(n.s, relayedRoutes(n.h));
    cleanup.push(() => channel.close());
    await channel.reconcile();
    await until(() => channel.connected, `${n.name}'s relay channel`);
  }

  writeFileSync(join(r.a, "secret-notes.txt"), "the code word is falcon\n");
  session(a, r.a, ["the code word is falcon"]);
  const thread = a.t3.addThread({ projectId: a.project.id, sessionId: SID, branch: "main" });
  const started = await requestHandoff(a.h, { threadId: thread.id });
  expect(started).toMatchObject({ node: "a", to: "b" });
  expect((await done(a, started.handoffId)).error).toBeUndefined();
  expect((await done(b, started.handoffId, "destination")).error).toBeUndefined();
  expect(readFileSync(join(r.b, "secret-notes.txt"), "utf8")).toBe("the code word is falcon\n");
  expect(b.t3.threads.get(`import:claudeAgent:${SID}`)!.archivedAt).toBeNull();
  expect(a.t3.threads.get(thread.id)!.archivedAt).not.toBeNull();

  // Everything went through the relay, and none of it was readable there.
  expect(calls.some((c) => c.path.endsWith("/n/b/call"))).toBe(true);
  expect(calls.every((c) => !c.body.includes("falcon") && !c.body.includes("/handoff/"))).toBe(true);
  // A call the relay replays gets an answer it can't open.
  const keys = await deriveKeys(parseInvite(invite).secret);
  const replay = await fetch(`http://127.0.0.1:${server.port}${calls[0]!.path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${keys.authToken}` },
    body: calls[0]!.body,
  });
  expect(replay.status).toBe(200);
  expect(await replay.text()).toBe("");
});

test("a clone a stop cut short is replaced on the retry, not cloned again beside it", async () => {
  const b = await node("b", tmp());
  const reached = Promise.withResolvers<void>();
  const remote = Bun.serve({
    port: 0,
    fetch: () => {
      reached.resolve();
      return new Promise<Response>(() => {});
    },
  });
  cleanup.push(() => remote.stop(true));
  const url = `http://127.0.0.1:${remote.port}/test/hang.git`;
  const cut = cloneProject(b.h, url).then(
    () => "cloned",
    () => "failed",
  );
  await reached.promise;
  await b.h.close();
  expect(await cut).toBe("failed");

  // After the restart the remote answers: the same URL now reaches a real repository.
  const r = repos("a");
  appendFileSync(process.env.GIT_CONFIG_GLOBAL!, `[url "${r.origin}"]\n\tinsteadOf = ${url}\n`);
  const restarted = new Handoffs(b.s, b.h.options);
  cleanup.push(() => restarted.close());
  const { main } = await cloneProject(restarted, url);
  expect(main).toBe(join(b.h.options.cloneDir, "hang"));
  expect(readdirSync(b.h.options.cloneDir)).toEqual(["hang"]);
  expect(readFileSync(join(main, "README.md"), "utf8")).toBe("hello\n");
});

test("apply run again after a restart mid-restore moves the code here instead of keeping the restored files as local changes", async () => {
  const r = repos("a", "b");
  writeFileSync(join(r.a, "notes.txt"), "uncommitted\n");
  const headSha = sh(r.a, "rev-parse", "HEAD");
  const snap = await snapshot(r.a, "h1", headSha);
  const { h } = bare("b");
  const bundle = join(h.dir("h1"), "files", "bundle");
  mkdirSync(dirname(bundle), { recursive: true });
  expect(await createBundle(r.a, "h1", snap.sha, bundle)).toBe(true);
  // The daemon stopped after the restore wrote the source's files and before apply finished.
  writeFileSync(join(r.b, "notes.txt"), "uncommitted\n");
  const prepare = { remoteUrl: r.url, projectTitle: "repo", branch: "main", baseSha: headSha, worktree: false };
  const manifest: Manifest = {
    ...prepare,
    source: "a",
    sourceThreadId: "t",
    sessionId: SID,
    driver: "claudeAgent",
    title: "Fix the bug",
    modelSelection: {},
    runtimeMode: "full-access",
    interactionMode: "default",
    headSha,
    snapshot: { sha: snap.sha, uncommitted: true },
    bundle: true,
    wasWorking: false,
    oldPaths: [],
    files: [],
  };
  h.create({
    id: "h1",
    role: "destination",
    thread: "t",
    target: "b",
    step: "apply",
    state: { source: "a", prepare, manifest, main: r.b, cwd: r.b, restoring: true, warnings: [], timings: [] },
  });

  // Apply finishes; the next step fails here for want of T3 Code, which this test does not need.
  await h.drive("destination", "h1");
  const job = h.load("destination", "h1")!;
  expect(job.state.codeTaken).toBe(true);
  expect(job.state.warnings).toEqual([]);
  expect(readFileSync(join(r.b, "notes.txt"), "utf8")).toBe("uncommitted\n");
});

test("the tick reads only unfinished handoffs, and finished ones are trimmed after 30 days", () => {
  const { s, h } = bare("b");
  const start = Date.now();
  let now = start;
  s.now = () => now;
  // A finished row the tick must not parse: finished rows can be large, and nothing reads them there.
  s.db.run("insert into handoffs values ('old', 'source', 't', 'b', 'done', '{not json', null, ?, ?)", [now, now]);
  h.create({
    id: "waiting",
    role: "destination",
    thread: "",
    target: "b",
    step: "prepare",
    state: {
      source: "a",
      prepare: {
        remoteUrl: "https://github.com/test/x.git",
        projectTitle: "x",
        branch: null,
        baseSha: null,
        worktree: false,
      },
      warnings: [],
      timings: [],
    },
  });

  now += 11 * 60_000;
  // Listings of recent jobs leave it out without parsing it either.
  expect(h.list("source", now - 60_000)).toEqual([]);
  h.tick();
  expect(h.load("destination", "waiting")).toMatchObject({
    step: "failed",
    error: expect.stringContaining("abandoned"),
  });

  now = start + 30 * 86_400_000 + 60_000;
  h.trim();
  const ids = (s.db.query("select id from handoffs").all() as { id: string }[]).map((r) => r.id);
  expect(ids).toEqual(["waiting"]);
});

test("a job another version wrote, at a step or with a state this one does not know, fails with the reason instead of waiting", () => {
  const { s, h } = bare("a");
  const insert = (id: string, step: string, state: unknown) =>
    s.db.run("insert into handoffs values (?, 'source', 't', 'b', ?, ?, null, 0, 0)", [
      id,
      step,
      JSON.stringify(state),
    ]);
  insert("newer", "export", { warnings: [], timings: [] });
  // Past resolve, a source job always knows its thread's session.
  insert("partial", "package", { title: "Fix the bug", warnings: [], timings: [] });

  h.tick();
  for (const id of ["newer", "partial"]) {
    const job = h.load("source", id)!;
    expect(h.view(job)).toMatchObject({ status: "failed", error: expect.stringContaining("another version") });
  }
  expect(h.load("source", "newer")!.error).toContain("(unknown step)");
  expect(h.load("source", "partial")!.error).toContain("sessionId");
  // Stored as failed, so the step loops leave them alone from then on.
  const steps = s.db.query("select distinct step from handoffs").all();
  expect(steps).toEqual([{ step: "failed" }]);
});

test("an idle handoff sends no synthetic turn, and setup sees the arrived code and synced env files once", async () => {
  const r = repos("a", "b");
  const seen = join(r.root, "setup-seen.txt");
  const a = await node("a", r.a),
    b = await node("b", r.b, {
      server: true,
      // Setup reads both the arriving uncommitted code and the synced .env file, and writes an untracked build artifact
      // that would have raced with moveToSource if setup started before apply.
      setup: `printf "%s|%s\\n" "$(cat feature.txt)" "$(cat .env.shared)" >> ${seen}; echo generated > build.out`,
    });
  pair(a, b);
  for (const main of [r.a, r.b]) appendFileSync(join(main, ".git", "info", "exclude"), ".env*\n");
  const key = keyForProject(parseRemote(r.url)!)!;
  writeStore(
    join(b.h.options.filesRoot!, key),
    [{ path: ".env.shared", data: Buffer.from("ENV=ok"), updatedAt: "2026-10-01T00:00:00.000Z" }],
    [],
  );

  const wtA = join(r.root, "wt-a");
  sh(r.a, "worktree", "add", wtA, "-b", "feature", "main");
  writeFileSync(join(wtA, "package.json"), '{"name":"demo"}\n');
  writeFileSync(join(wtA, "feature.txt"), "arrived");
  session(a, wtA, ["idle thread"]);
  const thread = a.t3.addThread({ projectId: a.project.id, sessionId: SID, branch: "feature", worktreePath: wtA });

  const { handoffId } = await requestHandoff(a.h, { threadId: thread.id, node: "a", to: "b" });
  expect((await done(a, handoffId)).error).toBeUndefined();
  const dest = await done(b, handoffId, "destination");
  expect(dest.error).toBeUndefined();
  expect(dest.state.warnings).toEqual([]);
  // Idle thread: no synthetic turn sent, and setup ran once seeing both arrived code and synced env file.
  expect(b.t3.threads.get(`import:claudeAgent:${SID}`)!.messages).toEqual([]);
  expect(readFileSync(seen, "utf8")).toBe("arrived|ENV=ok\n");
});

test("a round trip after amending a commit on the other machine updates the returning worktree cleanly", async () => {
  const r = repos("a", "b");
  const a = await node("a", r.a),
    b = await node("b", r.b, { server: true });
  pair(a, b);
  const wtA = join(r.root, "wt-a");
  sh(r.a, "worktree", "add", wtA, "-b", "feature", "main");
  writeFileSync(join(wtA, "work.txt"), "v1\n");
  sh(wtA, "add", "-A");
  sh(wtA, "commit", "-m", "v1");
  session(a, wtA, ["start"]);
  const thread = a.t3.addThread({ projectId: a.project.id, sessionId: SID, branch: "feature", worktreePath: wtA });

  const first = await requestHandoff(a.h, { threadId: thread.id, node: "a", to: "b" });
  expect((await done(a, first.handoffId)).error).toBeUndefined();
  expect((await done(b, first.handoffId, "destination")).error).toBeUndefined();

  // Amend the commit on B so A's old commit is no longer an ancestor of B's HEAD.
  const imported = b.t3.threads.get(`import:claudeAgent:${SID}`)!;
  const wtB = imported.worktreePath!;
  writeFileSync(join(wtB, "work.txt"), "v2-amended\n");
  sh(wtB, "add", "-A");
  sh(wtB, "commit", "--amend", "-m", "v2 amended");
  const amendedSha = sh(wtB, "rev-parse", "HEAD");

  const back = await requestHandoff(b.h, { threadId: imported.id, node: "b", to: "a" });
  expect((await done(b, back.handoffId)).error).toBeUndefined();
  const destA = await done(a, back.handoffId, "destination");
  expect(destA.error).toBeUndefined();
  expect(destA.state.warnings).toEqual([]);
  expect(sh(wtA, "rev-parse", "HEAD")).toBe(amendedSha);
  expect(readFileSync(join(wtA, "work.txt"), "utf8")).toBe("v2-amended\n");
});

test("requestHandoff with an explicit node and target skips unrelated peers, and handoffJob falls back locally", async () => {
  const r = repos("a", "b", "c");
  let cHits = 0;
  let aDown = false;
  const a = await node("a", r.a, {
    peer: async (req, next) => (aDown ? new Response("down", { status: 503 }) : next(req)),
  });
  const b = await node("b", r.b, { server: true });
  const c = await node("c", r.c, {
    peer: async (req, next) => {
      cHits++;
      return next(req);
    },
  });
  pair(a, b, c);
  session(a, r.a, ["hello"]);
  const thread = a.t3.addThread({ projectId: a.project.id, sessionId: SID, branch: "main" });

  // B asks for A's thread "To here": neither B nor A should query unrelated peer C.
  const started = await requestHandoff(b.h, { threadId: thread.id, node: "a", to: "here" });
  expect(started).toMatchObject({ node: "a", to: "b" });
  expect(cHits).toBe(0);
  expect((await done(a, started.handoffId)).step).toBe("done");
  expect((await done(b, started.handoffId, "destination")).step).toBe("done");

  // Once A goes offline, B still answers handoffJob for the job it received from A.
  aDown = true;
  const fallback = await handoffJob(b.h, started.handoffId, "a");
  expect(fallback).toMatchObject({ id: started.handoffId, role: "destination", status: "done", from: "a", to: "b" });
});

test("a machine that stops in the middle of its answer is named, not reported as a bare timeout", async () => {
  // Headers, then a body that never ends.
  const server = Bun.serve({
    port: 0,
    fetch: () => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode("{")) })),
  });
  const s = new Store(":memory:");
  onTestFinished(() => {
    s.close();
    void server.stop(true);
  });
  s.setLocal("node", "a");
  addPeer(s, "slow", `http://127.0.0.1:${server.port}`);
  await expect(peerCall(s, "slow", "/threads", z.unknown(), { timeout: 200 })).rejects.toThrow(
    "slow did not finish answering in time",
  );
});
