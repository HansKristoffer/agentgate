# agentgate

One daemon per machine that:

- pools several **Claude**, **Codex**, and **Cursor** subscriptions and moves to the next account when one hits its limit;
- hosts **MCP servers** and gives each GitHub repo its own set (e.g. a separate PostHog project per repo), plus general ones for every repo;
- **shares** all of it between your machines over Tailscale or an end-to-end encrypted relay, and keeps working when the other machines are offline.

T3 Code (or plain Claude Code / Codex) runs the sessions; agentgate sits underneath. The optional **Tauri macOS app** controls your local or remote setup. The daemon and CLI work independently, including on headless Linux servers. There is no web UI. See [running agentgate](docs/operations/running.md).

## Using the Claude Desktop app

You can set up Claude Desktop without a terminal. Open the Agentgate app, choose **Set up this machine**, then go to **Accounts**, which has a **Claude Desktop** panel. Choose one of two ways:

- **Switch accounts**: Claude Desktop stays signed in to your full Claude account (Chat, Cowork, Code). Agentgate keeps a saved login per account on this Mac and switches with one click, from the app or the menu bar. Desktop restarts when you switch.
- **Share automatically**: Claude Desktop's Code tab uses whichever subscription has room and moves on by itself. Desktop runs a separate local profile without Chat.

Agentgate's MCP servers also work in Desktop's Code tab. See [Using Agentgate with Claude Desktop](docs/user/claude-desktop.md).

## Install

Requirements: Linux or macOS, [Tailscale](https://tailscale.com) or a relay (see below) to connect machines, `claude` and/or `codex` CLIs for logging in, and Node (`npx`) or uv (`uvx`) for any stdio MCP servers you add.

```sh
npm install -g @hanskristoffer/agentpool   # installs the `agentgate` command (and an `agentpool` alias)
```

Without npm:

```sh
curl -fsSL https://raw.githubusercontent.com/HansKristoffer/agentgate/main/install.sh | sh
```

Update a machine installed this way with `agentgate update`: it installs the latest release and restarts the service, and also updates a global npm or bun install of agentgate that your PATH finds first. The CLI warns when it is not the release the daemon runs. `agentgate update <node>` does the same on a paired machine. Both wait until the machine reports the new release, and say so if it is still restarting after 90 seconds. The app lists machines on an older release under **Needs attention** on the overview, with an **Update** button under Machines. With npm, run `npm install -g @hanskristoffer/agentpool@latest` and `agentgate service restart`; the Mac app updates itself and its daemon, which then brings a global npm or bun install of agentgate on your PATH to the same release.

Or from source: `bun install && bun run build` (binaries land in `dist/`), or run `bun run cli -- …` directly.

## First machine

```sh
agentgate init                      # names the node after the host; add --always-on on a server
agentgate service install           # launchd (macOS) or systemd --user (Linux), and routes your coding tools
agentgate login claude --label work # official login in a temp dir, imported, then deleted
agentgate login codex --label personal
```

The first `service install` points the Claude Code, Codex and Cursor you already use at agentgate, so they use the pool with nothing to set in T3 Code (see [your own Claude Code and Codex](#your-own-claude-code-and-codex)). Add `--no-routing` to leave them as they are; undo it any time with `agentgate setup --primary off`. `agentgate status` shows which of them use agentgate.

You can do every setup step with the CLI. To use the native app, build it with `bun run build:desktop` and open **Agentgate.app**. It connects to `http://127.0.0.1:7878` by default. On a fresh machine, **Set up this machine** installs the bundled CLI in `~/.config/agentgate/bin`, initializes the store, starts a launchd service, and routes your Claude Code, Codex and Cursor the same way. Add that folder to your shell PATH to use the CLI. Closing or removing the app leaves that service and its CLI running.

The app has Overview, Accounts, MCP servers, Skills, Projects, Machines, T3 Code, Activity, and Settings screens. Overview lists anything that needs you, such as an account or MCP server to sign in to again, and the sidebar marks the screen where you fix it; `agentgate status` prints the same list. **Settings → Coding tools** routes your own Claude Code and Codex or undoes it, and can generate [separate folders for T3 Code](#or-separate-folders-for-t3-code) instead. The app's service and coding-tool controls apply only to its configured local daemon. Remote setup and services use the CLI on that machine. The one exception is routing: Machines shows whether each machine's own Claude Code and Codex go through agentgate, and its row menu turns that on or off there.

## A second machine (e.g. an always-on server)

There are two ways to connect machines, and a machine can use both:

- **Same network (Tailscale):** both machines are on your tailnet. Pairing uses a code that expires after 10 minutes.
- **Relay:** works across any network, without Tailscale. Every record is encrypted before it leaves the machine; the relay stores only ciphertext and can't read your credentials.

On the first machine, run `agentgate pair` or use **Pair a machine** in the app. `--tailnet` or `--relay` picks the method (with neither, Tailscale when it runs here, else the relay), and `--name` names the other machine (without it, it uses its hostname). Pairing is only offered on the daemon's own machine, since the code or invite it shows lets whoever has it read every login. It prints one command to run on the server, which installs agentgate, joins, and installs the service (on Linux this also runs `loginctl enable-linger` so it survives logout/reboot), which routes that machine's own Claude Code and Codex through agentgate with no further setup (undo with `agentgate setup --primary off`):

```sh
curl -fsSL https://raw.githubusercontent.com/HansKristoffer/agentgate/main/install.sh | AGENTGATE_NAME=srv sh -s -- join agr1.…
```

If agentgate is already installed there, `agentgate join agr1.…` (relay) or `agentgate join http://mac.<tailnet>.ts.net:7878 <code>` (Tailscale) joins without reinstalling. Mark an always-on server with `agentgate init --always-on`, `agentgate nodes always-on <node> on|off`, or **Mark as always on** in its ⋯ menu on Machines.

The server now has every account, MCP instance and repo mapping, and takes over token refreshes.

To sign every machine in to GitHub, Infisical, OpenCode, Antigravity, Vercel and Google Cloud as you, run `agentgate logins share` on the machine where you are signed in, or use **Share** under **Shared logins** on the Machines screen. It shares the `gh` login for github.com, the Infisical CLI login, OpenCode's API keys, the Antigravity CLI (`agy`) login, the Vercel CLI login and gcloud's application-default login, skipping any this machine doesn't use. Every paired machine, including servers that join later, then runs `gh auth login` and `gh auth setup-git` with that token (so `gh` must be installed there) and gets the same Infisical sessions. The machine that shared re-reads its logins every ten minutes, so if you log in again there, the others follow. Infisical must keep its login in a file: if it uses the system keychain, run `infisical vault set file` and `infisical login` first. `agentgate logins` and the Machines screen show whether this machine is signed in with each login, and `agentgate logins forget github|infisical` stops sharing; machines already signed in stay signed in.

The Infisical CLI keeps one profile per account, self-hosted instance or organization, and agentgate shares every profile that is signed in, so projects in any of them work on every machine. Pick one per command with `--profile` or `--org`, or bind a repository to one: choose **Infisical profile** in the repository's menu under **Projects** (or run `agentgate project infisical <owner/repo> <profile>`, with `default` to undo it), or run `infisical profile bind <profile>` in its checkout on the machine that shares. Every machine then binds its own checkouts and worktrees of that repository to the same profile, so `infisical run` there needs no flag. Bindings you make on another machine stay on that machine and win over the shared ones; `infisical profile current` shows which profile a directory uses. To add one, choose **Add sign-in** under Infisical in **Shared logins**, name the profile and pick the account and organization in your browser, or run `agentgate logins signin infisical <profile> --new`. Each profile is listed there with its own **Sign in**. To remove a profile you no longer use, choose **Remove profile** in its menu or run `agentgate logins remove infisical <profile>`; that signs out its session and takes it off every machine.

Vercel replaces its refresh token on every renewal and revokes the old one, so agentgate handles the Vercel CLI login the way it handles your Claude and Codex accounts. Sharing hands the login to agentgate, and one machine, its holder, renews it for all of them before it expires. An always-on server takes that role over from a laptop, so the login keeps working while your laptop sleeps. Every machine's `auth.json`, including the one you shared from, keeps only the current access token, so no `vercel` command or `@vercel/oidc` renews it on its own. Running `vercel login` again on the machine that shared it shares the new login. A machine that has its own `vercel login` keeps it and says so under **Shared logins**; run `vercel logout` there to use the shared one. The Vercel CLI must keep its login in `auth.json`, which is its default. **Shared logins** and `agentgate logins` show which machine refreshes it.

gcloud's application-default login (`~/.config/gcloud/application_default_credentials.json`, what Google's client libraries and `gcloud auth application-default print-access-token` use) is copied to every machine; gcloud's own `gcloud auth login` account stays on each machine. Some Google Workspace organizations end that login daily. Every machine then shows it as not working, and **Sign in again** under **Shared logins**, or `agentgate logins signin gcloud`, runs `gcloud auth application-default login` in your browser and shares the new login right away.

A machine that gets the Antigravity login and has no `agy` installs it with Google's installer (into `~/.local/bin`, without touching your shell profile) and signs it in: in the Keychain on a Mac, in `~/.gemini/antigravity-cli` on a Linux server. A Linux desktop that keeps `agy`'s login in its system keyring is not covered.

OpenCode shares only API keys (such as OpenRouter or your own endpoints), which every machine with OpenCode imports with `opencode auth import`; logins that refresh, such as GitHub Copilot, stay on their machine. Providers you defined yourself also need their entry in `~/.config/opencode/opencode.jsonc` on the other machine, which agentgate leaves alone.

An Infisical login expires after a few days and can't be renewed, so you have to log in again. Every machine checks whether its shared logins still work, and the overview and `agentgate logins` name the machines where one doesn't, such as an expired Infisical session or a GitHub token that was revoked. Click **Sign in** on the overview, or next to the profile under **Shared logins**, to log in to Infisical again in your browser; agentgate then shares the new session with every machine. The browser login has to finish on the machine that runs it, so use the app on your laptop, or run `agentgate logins signin infisical [profile]` in a terminal on any machine (without a profile it signs in the next one that expired; each profile has its own session), where the Infisical CLI also accepts the token its sign-in page shows when it can't reach a server. For tools that run on their own, such as servers, set an Infisical machine identity once instead: create one with Universal Auth in Infisical and give it access to your projects, then choose **Set** next to **Infisical machine identity** under **Shared logins**, or run `agentgate logins identity --client-id <id>` (it asks for the secret; `--site` defaults to the Infisical instance your CLI uses). agentgate checks it with Infisical and writes it to `~/.infisical/universal-auth.json` on every machine, including servers that join later. hanzio uses that file when a process has no `INFISICAL_CLIENT_ID` and `INFISICAL_CLIENT_SECRET`. `agentgate logins forget infisical-identity` removes it from every machine.

**The relay invite never expires and is a master key.** Anyone who has it can read every account and MCP login, so share it privately. If it leaks, run `agentgate relay rotate` and have every relay machine join again with the new command. Removing a relay machine (`agentgate unpair <node>` or **Remove** in the app) rotates the same way. A rotation can't revoke Tailscale links, so also unpair the removed machine on every machine you keep. By default it uses the hosted relay at `https://agentgate-relay.hanskristoffer.dk`. To use your own instead, deploy `apps/relay` to your Cloudflare account (see [the relay](docs/operations/relay.md#deploying-and-self-hosting)) and pass `--relay-url`, or set `AGENTGATE_RELAY_URL`. `agentgate relay status` shows sync state and errors.

To control the server from the native app over Tailscale, open the connection settings at the bottom of the sidebar, enter `http://srv.<tailnet>.ts.net:7878`, and paste the token printed by `agentgate admin-token` on the server. Remote management uses bearer authentication over Tailscale. The relay carries sync only, not remote management.

## Machine health

Each Linux machine can show its own health: CPU, load, memory, disk, time spent waiting for CPU, memory or disk, disk and network traffic, the agents and CI runners it is running, Docker's disk use and containers, the programs using the most CPU, and charts of the last hour. In **Machines**, choose **Show health** in a machine's ⋯ menu. `agentgate health [--node <node>]` prints the same numbers in a terminal, and `--json` prints them for a script.

- It works on Linux machines only, because it reads `/proc`. A Mac says so.
- It takes the same sign-in as the rest of the app and reaches other machines over Tailscale or the relay. Nothing is served on your tailnet without a token. It shows program names and resource use, never command lines, credentials or accounts.
- A machine on an older release can't report its health until you update it.
- It measures only while someone is looking. The charts start when you first open it and stop a minute after the last view; the next view, like a restart, starts them over.

## T3 Code

T3 Code's default Claude and Codex instances run your own Claude Code and Codex, which the first `agentgate service install` routes through agentgate, so there is nothing to set in T3 Code. One instance per provider covers every account; the daemon switches eligible accounts when quota is exhausted. Account-specific continuations require their original account; if it is unavailable, the client receives an explicit restart error. In the app's **Accounts** screen, click an account's pin to prefer it for its provider. The pin applies to the next request in every routed session and syncs to paired machines; while the pinned account has no room, the pool falls back to another one. Click the pin again to go back to automatic. The CLI equivalent is `agentgate accounts pin <id>` / `agentgate accounts unpin <id>`.

**Cursor** accounts can be added too (`agentgate login cursor`, or **Add account** in the app). Agentgate keeps their logins, shows each account's monthly plan usage, counts their tokens in the overview chart (read from Cursor's usage history every 15 minutes), and syncs the accounts to paired machines. Agent runs are pooled like Claude and Codex: set `CURSOR_API_BASE_URL` to `http://127.0.0.1:<port>/cursor` (the address `agentgate status` prints, with `/cursor` on the end). Other Cursor calls keep the CLI's own login. A machine on an older agentgate stops syncing once a Cursor account exists, until it is updated.

**Antigravity** isn't pooled: its models are Google's. The overview chart still counts its tokens, read every five minutes from the conversations the Antigravity CLI (`agy`) and the Antigravity app keep in `~/.gemini`, and shared with your other machines once they all run this version. Conversations from the app's first version are encrypted, so they are read through the app while it is open.

### Your own Claude Code and Codex

The first `agentgate service install` on a new machine routes them, and `agentgate setup --primary` does it any time. It adds `ANTHROPIC_BASE_URL` to `~/.claude/settings.json` and the agentgate MCP server to `~/.claude.json`, so the Claude Code you already use (and T3's default Claude instance) goes through agentgate while keeping its own login. Where Claude Code has no login or its saved login has ended, it also sets a placeholder `ANTHROPIC_AUTH_TOKEN` so model requests can still use the pool. Once you sign in, the daemon removes the placeholder again, because Claude Code turns off your claude.ai connectors while any auth token is set. If your local Claude Code login expires, Accounts shows **Sign in to Claude Code** on that account. It renews this machine's own login; **Sign in again** renews a pool login. From a terminal, run `claude auth login`, or `agentgate accounts claude-code login` to start the same browser flow through the daemon. If the browser shows a code, paste it in the app or send it on stdin to `agentgate accounts claude-code finish`. Start a new thread afterwards. Claude Desktop is not affected: it sets its own API address; see [Claude Desktop](docs/user/claude-desktop.md). For only the MCP servers, use `agentgate setup --mcp`. That, and `setup --primary`, also write `~/.cursor/mcp.json` where Cursor is installed, so Cursor and the Cursor CLI get the same servers, and `~/.gemini/config/mcp_config.json` where the Antigravity CLI (`agy`) has run, for `agy`. If you install either one later, the daemon adds the server within a minute while the MCP servers are on. Claude Code sometimes saves `~/.claude.json` without the agentgate MCP server; while you have it on, the daemon puts it back within a minute, and `agentgate status` says when it did. Remove it with `agentgate setup --mcp off`, not `claude mcp remove`, which the daemon undoes. After agentgate's binary moves or its port changes, the daemon also updates these MCP entries. Start a new session to pick them up. Model requests use the pool. When a client sends its own login, other requests keep it, and it is also the last resort when every pooled account is exhausted. Undo with `agentgate setup --primary off` (the previous base URL is restored, and later settings edits are preserved). It does the same for `~/.codex/config.toml` (or `$CODEX_HOME`): an `agentgate` model provider with `requires_openai_auth = true`, so Codex, the Codex app and T3's default Codex instance send their own ChatGPT login along as the last resort. Where Codex has never been signed in, it writes a placeholder API key to `~/.codex/auth.json`, so `codex login status` and T3 Code see Codex as signed in; undo removes it again. Add `--node <name>` to switch a paired machine from the one you are on. Keep the service installed: while the daemon is down, Claude Code and Codex can't reach their providers.

### Or: separate folders for T3 Code

To have only T3 Code use agentgate, turn routing off (`agentgate setup --primary off`) and run `agentgate setup`. It writes a Claude config dir (whose `settings.json` points Claude Code at the daemon) and a Codex home. In T3 Code, add one provider instance per provider:

| Provider | T3 setting                                              |
| -------- | ------------------------------------------------------- |
| Claude   | `CLAUDE_CONFIG_DIR path` = `~/.config/agentgate/claude` |
| Codex    | `CODEX_HOME path` = `~/.config/agentgate/codex`         |

### Hand threads between machines

Start a thread on your laptop, hand it to an always-on server while you are away, and hand it back to test and push. A handed-off thread moves with its Claude Code or Codex session and its code: unpushed commits and uncommitted, untracked and gitignored files, such as plans in `.plans`. Dependency and build folders such as `node_modules`, `.venv`, `target` and `dist` stay behind, and the other machine's setup script makes them again. [Env files](#env-files-between-machines) the repository saves for every machine travel through their own store instead, so each machine keeps its own. Code travels directly between the two machines over Tailscale, or end-to-end encrypted through the relay; nothing is pushed to `origin`.

Connect agentgate to the T3 Code on each machine once: on the T3 Code page open **Machines** and choose **Connect T3 Code** in that machine's row, or run `agentgate t3 connect` there (`--node srv` sets up another machine from the one you are on). T3 Code must be running on that machine; its own `t3` command creates a pairing link that agentgate redeems right away, over that machine only. Pair again the same way when agentgate asks. If that machine has no `t3` command, create a link in T3 Code under **Settings → Connections** (turn on **Network access**, then **Create link** with **Standard** permissions) and paste it into **Connect with a pasted link**, or run `agentgate t3 connect <link>`. The machines must be paired over Tailscale or in the same relay group. A handoff moves the session between the homes T3 Code's Claude and Codex providers use on each machine, whether that is `~/.claude`, `~/.codex` or the agentgate home above.

To connect a T3 Code app to one of your machines, for example a new server, choose **Create pairing link** in its row (or `agentgate t3 pair --node srv`) and open the link in T3 Code under **Settings → Connections**. It works once, for five minutes. **Create pairing link over Tailscale** (`--tailscale`) also makes that machine's T3 Code reachable on your tailnet through Tailscale Serve, which stays set up until you remove it.

```sh
agentgate threads                    # active threads on every machine
agentgate handoff <thread>           # to the first available always-on machine
agentgate handoff <thread> --to here # bring a thread to the machine you are on
agentgate handoffs                   # recent handoffs, with step timings
agentgate handoffs cancel <id>       # give up a handoff stuck waiting for the other machine
```

In the app, the **T3 Code** page shows every machine's threads with **To server** or **To here**. An agent can hand itself off with the `agentgate__handoff_thread` tool, which appears in sessions once T3 Code is connected.

What to expect:

- A working thread is stopped, moved, and continued on the other machine. On the source it is archived, and the uncommitted changes that were sent are kept in a `git stash` so the worktree is clean for the return trip. That stash is dropped when the thread comes back, because its changes come back with it. Gitignored files stay where they are, and the versions that come back replace them.
- The other machine reuses a worktree already on the thread's branch, or creates one and runs the project's setup script. Later trips reuse it, so setup runs once per branch and machine.
- If the other machine's checkout has its own changes or commits, it keeps them and the handoff reports a warning. Your uncommitted changes then stay where they were.
- If the other machine has its own version of a gitignored file the thread brings, such as a plan edited there, that version goes to a `git stash` there and the handoff reports a warning.
- The first time a thread arrives on a machine, T3 Code fails the first message sent to it there. agentgate sends that message for you, asking the agent to reply "Ready", and sends it again when it fails, so your own first message works. A thread that was working then gets "Continue where you left off.", and messages you had queued are queued again behind it, in order. Background tasks such as a command watching a PR are stopped on the machine the thread leaves, and the agent is told which ones were running so it can start them again. Later trips to the same machine reuse the thread and skip this.
- A thread that comes back to a machine shows the messages it got on your other machines in the meantime. T3 Code cannot add them to a thread itself, so agentgate writes them into T3 Code's own database, which T3 Code does not support. If T3 Code misbehaves after a handoff, turn this off with `agentgate t3 history off` or **Show messages from other machines** on the T3 Code page: the thread then shows only what happened on that machine, and the agent still has the whole conversation. Threads that left a machine before this release come back without them.
- The first time a thread arrives on a machine, T3 Code's import also picks up other recent Claude Code or Codex sessions run in that project's main checkout, so threads that ran there can show up twice. Threads in worktrees are not affected, and later trips skip the import.
- A handoff that fails before the other machine has the thread leaves it where it was, and your queued messages are queued there again. One left waiting for a machine that went away can be cancelled with **Cancel** under **Recent handoffs** or `agentgate handoffs cancel <id>`. If that machine cannot be reached, it may already have the thread: check it before you carry on where you are.
- Through the relay, a handoff can move up to 512 MiB of code and session; the relay sees only encrypted data, its size and timing. Pair over Tailscale for larger repositories.
- Claude Code and Codex threads only: T3 Code cannot import Antigravity sessions yet. A Codex session that is a fork of another, or that Codex has compressed, stays where it is, and a Codex thread's own sub-agents stay behind. A Codex thread continues with the model provider it started with, so the other machine's Codex must have it too; with `setup --primary` on both machines that is agentgate. Attachments, including those on queued messages, and earlier turns' diffs stay behind.
- agentgate's T3 Code token lasts 30 days. `agentgate t3` and the app show when to pair again.

### Keep projects in sync

A repository can have a setup command that T3 Code runs in each new worktree of it on every machine, in place of T3's default project script (such as `pnpm install` for a pnpm repository where the default is `bun install`). Choose **Setup command** in the repository's menu under **Projects**, or run `agentgate project setup <owner/repo> "<command>"` (`none` removes it). Each machine with T3 Code connected puts it first in that T3 project's scripts as the only one marked to run on worktree creation, so a default such as `bun install` doesn't run as well. When you remove the command, it takes it out and the other scripts run on worktree creation again as before; other projects stay as they are.

Turn on **Keep projects in sync** on the T3 Code page, or run `agentgate t3 sync on`, and a GitHub project you add in T3 Code on one machine shows up in T3 Code on your other machines. Machines check every 30 seconds, and opening the T3 Code page checks right away. Each machine needs T3 Code connected as above. A machine that already has a checkout of the repository gets a project for that checkout. Otherwise T3 Code clones it into the clone folder (`agentgate t3 dirs`) with that machine's own GitHub login, so `gh` must be signed in there (`agentgate logins share` does that for every machine). It clones over HTTPS, or over SSH when that machine's existing checkouts use SSH. Removing a project only removes it on that machine, and agentgate never adds it back there. A clone that failed is the exception: remove it in T3 Code and agentgate tries again.

The proxy provides quota freshness and reset visibility, searchable **Activity** with request attempts and stream outcomes, bounded retries and local cooldowns, routing strategies and optional session affinity, model discovery/aliases/policies, batch verification, and revision-safe configuration previews. See [the proxy guide](docs/user/proxy.md) for controls, CLI examples, defaults, and upgrade requirements. Codex background usage polling is opt-in pending live endpoint validation.

## MCP servers per repo

In the native app (MCP servers), paste a server's URL and a name and click **Connect**, then choose the projects that use it (**Global defaults** puts it in every repository). If the server uses MCP OAuth, the browser opens to sign in; its callback completes in the daemon, which connects to the server and shows it as available. agentgate keeps the login, refreshes it, and syncs it to your other machines. **Choose projects** in a server's ⋯ menu changes where it is used later. Presets cover common hosted servers (PostHog, Linear, Sentry, Notion, Supabase, Stripe, Vercel, Cloudflare, Neon, Railway, Context7, and Intercom for US and EU workspaces), Figma through its desktop app, a per-worktree filesystem server, and Infisical, which signs in with the [Infisical machine identity](#a-second-machine-eg-an-always-on-server) set under **Shared logins**. Figma's hosted server only accepts the coding tools on its own list, so the Figma preset connects to the desktop app's server instead: in the Figma desktop app, open a file, switch to Dev Mode and click **Enable desktop MCP server** (it needs a Dev or Full seat on a paid plan). Each machine reaches the Figma app running on itself. The **Google** presets are Firebase, a local server that signs in with `firebase login` on each machine, and Google's hosted Firestore, Cloud Logging, Developer Knowledge and Cloud CLI servers. Google's servers don't support MCP OAuth sign-in, so they use the [gcloud login under **Shared logins**](#a-second-machine-eg-an-always-on-server) instead: sign in once with **Sign in** on one of them or `agentgate logins signin gcloud`, and every machine can reach them. Google bills the calls to that login's quota project; set it with `gcloud auth application-default set-quota-project <project>` and share the login again. Servers that take an API key instead get it under **Extra headers** (`Authorization: Bearer …`); the same field pins a server to one project (`x-posthog-project-id: 12345`).

From the CLI:

```sh
agentgate mcp add geysier https://app.geysier.com/api/mcp   # says so when the server needs a login
agentgate mcp login geysier                   # sign in; the daemon receives the callback
agentgate mcp add posthog-lullu posthog --header "x-posthog-project-id: 12345"
agentgate mcp add fs filesystem               # presets: agentgate mcp presets
agentgate mcp add mytool --command "npx -y @some/mcp-server" [--per-session]

agentgate mcp projects fs '*'                 # * = Global defaults, in every repository
agentgate mcp projects geysier Geysier/gey-mono Geysier/gey-fw
agentgate project set Lullu-ai/lullu posthog=posthog-lullu   # under a tool prefix of your own
agentgate project show Lullu-ai/lullu   # its servers, Infisical profile, setup command, synced files and skills
agentgate mcp test posthog-lullu
```

A server can have any name, such as "PostHog Lullu"; its slug (`posthog-lullu`) becomes its id and the default tool prefix, and `agentgate mcp label <id> <name>` changes only the name shown in the app. The alias is the tool prefix: in every repo mapped to `posthog-lullu` under the alias `posthog`, the agent sees `posthog__…` tools that reach that repo's PostHog project. The repo is taken from `git remote get-url origin` in the session's working directory (override with `AGENTGATE_PROJECT=owner/repo`). Running Claude Code sessions pick up new servers and mapping changes without a restart. Codex reads the tool list only when a session starts, so start a new Codex session to see them.

Every tool and every server's instructions cost an agent context in every session, so map a server only to the repos that use it rather than to Global defaults. Agents see the servers' instructions merged into one text of at most 4,000 characters, which is what Claude Code keeps; when they are longer, each server keeps its first lines. You can also narrow what a server offers, under **Tools and limits** in its ⋯ menu or from the CLI:

```sh
agentgate mcp tools railway get-logs list-deployments list-services   # offer only these tools (none: every tool)
agentgate mcp instructions railway "Pass a filter to get-logs."       # replace its instructions; --hide drops them
agentgate mcp limit railway 10000 [--tool get-logs]                   # cut longer results; off, or default
agentgate mcp defaults railway get-logs '{"limit": 30}'               # arguments a call gets unless the agent passes them
```

A tool result longer than 20,000 characters is cut there, with a note telling the agent to ask for less. `agentgate mcp test <name>` lists a server's tools with these settings (it asks the running daemon, over the connection sessions use), `agentgate project tools <owner/repo>` lists every tool that repo's sessions see with the size of their definitions (agents load a tool's whole definition before calling it, so the large ones are named), and `agentgate service logs` shows one line per tool call with its server, tool, time and result size.

## Skills per repo

Skills are installed once and synced to every machine like MCP servers; you choose which repos use each one. In the native app, **Skills → Add skills** offers each source as a tab: **skills.sh** searches the [skills.sh](https://skills.sh) directory, **Source** uses the pinned `skills@1.7.0` CLI and accepts (`owner/repo`, `owner/repo@skill`, a Git or GitHub URL, a folder), and **Write** writes a SKILL.md by hand. Then pick **Every session** or specific repos.

```sh
agentgate skills find postgres
agentgate skills add vercel-labs/agent-skills --skill web-design-guidelines --project Lullu-ai/lullu
agentgate skills add ./my-skill --project '*'
agentgate skills new release-notes --file SKILL.md
agentgate skills projects web-design-guidelines Lullu-ai/lullu other/repo
agentgate skills update                     # refetch every installed skill now (the daemon does it hourly)
agentgate skills prepare .                  # wait for checkout links before launching an agent
```

**Synced repo** keeps a public repository's skills in sync instead of copying them once: agentgate installs every skill in its `.claude/skills` and `.agents/skills` folders, asks whether they are for every session or specific repos, and checks for new commits every 10 minutes. New skills in the repository are used where it is connected, and skills removed from it are removed. To stop using one of its skills, unlink it from its projects; disconnecting removes them all. A skill whose name you already have from another source is skipped; **Use this repo's** in the repository's ⋯ menu replaces the other one with the repository's copy.

```sh
agentgate skills repo add https://github.com/owner/team-skills --project '*'
agentgate skills repo projects owner/team-skills Lullu-ai/lullu   # where its skills are used
agentgate skills repo use owner/team-skills retro                 # replace your other retro with the repo's
agentgate skills repo ls | sync | rm owner/team-skills
```

Fetching needs Node (`npx`) or Bun (`bunx`) on the daemon's machine, and connected repositories need `git`; other machines get the files through sync. Each node writes skills to `~/.config/agentgate/skills/<name>` and only creates symlinks to them:

- **Every session**: the Claude and Codex folders `agentgate setup` writes (`~/.config/agentgate/{claude,codex}/skills`), plus `~/.claude/skills` and `~/.codex/skills` while `setup --primary` is on, and `~/.gemini/config/skills` (the Antigravity CLI) while it has agentgate's MCP server.
- **One repo**: `.claude/skills/<name>` in the main checkout (Claude Code falls back to it from worktrees) and `.agents/skills/<name>` in the main checkout and every worktree (Codex). The entries are added to `.git/info/exclude`.

Cursor also reads `~/.claude/skills`, `~/.codex/skills` and a repo's `.claude/skills` and `.agents/skills`, so it gets the same skills, except from the separate folders `agentgate setup` writes. The Antigravity CLI reads a repo's `.agents/skills` too.

Claude Code and Codex read skills before a session's MCP servers start, so repo links must exist ahead of time. A repo is known on a machine once it is a project in that machine's T3 Code (with T3 Code connected; this includes clones from [project sync](#keep-projects-in-sync) and handoffs), after its first agentgate session there, or after a scan under Projects → **Add project** → **Find on this machine** (`agentgate project scan <folder>`). A worktree T3 Code makes in its worktrees folder (`agentgate t3 dirs`) is picked up as soon as it appears, so its skills, synced files and Infisical profile are in place while its setup script still runs, even for a repo agentgate has not seen yet; from then on its worktrees are watched and new ones are linked with bounded retries and independent periodic repair. Outside T3 Code, register or scan a checkout before launching its first session; watcher timing cannot guarantee first-session readiness. Changes apply to new sessions. Agentgate never replaces a folder it did not create on its own: a name clash is listed under Skills → Skills need attention, where **Use Agentgate's** moves the existing folder to `skill-backups` in agentgate's state folder and links agentgate's copy, and **Keep this one** leaves it and stops linking agentgate's copy there on that machine (`agentgate skills conflicts`, `agentgate skills resolve <path> agentgate|keep`). A folder the repository tracks is never moved. Skills run with your agent's permissions and are copied to every paired machine, so install only sources you trust; the app and `skills add` show the skills.sh audit before installing, and `skills add` asks first (`--yes` installs without asking).

The app installs the exact files shown in a preview. Previews expire after ten minutes or cache eviction; preview again to continue. Skills installed from skills.sh, a source or a connected repository follow it and can't be edited; only hand-written skills can. Editing checks the saved revision and reports a conflict if another client or peer changed the skill. Skills → **Skills need attention** shows failed local materialization/link work, which the daemon retries automatically.

Bundles must contain a nonempty root `SKILL.md`, with unique portable paths and regular files. Symlinks and special files cannot be synced. Each bundle is limited to 3.75 MiB of base64 data (about 2.8 MiB of files) and 5,000 files; imports are limited to 100 skills and 24 MiB per pack. Large sources can be imported with `--skill` one skill at a time.

Repository-owned skills are mirrored only when you opt in with **Share repo skills between Claude and Codex** in a project's ⋯ menu in Projects, or `agentgate project mirroring <owner/repo> on|off`. Mirroring creates relative links that can be reviewed and committed. Stopping mirroring stops future maintenance and leaves existing links in place; repository-owned links are preserved.

### One AGENTS.md for every session

Instructions you want in every project, such as how you like commits written, go in one AGENTS.md that every machine shares. Each machine keeps it at `~/.config/agentgate/AGENTS.md`: open that file in any editor, and a save reaches your other machines within seconds. You can also edit it under **Skills → AGENTS.md**, from the command line, or by asking an agent, which reaches it through agentgate's `agents_md_read` and `agents_md_write` tools.

```sh
agentgate agents-md                       # where it is and what it says
agentgate agents-md set --file AGENTS.md  # replace it everywhere; an empty file removes it
```

Claude Code reads it as `CLAUDE.md`, and Codex and the Antigravity CLI as `AGENTS.md`, linked in the same places as skills for **Every session** (`~/.gemini/config/AGENTS.md` for Antigravity, which also keeps reading your `~/.gemini/GEMINI.md`). Your own `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md` or `~/.gemini/config/AGENTS.md` is never replaced: it shows up under Skills need attention, where **Use Agentgate's** moves it to `skill-backups` first. If two machines change it at once, the last save wins. Every machine must run a version of agentgate that knows it; until then it is not shared, and the app and the command name the machine to update.

## Env files between machines

Gitignored files such as `.env.local` or `apps/expo-app/.env` follow a repository to your other machines. If the repository uses [buncargo](https://github.com/HansKristoffer/buncargo), its file store (`~/.buncargo/files`) syncs on its own: save a file there with buncargo and every machine's store gets it. Otherwise, in a checkout run:

```sh
agentgate project files add .env.local apps/expo-app/.env   # save them for every machine
agentgate project files ls
agentgate project files cat .env.local                      # print the saved contents
agentgate project files set .env.local < new.env            # create or replace it on every machine
agentgate project files set .env.local --if-sha <sha256> < new.env   # unless saved again since (cat | shasum -a 256)
agentgate project files rm .env.local
```

In the app, choose **Env files** in a repository's menu on the Projects page to see its files, create one by entering its variables (or paste `NAME=value` lines), add one from a checkout on that machine, edit one's variables or text, or stop syncing one; a repository's row lists its files and says when they are not syncing. Run `add` again to save a newer version; the newest save of each file wins. A file created or edited in the app or with `set` also reaches that machine's checkouts, and every worktree of them, that have no copy yet or still hold the previous version; a checkout with its own changes to the file keeps them. A checkout agentgate creates, through a handoff or a clone, gets the files, and so does every checkout and worktree of a repository the machine knows, such as a worktree T3 Code just made: buncargo's `files pull` where the repository uses buncargo, otherwise each file that is missing, never replacing one that is there. A file you delete in a worktree stays deleted there. A handoff also carries the thread's own changes to those files. Files buncargo marks as machine-only stay on their machine.

Only github.com repositories sync, and all of a repository's files together can be about 700 KiB. Every machine must run agentgate 0.20.0 or later, because older versions drop the files when they save a project: until then none are saved, and the app and `project files ls` name the machine to update. The files sync like MCP secrets: end-to-end encrypted through the relay, and stored unencrypted in each machine's `agentgate.db`. `agentgate export --no-secrets` leaves them out.

An env file only reaches tools that read it. For a token a tool reads from your shell, such as one `.npmrc` uses for `pnpm install`, use a shell variable instead.

## Shell variables on every machine

Set an environment variable once and every machine's terminals, T3 Code setup scripts and agent sessions get it:

```sh
agentgate env set GITHUB_PACKAGES_AUTH_TOKEN   # asks for the value (or pipe it in)
agentgate env                                  # names, and whether this machine's shells read them
agentgate env rm GITHUB_PACKAGES_AUTH_TOKEN
agentgate env setup --undo                     # stop loading them on this machine
```

In the app, **Shell variables** on the Machines screen lists them; **Edit** shows and changes the values on that machine (paste `NAME=value` lines to add several).

Every machine keeps the variables in `shell-env.sh` in its agentgate home, and once there is a variable, each machine's daemon makes your shells read it by itself: it adds a block that loads the file to `~/.zshenv`, and for bash to the top of `~/.bashrc` (above the line that stops non-interactive shells) and your login profile. Claude Code runs commands with `bash -c`, which may read no startup file, so it also sets `BASH_ENV` in the `env` of Claude Code's `settings.json` (unless you set your own), which every session picks up right away. On Linux it sets `BASH_ENV` for systemd user services too; T3 Code's other agent sessions get the variables once T3 Code next restarts (`systemctl --user restart t3code`). Until then, the app (and a system notification) and `agentgate env` say that machine's T3 Code needs that restart. For what only one machine needs in those shells, such as a Node version manager or `JAVA_HOME`, put a `local-env.sh` next to `shell-env.sh`: the shared file loads it last, and agentgate never writes it. A change reaches new shells right away; shells already open keep what they had. `NODE_OPTIONS` is added to rather than replaced: the file appends its value only when the shell's `NODE_OPTIONS` lacks it, so a Node flag a tool sets for the commands it runs survives their `BASH_ENV`. `agentgate env setup --undo` takes it all out again and keeps it out on that machine, until `agentgate env setup` (or **Turn on** in the app) puts it back. Fish isn't supported. The values sync like MCP secrets, and `agentgate export --no-secrets` leaves them out. Every machine must run a version of agentgate that knows shell variables before one can be set.

## Your MCP servers and skills in Grok

Assistants such as Grok only accept an MCP server URL and an `Authorization` header. A **virtual project** gives them one: in Projects, choose **New virtual project**, pick its MCP servers and skills, then **Create endpoint for Grok** and copy the URL and `Authorization` value into Grok. One of your machines (an always-on server by default) answers through the relay. Grok also gets `skills__list` and `skills__read` tools, so it can find a skill and follow its SKILL.md.

```sh
agentgate project set @grok linear=linear posthog=posthog-lullu
agentgate skills projects release-notes @grok
agentgate remote enable @grok        # prints the URL and Authorization header
agentgate remote secret @grok        # new secret, same URL
```

Unlike sync, this traffic is readable by the relay (your logins stay on your machines), and anyone with the URL and secret can use those tools. See [remote MCP endpoints](docs/operations/relay.md#remote-mcp-endpoints).

## Commands

Run `agentgate --help`. A command refuses an option it does not know, so a misspelt flag fails instead of being ignored. Useful ones: `status` (also how late the daemon's event loop ran in the last minute), `accounts`, `accounts exhaust <id> [min]` (pretend an account hit its limit, for testing), `nodes`, `health [--node <node>]`, `unpair <node>`, `relay status|reconcile|rotate|leave`, `export [--no-secrets]`, `import-backup <file>`, `service logs`.

## Things to know

- **Once imported, a login belongs to agentgate.** Don't keep using the original `~/.claude` or `~/.codex` login: its CLI would refresh the token and log agentgate out. `agentgate login` avoids this by using a throwaway directory.
- **Secrets are stored in plain text** in `~/.config/agentgate/agentgate.db` (mode 0600) and copied to every paired node. Pair only machines you control. The relay only ever sees them encrypted.
- **Terms of service.** Pool only your own accounts and keep a person driving the sessions; follow the providers' applicable terms.

## Development

```sh
bun install
bun run seed-dev-store               # optional: realistic data from your install, without its logins
bun run cli -- init                  # or an empty node
bun start                            # foreground daemon, no app required
bun run dev                          # daemon plus the Tauri app with Vite hot reload (Rust + Xcode tools required)
bun test
bun run typecheck
```

Running from a git checkout keeps its state in the checkout's gitignored `.agentgate` on a port derived from the checkout path, so it never touches your installed agentgate. It also refuses to install the service or change `~/.claude`, `~/.codex` and Claude Desktop. Set `AGENTGATE_HOME` and `AGENTGATE_PORT` to choose a state folder and port yourself. Contributors and coding agents should read [AGENTS.md](AGENTS.md).

## Monorepo

| Workspace                                   | Role                                                                                               |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `apps/agentgate` (`@agentgate/daemon`)      | Bun daemon, standalone CLI, provider proxies, SQLite, sync, and MCP gateway                        |
| `apps/desktop` (`@agentgate/desktop`)       | Tauri 2 shell with React/Vite, system appearance, translucent sidebar, and remembered window state |
| `apps/site` (`@agentgate/site`)             | Static Astro landing page for Cloudflare Pages                                                     |
| `apps/relay` (`@agentgate/relay`)           | Cloudflare Worker and Durable Objects for the encrypted sync relay                                 |
| `packages/protocol` (`@agentgate/protocol`) | Shared control API types and configuration schemas                                                 |

The app uses Tauri commands to send HTTP requests from Rust. It has no browser HTTP fallback, server-rendered pages, cookies, or CORS management access. The daemon's `/api/*` management endpoints reject browser Origin/Fetch Metadata headers; remote requests require the node's admin bearer token. Status omits credentials, header values, command environments, and URL credentials/query strings. `/oauth/callback` is a small text response for MCP sign-in, including CLI sign-in. Provider and MCP traffic remains loopback-only. Backup export/restore and login-directory import require a local connection.

`bun run build` builds the four standalone CLI binaries. `bun run build:desktop` builds a macOS `.app` and `.dmg` and bundles a compiled daemon for the requested Tauri target. Use `bun run --filter @agentgate/desktop tauri build --target universal-apple-darwin` for the universal build releases ship, after `rustup target add x86_64-apple-darwin aarch64-apple-darwin`. The service executable is copied outside the app bundle before installing it or generating coding-tool settings.

## Landing page

`apps/site` is a static Astro page. It reads the latest GitHub release at build time to link the DMG, so rebuild it after a release. In Cloudflare Pages, keep the repository root as the root directory, set the build command to `bun run build:site` and the output directory to `apps/site/dist`. Set `GITHUB_TOKEN` in the build environment if the release lookup hits GitHub's rate limit. To upload from your machine instead: `bun run --filter @agentgate/site deploy`.

## Reliability

See [running agentgate](docs/operations/running.md) for backup, upgrade, and live distribution checks. Account and MCP OAuth refreshes share holder coordination and a local cross-process lease. Running MCP shims reconnect after daemon restarts and update per-session mappings; tool calls with uncertain outcomes are never automatically replayed.

Nodes use **sync protocol 5** (update every paired machine together) and the app checks **management API version 5** when connecting. Deletion history is retained so offline machines cannot resurrect old configuration.

`export --no-secrets` (or a backup with **Include credentials** off) produces an inventory: it omits logins, OAuth client secrets, and arbitrary MCP URLs, headers, commands/arguments, environment, fields, and secrets. Restored inventory transports need configuration again. Full exports contain working credentials and transport configuration.

`setup` preserves unrelated Claude/Codex settings and first-run backups. Generated shims/services include `AGENTGATE_HOME` and `AGENTGATE_PORT`; rerun setup and reinstall the service if you change either value or move the binary. An unsuccessful temporary CLI login/import keeps its folder for recovery instead of deleting the only credential copy.

The proxy bounds model request bodies to 128 MiB, waits at most 30 seconds for upstream headers, and cancels a response stream after five minutes without data. MCP tool calls allow five minutes without progress, with a 30-minute total limit. Status reports expired logins, refresh failures, sync errors, and quota headers that could not be recognized.

Network partitions can still cause separate machines to compete for a rotating upstream token. Reconnect and sync the newer credential first; if the provider revoked it, log in again. Live subscription traffic, T3 provider sessions, physical Tailscale failover, and installed service reboot/logout behavior remain release checks.

## Development checks

Use Bun 1.4.4 and the committed lockfile:

```sh
bun install --frozen-lockfile
bun fmt --no-script --check .
bun run typecheck
bun test
bun run build
bun run build:frontend
bun scripts/desktop-prepare.ts         # prepares the bundled daemon for Rust checks
bun run check:native
cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml
bun run build:desktop
bun scripts/smoke.ts dist/agentgate-darwin-arm64 # use your host target
bun scripts/codex-smoke.ts                    # optional: installed Codex CLI, fake upstream
```

Builds produce four macOS/Linux binaries and `dist/SHA256SUMS`. Releases use [release-please](https://github.com/googleapis/release-please): conventional commits on `main` (`feat:`, `fix:`) keep a release PR open with the next version and changelog, and merging it publishes the binaries to npm (`@hanskristoffer/agentpool` plus one `agentpool-<os>-<cpu>` package per binary, via `scripts/npm.ts`; npm trusted publishing is configured for each generated package) and to a GitHub release. The installer verifies the checksum from the same resolved release before replacing an installed binary. CI runs tests and compiled CLI checks on macOS and Linux, typechecking and frontend builds on Linux, and Rust checks and app packaging on macOS when a change touches the app's native side. Releases also attach a universal macOS DMG, signed with a Developer ID certificate and notarized (`.github/workflows/build-macos.yml`; run it by hand with a tag to rebuild one). It needs these repository secrets:

| Secret                               | Value                                                                                        |
| ------------------------------------ | -------------------------------------------------------------------------------------------- |
| `APPLE_CERTIFICATE`                  | base64 of the Developer ID Application `.p12`, including the G2 intermediate                 |
| `APPLE_CERTIFICATE_PASSWORD`         | its password                                                                                 |
| `APPLE_SIGNING_IDENTITY`             | `Developer ID Application: Name (TEAMID)`                                                    |
| `APPLE_TEAM_ID`                      | ten-character team id                                                                        |
| `APPLE_API_KEY`                      | App Store Connect API key id                                                                 |
| `APPLE_API_ISSUER`                   | its issuer id                                                                                |
| `APPLE_API_KEY_CONTENT`              | contents of the `.p8`                                                                        |
| `TAURI_SIGNING_PRIVATE_KEY`          | contents of the updater key from `bun run --filter @agentgate/desktop tauri signer generate` |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | its password                                                                                 |

The release also carries a signed app archive and `latest.json`. Installed apps check that on launch and every four hours and offer a restart to update; the public key in `tauri.conf.json` rejects anything not signed with the updater key. Keep that key: without it, installed copies can never update again. On launch, an updated app also replaces the daemon copy the service runs when it differs from the bundled one, then restarts the service.

The bundled daemon is signed with the app's `Entitlements.plist`. It holds only `allow-jit`: under the hardened runtime, a compiled Bun binary without it falls back to the JavaScript interpreter and runs about 50 times slower. The release job signs the standalone macOS CLI binaries with the same certificate, without the hardened runtime. macOS ties privacy grants such as access to `~/Documents` to that signature, so they survive `agentgate update`; an ad-hoc signed binary would ask again after every update.

See [release and recovery instructions](docs/operations/releasing.md).
