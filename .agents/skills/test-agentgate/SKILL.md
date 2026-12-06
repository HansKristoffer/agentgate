---
name: test-agentgate
description: Run and exercise agentgate's daemon, CLI and desktop app from this checkout against isolated dev state, with realistic data. Use to confirm a change works in the running daemon rather than only in unit tests, or when asked to run, start or try agentgate.
---

# Test agentgate

Everything here runs from the checkout against its own gitignored `.agentgate` state. AGENTS.md's
"ways to hurt yourself" apply throughout: leave `AGENTGATE_HOME` and `AGENTGATE_PORT` unset, and never
run the installed `agentgate` binary.

## Get realistic data

With no dev daemon running, run `bun run seed-dev-store` (AGENTS.md "Test data"). If a flow needs a
working login, ask the developer before signing in with `bun run cli -- login claude --label dev-test`;
never import a login from `~/.claude` or `~/.codex`.

Without seeding, run `bun run cli -- init --name dev` for an empty node.

## Start the daemon

Start it in the background and keep its PID or terminal session:

```sh
bun start
```

The first log line prints the address (`http://127.0.0.1:<port>`). Read the port from it; do not assume
7878, which belongs to the developer's live daemon.

## Exercise the change

- **CLI:** `bun run cli -- <command>` talks to the dev daemon, for example `status`, `accounts`,
  `mcp ls`, `project ls`, `skills ls`. `accounts exhaust <id> [min]` fakes a limit for pool tests.
- **Control API:** `curl -s http://127.0.0.1:<port>/api/status`. Loopback needs no token. Do not send an
  `Origin` header; the API rejects browser requests.
- **Proxy:** point a client at `http://127.0.0.1:<port>/anthropic` or `/codex/...` only with a working
  test login, and only when the developer agreed to spend real quota.
- **Desktop app:** only when the developer asks. Stop your daemon first, then run `bun run dev`, which
  starts the daemon and the Tauri app together against the same dev state. It needs Rust and Xcode tools.

Capture the output that proves the behavior, then report it with the commands you ran.

## Stop

Stop only what you started, by the PID or session you kept. Leave `.agentgate` in place unless the
developer asks you to reset it.
