import {
  quotaHealthSchema,
  normalizeQuotaWindow as normalizedWindow,
  matchesQuotaWindow as matchesWindow,
  type QuotaWindow,
} from "@agentgate/protocol";
import { pMap, raceAbort } from "hanzio";
import type { Credentials } from "../credentials.ts";
import type { Store, Usage } from "../store.ts";
import { revision } from "../configuration.ts";
import { defineLocal } from "../local-state.ts";
import type { Observation, Provider, ProviderName } from "./provider.ts";

/** How often the credential's holder reads an account's usage. */
const QUOTA_POLL = 10 * 60_000;
/** Usage counts as out of date once a poll round was missed: the holder is asleep or offline, or its poll failed. */
export const QUOTA_STALE = 2 * QUOTA_POLL;
export { normalizedWindow, matchesWindow };

export function relevant(u: Usage | undefined, model: string | undefined, now: number): QuotaWindow[] {
  return (u?.windows ?? [])
    .filter((w) => matchesWindow(w, model))
    .map((w) => (w.resetsAt && w.resetsAt <= now ? { ...w, usedPct: 0 } : w));
}

export function exhausted(u: Usage | undefined, model: string | undefined, now: number): boolean {
  return !!(u?.exhaustedUntil && u.exhaustedUntil > now) || relevant(u, model, now).some((w) => w.usedPct >= 100);
}

export function recordUsage(
  s: Store,
  id: string,
  observation: Observation,
  until?: number,
  source: Usage["source"] = "headers",
) {
  if (!s.get("account", id)) return;
  const previous = s.get("usage", id);
  const windows = new Map((previous?.windows ?? []).map((w) => [w.name, normalizedWindow(w)]));
  for (let w of observation.windows) {
    w = normalizedWindow(w);
    if (w.usedPct >= 100 && !w.resetsAt) w = { ...w, resetsAt: until ?? s.now() + 60000, inferredReset: true };
    const old = windows.get(w.name);
    // Model responses can arrive late; a fresh usage poll can confirm an early reset.
    if (source === "headers" && old?.usedPct === 100 && (!old.resetsAt || old.resetsAt > s.now()) && w.usedPct < 100)
      continue;
    windows.set(w.name, w);
  }
  const next = {
    accountId: id,
    observedAt: s.now(),
    observedBy: s.nodeId,
    windows: [...windows.values()].sort((a, b) => a.name.localeCompare(b.name)),
    status: observation.status,
    source,
    exhaustedUntil:
      until ??
      (source === "headers" && previous?.exhaustedUntil && previous.exhaustedUntil > s.now()
        ? previous.exhaustedUntil
        : undefined),
  };
  const key = (u: Usage) =>
    JSON.stringify([
      u.status,
      u.exhaustedUntil,
      u.source,
      u.windows.map((w) => [w.name, Math.round(w.usedPct), Math.round((w.resetsAt ?? 0) / 60000), w.scope]),
    ]);
  // An unchanged observation is skipped, but one is still written every five minutes so observedAt stays fresh.
  if (previous && key(previous) === key(next) && s.now() - previous.observedAt < 300000) return;
  s.put("usage", id, next);
}

export const quotaHealthState = defineLocal("quotaHealth:", quotaHealthSchema, { topic: "status" });
export const quotaHealth = (s: Store, id: string) => quotaHealthState.get(s, id) ?? {};

const flights = new WeakMap<Store, Map<string, Promise<boolean>>>();

export class Quotas {
  constructor(
    readonly s: Store,
    readonly creds: Pick<Credentials, "token">,
    readonly providers: Partial<Record<ProviderName, Provider>>,
  ) {}

  refresh(id: string, signal: AbortSignal, force = false): Promise<boolean> {
    const map = flights.get(this.s) ?? new Map<string, Promise<boolean>>();
    flights.set(this.s, map);
    const running = map.get(id);
    if (running) return raceAbort(running, signal);
    const task = this.fetch(id, signal, force);
    map.set(id, task);
    void task.finally(() => map.delete(id)).catch(() => {});
    return task;
  }

  private async fetch(id: string, signal: AbortSignal, force: boolean) {
    const s = this.s;
    const account = s.get("account", id);
    const credential = s.get("credential", id);
    if (!account || !credential || credential.needsLogin || !account.enabled)
      throw new Error("Account has no usable login or is disabled");
    const provider = this.providers[account.provider];
    if (!provider?.fetchQuota) throw new Error("Usage refresh is unsupported");
    if (!force && account.provider === "codex" && !s.settings().codexQuotaPolling) return false;
    const prior = quotaHealth(s, id);
    const usageRev = revision(s, "usage", id);
    const usage = s.get("usage", id);
    const age = s.now() - (usage?.observedAt ?? 0);

    // The holder polls, and again as soon as a window has reset. Another machine steps in once the holder has missed a
    // round, so usage never waits for a click; only with a token that has long to live, so it never starts a refresh.
    const due =
      credential.holder === s.nodeId
        ? age >= QUOTA_POLL || !!usage?.windows.some((w) => w.resetsAt && w.resetsAt <= s.now())
        : age >= QUOTA_STALE && credential.expiresAt - s.now() > 15 * 60_000;
    if (!force && (!due || s.now() - (prior.attemptedAt ?? 0) < QUOTA_POLL)) return false;
    const attemptedAt = s.now();
    const combined = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
    let credentialRev = revision(s, "credential", id);
    try {
      const token = await raceAbort(this.creds.token(id), combined);
      credentialRev = revision(s, "credential", id);
      const result = await provider.fetchQuota(token, combined);
      combined.throwIfAborted();
      if (s.closed || !s.get("account", id) || revision(s, "credential", id) !== credentialRev) return false;
      if (!result) throw new Error("Provider returned no recognizable quota windows");
      if (revision(s, "usage", id) === usageRev) recordUsage(s, id, result, undefined, "poll");
      quotaHealthState.set(s, id, { attemptedAt, succeededAt: s.now() });
      return true;
    } catch (error) {
      if (!s.closed && !signal.aborted && s.get("account", id) && revision(s, "credential", id) === credentialRev)
        quotaHealthState.set(s, id, {
          ...prior,
          attemptedAt,
          error: "Usage refresh failed; last observation retained",
        });
      throw error;
    }
  }

  async poll(signal: AbortSignal) {
    const ids = this.s
      .list("account")
      .filter((a) => a.enabled)
      .map((a) => a.id);
    await pMap(
      ids,
      async (id) => {
        if (!signal.aborted) await this.refresh(id, signal).catch(() => {});
      },
      { concurrency: 4 },
    );
  }
}
