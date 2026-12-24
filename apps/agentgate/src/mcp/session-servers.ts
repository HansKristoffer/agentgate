import type { Client } from "@modelcontextprotocol/client";
import type { McpInstance } from "../store.ts";
import { StdioTransport, connect, connectionKey, retryDelay, type Source } from "./gateway.ts";

/** Where a session runs: its folder, and the environment its coding tool gave `agentgate mcp`. */
export interface Place {
  cwd: string;
  env: Record<string, string>;
}

/** The servers of one session alone (`perSession`), which start in its folder and end with it. */
export class SessionServers {
  private children = new Map<string, { config: string; instance: McpInstance; client: Client }>();
  private failed = new Map<string, { config: string; failures: number; retryAt: number }>();
  private last: Promise<void> = Promise.resolve();
  private closing?: Promise<void>;

  constructor(
    readonly place: Place,
    /** The session's servers by alias, as the store has them now. */
    private configured: () => Map<string, McpInstance>,
    private onError: (alias: string, e: unknown) => void,
  ) {}

  /** Starts, restarts and stops servers until they are the configured ones. One pass at a time, and each reads the
   * configuration as it starts, so a caller always gets a pass that saw what it saw. */
  reconcile(): Promise<void> {
    return (this.last = this.last
      .then(() => this.pass())
      // The name alone: the message could hold a server's settings.
      .catch((e) => console.error(`a session's own servers: ${e instanceof Error ? e.name : "failed"}`)));
  }

  private async pass() {
    if (this.closing) return;
    const configured = this.configured();
    for (const alias of this.failed.keys()) if (!configured.has(alias)) this.failed.delete(alias);
    await Promise.all([
      ...[...this.children].map(async ([alias, child]) => {
        if (configured.has(alias)) return;
        this.children.delete(alias);
        await child.client.close().catch(() => {});
      }),
      ...[...configured].map(([alias, instance]) => this.start(alias, instance)),
    ]);
  }

  private async start(alias: string, instance: McpInstance) {
    // As in the gateway, a new label, tool filter or result limit keeps the running server. A per-session server has
    // no login of its own.
    const config = connectionKey(instance, false);
    const running = this.children.get(alias);
    if (running?.config === config) {
      running.instance = instance;
      return;
    }
    const before = this.failed.get(alias)?.config === config ? this.failed.get(alias) : undefined;
    if (before && Date.now() < before.retryAt) return;
    this.children.delete(alias);
    await running?.client.close().catch(() => {});
    try {
      const client = await connect(instance, this.place);
      if (this.closing) return void (await client.close());
      this.failed.delete(alias);
      this.children.set(alias, { config, instance, client });
      client.onclose = () => {
        if (this.children.get(alias)?.client === client) this.children.delete(alias);
      };
    } catch (e) {
      // Tried again after 5 s, doubling, while its configuration stays the same: each try may run npx or uvx.
      const failures = (before?.failures ?? 0) + 1;
      this.failed.set(alias, { config, failures, retryAt: Date.now() + retryDelay(failures, 5_000) });
      this.onError(alias, e);
    }
  }

  source(alias: string): Source | undefined {
    const child = this.children.get(alias);
    return child && { alias, client: child.client, instance: child.instance };
  }

  sources = () => [...this.children.keys()].map((alias) => this.source(alias)!);

  close(): Promise<void> {
    return (this.closing ??= (async () => {
      const clients = [...this.children.values()].map((c) => c.client);
      this.children.clear();
      // A server may ignore its closed stdin: SIGTERM ends its group now, and its close still escalates to SIGKILL.
      for (const { transport } of clients) if (transport instanceof StdioTransport) transport.terminate();
      await Promise.allSettled([this.last, ...clients.map((c) => c.close())]);
    })());
  }
}
