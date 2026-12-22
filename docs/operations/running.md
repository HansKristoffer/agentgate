# Running agentgate

The daemon owns the local SQLite store, subscription pool, MCP gateway and peer sync. Tauri is an optional client of the JSON control API. Every paired machine can continue independently; Tailscale or the encrypted relay carries peer traffic.

## Backups and upgrades

Back up before upgrading, and upgrade paired nodes together: a daemon refuses a peer or app on an incompatible version. Relay records use a versioned encrypted payload; upgrade every node, then run `agentgate relay reconcile` if incompatible entries were skipped. Re-run `agentgate setup --primary` (and `agentgate setup`, if T3 Code uses its folders) and reinstall the user service after changing `AGENTGATE_HOME`, `AGENTGATE_PORT` or the binary's location; the generated settings and service carry all three. Agentgate restores backups from every earlier release.

A full backup contains working credentials and transport configuration; keep it private. `export --no-secrets` (or a backup with **Include credentials** off) is a configuration inventory: it omits logins, OAuth client secrets, env files, shell variables, and MCP URLs, headers, commands, arguments, environment and fields. On a new machine, the servers and logins an inventory restores need configuring again; one that is already set up keeps its own. Skill sources and script contents are part of either backup.

A restore replaces configuration with the backup's: accounts' settings, projects, skills, servers, shell variables. What a running setup keeps current stays as it is: a login that works, usage and token history, machines, remote endpoints and env files. The backup fills those in only where they are missing, or where the login here has ended.

The app/API restore limit is 16 MiB of serialized JSON, and exported backups can exceed it. For larger inventories, restore on the daemon's machine with `agentgate import-backup /absolute/path/backup.json`; the CLI validates the full backup before committing it.

During a network partition, separate machines can still compete for a rotating provider token. Reconnect peers so the newer credential syncs first; sign in again if the provider invalidated it.

## Thread handoff

Each daemon talks only to the T3 Code server on its own machine, over loopback, and daemons move threads between each other over Tailscale, or through the relay's node channel when they share only a relay group (see [the relay](relay.md#node-channel)). agentgate pins T3's orchestration protocol (`T3_PROTOCOL` in `apps/agentgate/src/handoff/t3.ts`); a T3 Code release that changes it makes handoffs fail with "uses a newer protocol; update agentgate" until agentgate is updated. The T3 bearer token lives 30 days with no refresh token and sits in the node-local `local` table (never synced or exported); re-pair with `agentgate t3 connect` when `agentgate t3` says so. Jobs live in the node-local `handoffs` table and resume after a restart. Their files sit in `~/.config/agentgate/handoffs/<id>` and are deleted when the job ends; an abandoned prepare is cleaned up after 10 minutes, and a worktree it created is kept for reuse. A real check needs two machines with T3 Code: hand a thread over, ask it for something said before, and hand it back.

## Distribution checks

CI exercises fake upstreams, not provider acceptance. Before relying on a new provider, proxy or service-install change, also check by hand:

- real provider logins and traffic with current Claude Code and Codex clients: quota failover, long streams, cancellation and concurrent sessions (`bun scripts/codex-smoke.ts` runs the installed `codex` against a fake upstream);
- T3 Code sessions and the native app, including remote management;
- two physical machines over Tailscale;
- the installed launchd and systemd services after logout and reboot.
