import { cooldownSchema, type Cooldown, type Failure } from "@agentgate/protocol";
import { parseRetryAfter } from "hanzio";
import { perStore } from "../local-state.ts";
import type { Store } from "../store.ts";

const timers = perStore(() => new Map<string, Cooldown>());

export function cooldowns(s: Store, accountId: string, model?: string): Cooldown[] {
  const map = timers(s);
  for (const [key, entry] of map) {
    const expired = entry.retryAt <= s.now();
    if (expired || !s.get("account", entry.accountId)) map.delete(key);
  }
  return [...map.values()].filter(
    (c) => c.accountId === accountId && (!model || c.scope === "account" || c.model === model),
  );
}

export function cool(s: Store, accountId: string, reason: Failure, retryAt: number, model?: string) {
  if (!s.get("account", accountId) || retryAt <= s.now()) return;
  const m = timers(s);
  const key = `${accountId}\0${model ?? ""}`;

  // The map holds at most 5000 cooldowns; the oldest one makes room.
  if (m.size >= 5000 && !m.has(key)) m.delete(m.keys().next().value!);

  const prev = m.get(key);
  // A shorter cooldown cannot cut a longer one short, and the reason stays the longer one's: a rate limit followed by a
  // brief transient failure is still a rate limit.
  const kept = prev && prev.retryAt > retryAt ? prev : undefined;
  const next = cooldownSchema.parse({
    accountId,
    scope: model ? "model" : "account",
    model,
    reason: kept?.reason ?? reason,
    retryAt: kept?.retryAt ?? retryAt,
    observedAt: s.now(),
  });
  m.set(key, next);
  // The app shows the reason and retryAt, and works out the end from retryAt itself.
  if (next.retryAt !== prev?.retryAt || next.reason !== prev.reason) s.bump("status");
}

/** Transient failures in a row per account, since the provider last answered through it. */
const strikes = perStore(() => new Map<string, number>());

/** The provider answered through this account, so an earlier failure was that request's and not the account's. */
export const answered = (s: Store, accountId: string) => void strikes(s).delete(accountId);

/** Counts a transient failure, and rests the account for 15 seconds after two in a row. One says little about it: the
 * provider may be overloaded, or one reply slow while the account answers others. An account no other could stand in
 * for is never rested, since that refuses every session at once for one bad request. */
export function strike(s: Store, accountId: string, othersCanServe: () => boolean) {
  const failures = (strikes(s).get(accountId) ?? 0) + 1;
  strikes(s).set(accountId, failures);
  if (failures < 2 || !othersCanServe()) return;
  strikes(s).delete(accountId);
  cool(s, accountId, "transient", s.now() + 15_000);
}

export function resetCooldown(s: Store, accountId: string) {
  strikes(s).delete(accountId);
  const m = timers(s);
  const before = m.size;
  for (const [key, c] of m) if (c.accountId === accountId) m.delete(key);
  if (m.size !== before) s.bump("status");
}

/** A missing or unreadable Retry-After waits two seconds. */
export const retryAfterMs = (headers: Headers, now = Date.now()) =>
  parseRetryAfter(headers.get("retry-after"), now) ?? 2000;

/** One wall-clock bootstrap deadline, independent of the provider's stream lifetime. */
export class Budget {
  private controller = new AbortController();
  private timer: ReturnType<typeof setTimeout>;
  readonly signal: AbortSignal;
  readonly deadline: number;
  constructor(signal: AbortSignal, ms: number) {
    this.deadline = performance.now() + ms;
    this.signal = AbortSignal.any([signal, this.controller.signal]);
    this.timer = setTimeout(() => this.controller.abort(new Error("bootstrap budget exhausted")), ms);
    this.timer.unref();
  }
  remaining() {
    return Math.max(0, this.deadline - performance.now());
  }
  close() {
    clearTimeout(this.timer);
  }
}
