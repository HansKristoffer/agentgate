import { typedSwitch } from "hanzio";
import { z } from "zod";

export const providerSchema = z.enum(["claude", "codex", "cursor"]);
export type Provider = z.infer<typeof providerSchema>;
/** Who used tokens: a pool provider, or Antigravity, whose usage agentgate only reads from its conversations. */
export const tokenProviderSchema = z.enum([...providerSchema.options, "antigravity"]);
type TokenProvider = z.infer<typeof tokenProviderSchema>;

export const modelIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/, "Use a model identifier, not a URL or arbitrary text")
  .refine((value) => !value.includes("://"), "URLs are not model identifiers");
export const modelPolicySchema = z
  .object({
    retryLimit: z.number().int().min(0).max(10).optional(),
    allowModels: z.array(modelIdSchema).max(200).optional(),
    excludeModels: z.array(modelIdSchema).max(200).optional(),
  })
  .strict();
const aliasSchema = z
  .object({
    provider: providerSchema,
    alias: modelIdSchema,
    target: modelIdSchema,
  })
  .strict();
export const aliasesSchema = z
  .array(aliasSchema)
  .max(200)
  .superRefine((rows, ctx) => {
    const map = new Map<string, string>();
    for (const [index, row] of rows.entries()) {
      const key = `${row.provider}:${row.alias}`;
      if (map.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: [index, "alias"],
          message: "Duplicate alias",
        });
      }
      map.set(key, row.target);
    }

    for (const [index, row] of rows.entries()) {
      const seen = new Set<string>();
      let next: string | undefined = row.alias;
      while (next !== undefined) {
        if (seen.has(next)) {
          ctx.addIssue({
            code: "custom",
            path: [index],
            message: "Alias cycle",
          });
          break;
        }
        seen.add(next);
        next = map.get(`${row.provider}:${next}`);
      }
    }
  });
export const quotaWindowSchema = z.object({
  name: z.string().min(1).max(128),
  usedPct: z.number().finite().min(0).max(100),
  resetsAt: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().positive().optional(),
  scope: z
    .discriminatedUnion("kind", [
      z.object({ kind: z.literal("account") }),
      z.object({ kind: z.literal("family"), family: modelIdSchema }),
      z.object({ kind: z.literal("model"), model: modelIdSchema }),
    ])
    .optional(),
  inferredReset: z.boolean().optional(),
});
export type QuotaWindow = z.infer<typeof quotaWindowSchema>;
/** Interpret legacy window names once, shared by routing and quota presentation. A name such as `5h`, `7d` or `5h:opus`
 * carries the duration and the model family; a window without a scope is the whole account. */
export function normalizeQuotaWindow(window: QuotaWindow): QuotaWindow {
  const [duration = "", family] = window.name.split(":");

  let durationMs: number | undefined;
  if (duration === "5h") durationMs = 5 * 3600000;
  else if (duration === "7d") durationMs = 7 * 86400000;
  else if (/^\d+m$/.test(duration)) durationMs = Number(duration.slice(0, -1)) * 60000;

  return {
    ...window,
    durationMs: window.durationMs ?? durationMs,
    scope: window.scope ?? (family ? { kind: "family", family } : { kind: "account" }),
  };
}
export function matchesQuotaWindow(window: QuotaWindow, model?: string): boolean {
  return typedSwitch(normalizeQuotaWindow(window).scope!, "kind", {
    account: () => true,
    model: (scope) => model === scope.model,
    // A family is a whole identifier segment: "notopus" does not match "opus".
    family: (scope) =>
      !!model &&
      model
        .toLowerCase()
        .split(/[-._/]/)
        .includes(scope.family.toLowerCase()),
  });
}
export const failureSchema = z.enum([
  "quota",
  "rate",
  "login",
  "model",
  "transient",
  "request",
  "cancelled",
  "budget",
  "stateful",
]);
export type Failure = z.infer<typeof failureSchema>;
export const cooldownSchema = z.object({
  accountId: z.string(),
  scope: z.enum(["account", "model"]),
  model: z.string().optional(),
  reason: failureSchema,
  retryAt: z.number(),
  observedAt: z.number(),
});
export type Cooldown = z.infer<typeof cooldownSchema>;
export const capabilitiesSchema = z.object({
  quota: z.boolean(),
  models: z.boolean(),
  session: z.boolean(),
  probe: z.boolean(),
});
export type ProviderCapabilities = z.infer<typeof capabilitiesSchema>;
const requestOutcomeSchema = z.enum(["pending", "success", "failed", "interrupted", "cancelled"]);
const proxyRequestSchema = z.object({
  id: z.string(),
  at: z.number(),
  provider: providerSchema,
  requestedModel: z.string(),
  routedModel: z.string(),
  account: z.string(),
  selection: z.string(),
  status: z.number(),
  outcome: requestOutcomeSchema,
  failure: failureSchema.optional(),
  attempts: z.number(),
  headersMs: z.number().optional(),
  firstByteMs: z.number().optional(),
  durationMs: z.number().optional(),
  stream: z
    .enum(["none", "eof", "completed", "provider-error", "idle-timeout", "upstream-error", "cancelled"])
    .optional(),
});
export type ProxyRequest = z.infer<typeof proxyRequestSchema>;
const proxyAttemptSchema = z.object({
  id: z.string(),
  requestId: z.string(),
  number: z.number(),
  account: z.string(),
  selection: z.string(),
  at: z.number(),
  status: z.number(),
  headersMs: z.number(),
  failure: failureSchema.optional(),
});
export type ProxyAttempt = z.infer<typeof proxyAttemptSchema>;
/** `GET /requests`' query: the Activity view's filters and page. */
export const requestFilterSchema = z
  .object({
    provider: providerSchema.optional(),
    account: z.string().max(512).optional(),
    model: modelIdSchema.optional(),
    outcome: requestOutcomeSchema.optional(),
    failure: failureSchema.optional(),
    search: z.string().max(128).optional(),
    since: z.coerce.number().int().nonnegative().optional(),
    until: z.coerce.number().int().nonnegative().optional(),
    cursor: z
      .string()
      .regex(/^\d{1,16}$/)
      .optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .strict();
export type RequestFilter = z.infer<typeof requestFilterSchema>;
export interface RequestPage {
  requests: ProxyRequest[];
  nextCursor?: string;
  cursorReset: boolean;
}
export interface RequestDetail {
  request: ProxyRequest;
  attempts: ProxyAttempt[];
}
/** Tokens one model used, summed over every account and machine. */
export interface ModelTokens {
  provider: TokenProvider;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}
/** One hour's tokens, all models and machines together: [hour start in ms, tokens]. */
export type TokenHour = [hour: number, tokens: number];
/** Why the router passed over an account for a request. */
const routeReasonSchema = z.enum([
  "disabled",
  "login unavailable",
  "already attempted",
  "quota exhausted",
  "model unavailable",
  "model excluded",
  "cooldown",
  "continuation belongs to another account",
]);
export type RouteReason = z.infer<typeof routeReasonSchema>;
/** The reasons that hold for the requested model only; another model may still be served. */
export const isModelReason = (reason: RouteReason) => reason === "model unavailable" || reason === "model excluded";
export interface RouteExplanation {
  provider: Provider;
  requestedModel?: string;
  routedModel?: string;
  strategy: "automatic" | "priority" | "round-robin";
  account?: string;
  reason: string;
  candidates: {
    id: string;
    eligible: boolean;
    reasons: RouteReason[];
    inFlight: number;
  }[];
}
const checkSchema = z.object({
  status: z.enum(["ok", "failed", "unsupported", "obsolete"]),
  message: z.string(),
});
export type Check = z.infer<typeof checkSchema>;
export interface Verification {
  accountId: string;
  at: number;
  node: string;
  checks: { credential: Check; quota: Check; models: Check; probe?: Check };
}
/** What `POST /accounts/batch` runs on each account it names. */
export const batchActionSchema = z.enum(["quota", "verify", "refresh", "models", "reset-cooldown"]);
export type BatchAction = z.infer<typeof batchActionSchema>;
export interface BatchResult {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}
export const quotaHealthSchema = z.object({
  attemptedAt: z.number().optional(),
  succeededAt: z.number().optional(),
  error: z.string().optional(),
});
export const modelSnapshotSchema = z.object({
  at: z.number(),
  models: z.array(modelIdSchema).max(1000),
});
/** A write refused because what it was based on changed meanwhile, or because it clashes with what is there: a 409 with
 * its message. */
export class ConfigurationConflict extends Error {
  constructor(message = "Configuration changed. Reload or reapply your draft.") {
    super(message);
  }
}
