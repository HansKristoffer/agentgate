import {
  batchActionSchema,
  isSignInLogin,
  LOGIN_KINDS,
  loginIdSchema,
  loginIds,
  sharedLoginIds,
  signInLoginIds,
  type RequestPage,
} from "@agentgate/protocol";
import { buildQueryString, getErrorMessage } from "hanzio";
import { providerLogins } from "../llm/providers.ts";
import { store } from "../store.ts";
import { cliCommand, die, initialized, noDaemon, management, typedSecret } from "./common.ts";
import { callOp } from "./ops.ts";

const REQUEST_FILTERS = [
  "provider",
  "account",
  "model",
  "outcome",
  "failure",
  "search",
  "since",
  "until",
  "limit",
  "cursor",
] as const;

/** login, the account list and checks, proxy, tokens, requests and logins. Account writes are operations
 * (ops/accounts.ts). */
export const commands = [
  cliCommand({
    name: "login",
    help: [
      ["login claude|codex|cursor [--label work]", "log in in a temporary dir and import it (cursor: browser sign-in)"],
    ],
    options: { label: { type: "string" } },
    async run([sub], values) {
      const s = initialized(store());
      const mod =
        sub === "claude" || sub === "codex" || sub === "cursor"
          ? providerLogins[sub]
          : die("login claude|codex|cursor [--label work]");
      // The provider's own sign-in needs this terminal, so it runs and saves here rather than in the daemon.
      const id = await mod.login(s, values.label);
      console.log(`added ${id}`);
      await callOp("accounts signed-in", { id }).catch((e) => {
        if (!noDaemon(e)) {
          console.warn(`The running daemon may skip ${id} until its backoff ends: ${getErrorMessage(e)}`);
        }
      });
      return;
    },
  }),
  cliCommand({
    name: "accounts",
    help: [
      ["accounts", "list the pooled accounts"],
      ["accounts quota|verify|models|refresh|reset-cooldown <id> [...]", "(daemon operations)"],
      ["accounts verify <id> --probe --model <model>", "quota-consuming inference check"],
    ],
    options: { probe: { type: "boolean" }, model: { type: "string" } },
    subs: batchActionSchema.options,
    async run([sub, ...rest], values) {
      const s = initialized(store());
      if (!sub) {
        for (const account of s.list("account")) {
          const disabled = account.enabled ? "" : " (disabled)";
          const pinned = account.pinned ? " (pinned)" : "";
          console.log(
            `${account.id.padEnd(24)} ${account.provider.padEnd(7)} ${account.label}${disabled}${pinned}  priority ${account.priority}`,
          );
        }
        return;
      }
      const id = rest[0] ?? die(`accounts ${sub} <id>`);
      if (sub === "verify" && values.probe) {
        const model = values.model ?? die("--model is required for an inference probe");
        const result = await management(`/accounts/${encodeURIComponent(id)}/verify`, "POST", { probe: true, model });
        return console.log(JSON.stringify(result, null, 2));
      }
      const result = await management("/accounts/batch", "POST", { ids: rest, action: sub });
      return console.log(JSON.stringify(result, null, 2));
    },
  }),
  cliCommand({
    name: "proxy",
    help: [
      ["proxy route <claude|codex|cursor> [--model <id>]", "explain selection without sending traffic"],
      ["proxy capabilities", "daemon version and provider features"],
    ],
    options: { model: { type: "string" } },
    async run([sub, ...rest], values) {
      initialized(store());
      if (sub === "capabilities") {
        const st = await management<{ daemon: unknown }>("/status");
        return console.log(JSON.stringify(st.daemon, null, 2));
      }
      if (sub !== "route" || !["claude", "codex", "cursor"].includes(rest[0] ?? "")) {
        die("proxy route claude|codex|cursor [--model <id>]");
      }
      const query = buildQueryString({ provider: rest[0]!, model: values.model || undefined });
      return console.log(JSON.stringify(await management(`/proxy/route?${query}`), null, 2));
    },
  }),
  cliCommand({
    name: "tokens",
    help: [["tokens [today|7d|30d|all]", "tokens used per model on this machine (default: today)"]],
    async run([sub]) {
      initialized(store());
      const days = ({ today: 0, "7d": 7, "30d": 30 } as Record<string, number>)[sub ?? "today"];
      if (days === undefined && sub !== "all") die("tokens [today|7d|30d|all]");
      const since = sub === "all" ? 0 : days ? Date.now() - days * 86400000 : new Date().setHours(0, 0, 0, 0);
      return console.log(JSON.stringify(await management(`/proxy/tokens?since=${since}`), null, 2));
    },
  }),
  cliCommand({
    name: "requests",
    help: [
      [
        "requests [<request-id>|export] [--provider|--account|--model|--outcome|--failure|--search|--since|--until|--limit|--cursor <value>]",
        "structured local request diagnostics",
      ],
    ],
    options: Object.fromEntries(REQUEST_FILTERS.map((key) => [key, { type: "string" }] as const)),
    async run([sub], values) {
      initialized(store());
      if (sub && sub !== "export")
        return console.log(JSON.stringify(await management(`/requests/${encodeURIComponent(sub)}`), null, 2));
      const query = new URLSearchParams();
      for (const key of REQUEST_FILTERS) {
        const value = values[key];
        if (value) query.set(key, value);
      }
      if (sub !== "export") return console.log(JSON.stringify(await management(`/requests?${query}`), null, 2));
      query.set("limit", "100");
      for (let pages = 0; pages < 1000; pages++) {
        const page = await management<RequestPage>(`/requests?${query}`);
        for (const request of page.requests) console.log(JSON.stringify(await management(`/requests/${request.id}`)));
        if (!page.nextCursor) break;
        query.set("cursor", page.nextCursor);
      }
      return;
    },
  }),
  cliCommand({
    name: "logins",
    help: [
      ["logins", `logins shared with every machine: ${sharedLoginIds.map((id) => LOGIN_KINDS[id].name).join(", ")}`],
      [`logins share [${sharedLoginIds.join("|")}]`, "share this machine's logins; every machine signs in with them"],
      [
        `logins signin ${signInLoginIds.join("|")}`,
        "sign in here again in the browser (gcloud: gcloud auth application-default login), then share it",
      ],
      [
        "logins signin infisical [profile] [--new]",
        "an Infisical CLI profile (default: the next expired one), or with --new another account or organization as a new profile",
      ],
      [
        "logins remove infisical <profile>",
        "delete an Infisical CLI profile here and revoke its session, then share the rest",
      ],
      [`logins forget ${sharedLoginIds.join("|")}`, "stop sharing (machines stay signed in)"],
      [
        "logins identity --client-id <id> [--site <url>]",
        "an Infisical machine identity for every machine (asks for the secret; the site defaults to the Infisical CLI's)",
      ],
      ["logins forget infisical-identity", "remove it from every machine"],
    ],
    options: { "client-id": { type: "string" }, site: { type: "string" }, new: { type: "boolean" } },
    subs: ["ls", "identity", "share", "signin", "remove", "forget"],
    async run([sub, ...rest], values) {
      const s = initialized(store());
      const lg = await import("../logins.ts");
      const id =
        rest[0] === undefined || sub === "identity"
          ? undefined
          : (loginIdSchema.safeParse(rest[0]).data ?? die(`${rest[0]}: expected ${loginIds.join(", ")}`));
      try {
        if (sub === "identity") {
          const usage =
            "logins identity --client-id <id> [--site https://eu.infisical.com] (the client secret comes from stdin)";
          const clientId = values["client-id"] ?? die(usage);
          // From stdin so it stays out of shell history and process lists.
          const clientSecret =
            (process.stdin.isTTY ? typedSecret("Client secret:") : await Bun.stdin.text()).trim() || die(usage);
          await callOp("logins identity", { clientId, clientSecret, ...(values.site && { siteUrl: values.site }) });
          return console.log(
            `Infisical machine identity ${clientId} set; every machine keeps it in ~/.infisical/universal-auth.json`,
          );
        }
        if (sub === "share") {
          const { results } = await callOp("logins share", { ...(id && { id }) });
          for (const r of results) {
            const account = r.account ? ` (${r.account})` : "";
            console.log(
              r.skipped
                ? `${r.id.padEnd(10)} not shared: ${r.skipped}`
                : `${r.id.padEnd(10)} shared${account}; every machine signs in with it`,
            );
          }
          return;
        }
        if (sub === "signin") {
          if (!id || !isSignInLogin(id)) return die(`logins signin ${signInLoginIds.join("|")}`);
          const add = values.new === true;
          if (add && (id !== "infisical" || !rest[1])) return die("logins signin infisical <profile> --new");
          const signedIn = await lg.signInLogin(s, id, { profile: rest[1], add, terminal: true });
          const what = id === "infisical" ? `Infisical profile ${signedIn}` : `${LOGIN_KINDS[id].name} (${signedIn})`;
          return console.log(`${what} signed in and shared; every machine signs in with it`);
        }
        if (sub === "remove") {
          if (id !== "infisical" || !rest[1]) return die("logins remove infisical <profile>");
          await callOp("logins remove", { profile: rest[1] });
          return console.log(`Infisical profile ${rest[1]} removed here and from every machine`);
        }
        if (sub === "forget") {
          await callOp("logins forget", { id: id ?? die(`logins forget ${loginIds.join("|")}`) });
          return console.log(
            id === "infisical-identity"
              ? "ok; removed from every machine"
              : "ok; machines already signed in stay signed in",
          );
        }
      } catch (e) {
        return die(getErrorMessage(e));
      }

      const list = lg.listLogins(s);
      if (!list.length) {
        return console.log(
          `No shared logins. Share this machine's ${sharedLoginIds.map((id) => LOGIN_KINDS[id].name).join(", ")} logins with: agentgate logins share`,
        );
      }

      for (const l of list) {
        const broken = l.error ? undefined : l.problems.find((p) => p.node === s.nodeId)?.problem;
        const here = broken
          ? `not working here: ${broken}`
          : l.from === s.nodeId
            ? "shared from here"
            : l.signedIn
              ? "signed in here"
              : "not signed in here yet";
        console.log(
          `${l.id.padEnd(10)} ${(l.account || "-").padEnd(28)} from ${l.from.padEnd(12)} ${here}${l.error ? `: ${l.error}` : ""}${l.holder ? ` (refreshed by ${l.holder})` : ""}`,
        );

        for (const p of l.profiles ?? []) {
          const why = p.problem ? `: not working here: ${p.problem}` : "";
          console.log(`${"".padEnd(10)} profile ${p.name}${p.email ? ` (${p.email})` : ""}${why}`);
        }
        for (const p of l.problems.filter((p) => p.node !== s.nodeId)) {
          console.log(`${"".padEnd(10)} not working on ${p.node}: ${p.problem}`);
        }
        if (l.waiting.length) console.log(`${"".padEnd(10)} not picked up yet on ${l.waiting.join(", ")}`);
        if (isSignInLogin(l.id) && l.problems.length) {
          const profile = l.id === "infisical" ? " [profile]" : "";
          console.log(
            `${"".padEnd(10)} to fix, on a machine with a browser: agentgate logins signin ${l.id}${profile}`,
          );
        }
      }
      return;
    },
  }),
];
