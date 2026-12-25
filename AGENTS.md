# Agentgate

Agentgate is one daemon per machine, written in Blood. It pools several Claude and Codex subscriptions and moves to the next account when one hits its limit, hosts MCP servers and skills per GitHub repo, and shares all of it between the user's machines over Tailscale or an end-to-end encrypted relay. T3 Code, Claude Code, Codex and Claude Desktop run the sessions; agentgate sits underneath them.

## What we never compromise on

### 1. The daemon is the product

The CLI and daemon must work on their own, including on a headless Linux server with no app. The native desktop app is an optional client of the daemon's control API. Anything a user can do in the app must also be possible from the CLI, and the app must never hold state or logic the daemon does not.

### 2. Every machine stands alone

Paired machines keep working while the others are offline, and catch up when they come back. There is no leader and no consensus. Records converge by last-writer-wins and deletions are kept as tombstones, so an offline machine can never bring old configuration back.

### 3. Credentials are the user's crown jewels

The store holds working logins for real subscriptions and MCP servers. Secrets leave a machine only to a paired machine or encrypted for the relay; the relay only ever sees ciphertext. Status, logs and errors never contain tokens, header values, command environments or URL credentials. A relay invite is a master key.

### 4. Quiet and dependable

Users stop noticing agentgate when it works, and that is the goal. A model request must not fail because of us when another account has room. Never replay a tool call whose outcome is uncertain, and never surprise the user by changing their Claude, Codex or Claude Desktop setup without being asked.

## A note from the maintainer

Prefer the smallest model that makes the correct behavior unsurprising. Do not preserve complexity because it exists, and do not add machinery because it looks architecturally impressive. Measure twice, cut once, and YAGNI. Honor the intent of the request in a minimal and realistic way, and push back on scope creep.

Treat this document as good defaults, not hard rules. The developer's instructions override anything here. If a rule fights the task in front of you, say so loudly and get a human sign-off before breaking it.

Most agentgate work is done by agents running inside T3 Code worktrees on the developer's own machine, next to their live agentgate install. Be careful with anything that touches running processes or real state.

## Glossary

- **you** means the agent reading this file and changing agentgate.
- **we** and **maintainer** mean the people building agentgate, who you are talking to now.
- **user** means the person who installs agentgate on their machines.
- **node** means one machine running the daemon, with its own store and name.
- **store** means a node's SQLite database in its agentgate home (`AGENTGATE_HOME`, normally `~/.config/agentgate`).

Domain terms (account, pool, holder, record, peer, relay group, project, virtual project and more) are defined in [docs/internals/glossary.md](docs/internals/glossary.md).

## The ways to hurt yourself

1. **Touching the live install.** `~/.config/agentgate` is the developer's real store, with working logins for their subscriptions. Some providers rotate refresh tokens, so a dev daemon that refreshes a copied token logs the real install out. Running from a source checkout uses the checkout's gitignored `.agentgate` and a port derived from its path (`daemon/kit/home.blood`), so leave `AGENTGATE_HOME` and `AGENTGATE_PORT` unset. Reading the live store is fine; use `bun run seed-dev-store` to copy it (see Test data). Never point a daemon at it, open it read-write, or clean it up.
2. **Changing the machine's real setup.** The developer's live daemon runs as the `dev.agentgate` launchd/systemd service on port `7878`, and their own `~/.claude`, `~/.codex` and Claude Desktop may route through it. Checkout code refuses `service install|start|stop`, `setup --primary|--mcp` and Claude Desktop switching (`home.live_only` in `daemon/kit/home.blood`). Do not work around that guard, and never run an installed `agentgate` binary to test a change.
3. **Killing by pattern.** Never `pkill -f agentgate`, `pkill bun` or kill a PID found by matching a name or path. The live service and other worktrees' dev servers match the same patterns. Kill only a PID you captured when you started the process.
4. **Leaking secrets.** Keep tokens, the admin token, pairing codes, relay invites and remote endpoint secrets out of logs, test fixtures, commits, screenshots and replies. Never run `relay rotate`, `unpair` or `relay leave` against a real install.

## Hit every surface

The most common defect is a change that works on the path you tested and is missing everywhere else. Before calling work done, walk this list and say which entries applied:

- **Entry points.** CLI (`daemon/app/cli.blood` and area services), the control API (`daemon/app/api.blood` and area routes) and the desktop views (`app/view/`). A write the CLI and the app both offer is one `control.*` service with `@derive(ops.Family)`, which gives both entry points at once.
- **Providers.** Claude, Codex and Cursor each have an adapter in `daemon/llm/`. Provider-shaped features need a decision for each, even if the decision is "not supported".
- **Sync.** A new record kind or field must sync over peers and the relay, survive a tombstone, and merge with a peer on the previous version. Ask whether `NODE_PROTOCOL` (`daemon/store/store.blood`), `PROTOCOL` (`daemon/sync/relay/calls.blood`) or `API_VERSION` (`daemon/protocol/ids.blood`) must change, and whether backups export and restore it, including `export --no-secrets`.
- **Contracts.** Shared record types and wire formats live in `daemon/protocol/` (and `app/data.blood` for the app's view of `/api/status`).
- **Remote management.** The app can manage a remote node over Tailscale. Local-only actions (service, coding-tool setup, backups, Claude Desktop) must stay refused for remote connections. The one deliberate exception is `setup --primary` on a paired node, because routing your own server is set up from your laptop.
- **Platforms.** macOS launchd and Linux systemd, with and without the app, and both x64 and arm64 compiled binaries.
- **Reverse states.** If you added a way in, add the way out and the way to see it: enable needs disable, setup needs undo, pin needs unpin.
- **Docs.** Check whether the change makes the README or a doc inaccurate. Apply the [documentation rules](#documentation) before adding anything.

## Toolchain and running it

`scripts/env.sh <command>` runs a command with the pinned Blood and Clang (downloaded and hash-checked into `~/.cache/agentgate` on first use); `eval "$(scripts/env.sh)"` puts them in your shell.

- `bun install` installs Bun/JS tooling (`apps/site`, `@tauri-apps/cli` updater signer, `wrangler`). T3 worktrees get this from `t3.json`.
- `scripts/env.sh blood pkg fetch` fetches Blood packages once.
- `bun run dev` (`scripts/dev.sh`) builds and runs this checkout's daemon (and on a Mac, the desktop app beside it) on the checkout's `.agentgate` and derived port. `bun start` (`scripts/dev.sh serve`) runs only the daemon.
- `bun run cli -- <command>` (`scripts/dev.sh <command>`) runs the CLI against the checkout's state.
- `scripts/build.sh` builds `dist/agentgate-<os>-<cpu>` and runs `scripts/check.ts` (smoke test on the oldest supported CPU under QEMU or Rosetta). `relay/build.sh` builds `dist/relay.wasm`. `app/package-mac.sh` builds `dist/mac/Agentgate.app` on a Mac.
- Stop what you started, by the PID or terminal session you kept. See rule 3.

## Test data

An empty store is a bad test. With your dev daemon stopped, run `bun run seed-dev-store` (add `--force` to replace an existing one). It copies a read-only snapshot of the live store into the checkout, and keeps accounts, usage, MCP servers, projects, skills, other nodes and activity. It drops credentials, MCP secrets, env files, remote endpoint keys, peers, relay membership, registered checkouts and node-local state, and names the node `dev`. Accounts therefore show as needing login, and the dev daemon cannot refresh a real token, sync with a real machine, or link skills into a real repository. Copy in, never symlink: data flows into the checkout, never back.

## Verifying

- Use the smallest proof that the change works: `scripts/env.sh blood check`, `scripts/env.sh blood lint daemon/main.blood`, and `scripts/env.sh blood test daemon/<area>` (or a single `*_tests.blood` file).
- Daemon behavior changes ship with focused tests for that behavior. Test meaningful logic and observable behavior, not wiring or a mirror of the implementation.
- Put tests in `<file>_tests.blood` beside the file (`daemon/kit/example_tests.blood` shows the harness). `cli.typed("env ls")` types a command as a person does and returns what it printed; `cli.answered(name, json)` is the app's call.
- Format JS/TS/JSON/MD files you changed with `bun fmt --no-script <files>`. CI fails on unformatted files.
- Full local suites when needed: `bun scripts/test.ts [check unit app relay-shell] [--release]` and `bun scripts/try-update.ts` (install/update round-trip in offline Docker). Do not run repo-wide builds unless the task calls for them; CI owns the full matrix.
- Fake time through `std.sys.Clock.Test`, and stub HTTP through `http.Client.Stub`. Prefer awaiting the event that marks a milestone over sleeping.
- Live provider traffic, real logins, two physical machines, macOS builds/signing and installed services are outside Linux CI. Say when a change needs one of those checks rather than claiming it works.
- Do not verify in the desktop app or a browser unless the developer asks for it.
- Before calling work done, check the diff against [CODING_STANDARDS.md](CODING_STANDARDS.md).

## Pull requests

- Never open a PR unless the developer explicitly asks.
- Conventional commit titles in plain language: `fix(proxy): exhausted accounts no longer get retried`. CI enforces the format, and Release Please builds the changelog from it. PRs are squashed, so the PR title is the only changelog entry: give it the highest type among its commits, so a PR holding a `fix` commit is at least `fix`.
- Body: the problem in a sentence or two, then how you fixed it, then how you verified it. End with the model and harness that did the work. Follow `.github/pull_request_template.md`.
- UI changes need before and after images. Upload them to GitHub; never commit PR-only assets. On a machine that cannot run the desktop app, hand the thread to a Mac with the `handoff-thread` skill to take them.
- One request is one PR. Split it only when the maintainer asks.

## Documentation

Most code changes do not need a documentation change. Agents can read the code.

- `README.md` is the user guide: what agentgate does, how to start, and anything unintuitive. Keep it in the product's voice, without implementation details. Update the section for a feature when how to use it changes.
- `docs/user/` holds guides too long for the README.
- `docs/internals/` is for architectural decisions and their reasons, constraints that span components, and traps that are hard to discover from the source. Before adding a paragraph, ask what a maintainer would get wrong without it. If reading the code answers the question, leave it out.
- `docs/operations/` holds maintainer procedures: releasing, the relay, upgrades and live checks.
- Do not document every feature, enumerate fields or narrate control flow. Keep a local explanation in a code comment next to the code. Link to source instead of copying it.
- When a documented decision changes, rewrite or remove the affected text. Do not append a second account of the new behavior.

## Plans and work artifacts

- Do not commit implementation plans, research notes or agent scratch files. Keep them outside the worktree; `.plans/` is gitignored as a safety net.
- Track open work in a GitHub issue. A merged PR is the implementation record; do not keep a second checklist in the repository.

## Where code lives

- `daemon/` is the `agentgate` program (daemon, CLI and `agentgate mcp`). `kit/` has `kit.Error`, `web` (HTTP server and sharded client), `proc`, `files`, `home`, `db`, `kit.Crew`. `protocol/` has record types and rules. `store/` has records, merge, change feed and backups. `ops/` has the `@derive(ops.Family)` framework and CLI word parser. `app/` has `work`, `cli`, `areas`, `status` and the daemon loop. One folder per area (`llm/`, `mcp/` including `mcp/shim/`, `projects/`, `sync/`, `skills/`, `logins/`, `handoff/`, `setup/`).
- `app/` is the native Blood desktop app (macOS release; tests also compile on Linux with `scripts/linux-app.sh`).
- `relay/` is the Cloudflare Worker and Durable Object relay. Every decision is Blood compiled to WebAssembly (`relay/build.sh` → `dist/relay.wasm`); `relay/worker/shell.js` is the thin JavaScript Cloudflare requires (`relay/worker/shell.test.ts` fuzzes it).
- `apps/site/` is the static Astro landing page.
- `scripts/` holds toolchain (`env.sh`), build/check/pack/smoke/test/try-update scripts, and dev helpers.
- `licenses/` holds third-party notices bundled into `THIRD-PARTY-NOTICES.txt`.

Architecture and its constraints: [docs/internals/overview.md](docs/internals/overview.md).

## How Blood code is written here

- **An operation is a function of a service.** Each family is `service control.<Name>` with `@derive(ops.Family)`: its doc comments are the help, its parameters the JSON, and the derive writes the dispatcher and `Remote` client (`daemon/logins/env.blood` is the example). No operation is named by a string outside its `usage`, and no JSON is built or taken apart by hand between them.
- **Work beside answering is a `work.Work`.** Ask with `work.soon(.SyncPull(node))`. `Work.run` does it and `Work.ending` says how shutdown treats it.
- **Node-local state is a `store.Slot<T>`** (or `store.Note` for plain text, `Slots<T>` / `Notes` per id), declared once by its owning area.
- **A signature says what a function touches.** Name the narrowest services or bundle (`store.Writes`, `kit.Machine`, `web.Sockets`, area bundles). Keep `ag.All` to top-level dispatchers and tests. `blood lint daemon/main.blood` catches unused services.
- **Closed sets are enums**, decoded at the edge; `std.json.Value` is only for JSON whose shape is someone else's.
- **Threads, not an event loop.** Put a read and the write that depends on it in one `db.tx({ => ... })` (transactions nest). Never call another server, a child process or `sleep` inside a transaction.
- **Threads run out.** On machines with up to 16 CPUs `Tasks.carrier_limit` is 254. Long-lived sessions must not hold a thread: SSE streams stay in `web.serve` (`Exchange.stay`) and stdio MCP servers share `stdio.pump`.
- **State in memory** is a `shareable service` with a `Mutex`, listed in `ag.blood`. Never call another service while holding the mutex.
- **Cancellation & deadlines:** `HttpStream`, `http.Client`, `proc.run` and `Changes.wait` end on scope cancel; long loops check `work.Queue.is_stopping()`. Every network call and child process has a deadline.
- **Errors:** `fails { kit.Error }`. Only `User`, `Invalid`, `Conflict`, `Status` and `Call` are ever shown. Never put a token, header, command environment, argument list or URL credentials in an error or log line.
- **Blood traps:** integer overflow, out-of-range indexing and failed `assert` stop the daemon. Use `get_view`, `checked_*` and fallible parsing on external input. `bsqlite` falls back to a full-table scan on multi-param `IN (?,?,...)` predicates (prefer indexed equality). Call `try_send` before `close()` on a channel if another thread may be blocked in `recv_timeout`.
- **Transports stay thin.** A CLI command, control operation, API route or MCP tool parses input, calls one shared function, and maps errors. Put the logic where every entry point can reach it.
- **Comments and dependencies.** Comments explain why and how a thing is used, and move when the code moves — do not narrate each line. Prefer Blood's standard library first; a new dependency needs a reason a few lines of code cannot meet.
- **Signatures & docs:** `scripts/env.sh blood map --sig 'std.text.*'` (or any name under `std`, `http`, `bsqlite`).
