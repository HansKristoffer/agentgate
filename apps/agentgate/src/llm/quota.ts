import { matchesQuotaWindow, normalizeQuotaWindow, quotaHealthSchema, type QuotaWindow } from "@agentgate/protocol";
import { pMap, raceAbort } from "hanzio";
import type { Credentials } from "../credentials.ts";
import { Refused, Shown, failureReason } from "../runtime.ts";
import type { Store, Usage } from "../store.ts";
import { revision } from "../configuration.ts";
import { defineLocal } from "../local-state.ts";
import type { Observation, Provider, ProviderName } from "./provider.ts";

/** How often the credential's holder reads an account's usage. */
const QUOTA_POLL = 10 * 60_000;
/** Usage counts as out of date once a poll round was missed: the holder is asleep or offline, or its poll failed. */
export const QUOTA_STALE = 2 * QUOTA_POLL;

export function relevant(u: Usage | undefined, model: string | undefined, now: number): QuotaWindow[] {
  return (u?.windows ?? [])
    .filter((w) => matchesQuotaWindow(w, model))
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
  const windows = new Map((previous?.windows ?? []).map((w) => [w.name, normalizeQuotaWindow(w)]));
  for (let w of observation.windows) {
    w = normalizeQuotaWindow(w);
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
    // `status` follows from the windows and exhaustedUntil, so it is not compared.
    JSON.stringify([
      u.exhaustedUntil,
      u.source,
      // Rounding near 100 must never hide exhaustion or a reset from routing.
      u.windows.map((w) => [
        w.name,
        w.usedPct >= 100,
        Math.round(w.usedPct),
        w.resetsAt && w.resetsAt > next.observedAt ? Math.round(w.resetsAt / 60000) : 0,
        w.scope,
      ]),
    ]);
  // An unchanged observation is skipped, but one is still written every five minutes so observedAt stays fresh.
  if (previous && key(previous) === key(next) && s.now() - previous.observedAt < 300000) return;
  s.put("usage", id, next);
}

export const quotaHealthState = defineLocal("quotaHealth:", quotaHealthSchema, { topic: "status" });
export const quotaHealth = (s: Store, id: string) => quotaHealthState.get(s, id) ?? {};

/** One check of an account at a time: a second caller waits for the running one, within its own signal. */
export function coalesce<T>(running: Map<string, Promise<T>>, id: string, signal: AbortSignal, run: () => Promise<T>) {
  const current = running.get(id);
  if (current) return raceAbort(current, signal);
  const task = run();
  running.set(id, task);
  void task.finally(() => running.delete(id)).catch(() => {});
  return task;
}

/** Whether the account still has the login a check started from, so the check's result or error still applies. */
export const unchanged = (s: Store, id: string, credentialRevision: string) =>
  !s.closed && !!s.get("account", id) && revision(s, "credential", id) === credentialRevision;

export class Quotas {
  private running = new Map<string, Promise<boolean>>();

  constructor(
    readonly s: Store,
    readonly creds: Pick<Credentials, "token" | "refresh">,
    readonly providers: Partial<Record<ProviderName, Provider>>,
  ) {}

  refresh(id: string, signal: AbortSignal, force = false): Promise<boolean> {
    return coalesce(this.running, id, signal, () => this.fetch(id, signal, force));
  }

  private async fetch(id: string, signal: AbortSignal, force: boolean) {
    const s = this.s;
    const account = s.get("account", id);
    const credential = s.get("credential", id);
    if (!account || !credential || credential.needsLogin || !account.enabled)
      throw new Error("Account has no usable login or is disabled");
    const provider = this.providers[account.provider];
    if (!provider) throw new Error("Usage refresh is unsupported");
    if (!force && account.provider === "codex" && !s.settings().codexQuotaPolling) return false;
    const prior = quotaHealth(s, id);
    const usageRev = revision(s, "usage", id);
    const usage = s.get("usage", id);
    const attemptedAt = s.now();
    const age = attemptedAt - (usage?.observedAt ?? 0);

    // The holder polls, and again as soon as a window has reset. Another machine steps in once the holder has missed a
    // round, so usage never waits for a click; only with a token that has long to live, so it never starts a refresh.
    const holder = credential.holder === s.nodeId;
    const last = prior.attemptedAt ?? 0;
    const reset = (at?: number) => at !== undefined && at > last && at <= attemptedAt;
    const justReset = holder && (reset(usage?.exhaustedUntil) || usage?.windows.some((w) => reset(w.resetsAt)));
    const due = holder ? age >= QUOTA_POLL : age >= QUOTA_STALE && credential.expiresAt - attemptedAt > 15 * 60_000;
    if (!force && !justReset && (!due || attemptedAt - last < QUOTA_POLL)) return false;
    const combined = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
    let credentialRev = revision(s, "credential", id);
    try {
      let token = await raceAbort(this.creds.token(id), combined);
      credentialRev = revision(s, "credential", id);
      let result;
      try {
        result = await provider.fetchQuota(token, combined);
      } catch (error) {
        if (!(error instanceof Refused && error.status === 401)) throw error;
        // The provider refused this access token before its expiry, so it is never sent again: refresh once, as the
        // proxy does, unless a peer or request already replaced it.
        const current = s.get("credential", id);
        token = await raceAbort(
          current?.accessToken === token.accessToken ? this.creds.refresh(id) : this.creds.token(id),
          combined,
        );
        credentialRev = revision(s, "credential", id);
        result = await provider.fetchQuota(token, combined);
      }
      combined.throwIfAborted();
      if (!unchanged(s, id, credentialRev)) return false;
      if (!result) throw new Shown("no recognizable quota windows");
      if (revision(s, "usage", id) === usageRev) recordUsage(s, id, result, undefined, "poll");
      quotaHealthState.set(s, id, { attemptedAt, succeededAt: s.now() });
      return true;
    } catch (error) {
      if (!signal.aborted && unchanged(s, id, credentialRev))
        quotaHealthState.set(s, id, {
          ...prior,
          attemptedAt,
          error: `Usage refresh failed (${failureReason(error)}); last observation retained`,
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
