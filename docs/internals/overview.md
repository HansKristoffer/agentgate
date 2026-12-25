# Architecture

Each machine runs one daemon binary (`agentgate`, written in Blood) that owns a SQLite store, the provider proxies, the MCP gateway, `agentgate mcp` and peer sync. The CLI ([`cli.blood`](../../daemon/app/cli.blood)) and the native desktop app ([`app/`](../../app/main.blood)) are clients of its control API ([`api.blood`](../../daemon/app/api.blood)). Each control operation family is one `@derive(ops.Family)` service ([`ops/derive.blood`](../../daemon/ops/derive.blood)), which generates its CLI help, JSON dispatcher and typed `Remote` client. The CLI sends operations through the running daemon so the daemon's memory and the app see changes at once; with no daemon running, store-only operations run in the CLI's own process. Operations that must be exclusive across processes take a lease (`store.acquire_lease` in [`local.blood`](../../daemon/store/local.blood)). Terms are defined in the [glossary](glossary.md).

## Change feed

The app waits on `/api/changes`, which answers when one of four topics changes: `status`, `desktop`, `threads` and `activity` ([`changes.blood`](../../daemon/store/changes.blood)). State the app shows must mark its topic changed, or the app never sees it. A record write does this through `Kind.topic` ([`store.blood`](../../daemon/store/store.blood)), node-local slots (`store.Slot<T>` in [`local.blood`](../../daemon/store/local.blood)) mark their owning topic when changed, and anything else calls `store.Watcher.changed`. When the CLI writes from its own process, the daemon learns of it via `db.Db.outside` ([`db.blood`](../../daemon/kit/db.blood), checked in `Changes.tick` every 250 ms) and bumps the written records' topics plus `status`. Node-local state the CLI writes under any other topic stays unseen until something else bumps it. Paired machines follow each other's `threads` topic over `/peer/topics` while an app waits.

## MCP gateway

The daemon does the work of every session: it holds one shared connection per upstream server ([`link/links.blood`](../../daemon/mcp/link/links.blood)), routes tool calls ([`calls.blood`](../../daemon/mcp/calls.blood)), and runs the servers a session has to itself ([`sessions.blood`](../../daemon/mcp/sessions.blood)). Each session reaches it through `agentgate mcp` ([`mcp/shim/`](../../daemon/mcp/shim/session.blood)), built into the same `agentgate` executable.

- Shared upstream connections keep their tool list, listed once when they connect and dropped when the server sends `notifications/tools/list_changed`, reconnects or its configuration or sign-in changes. A client can call a tool before a change notification arrives, so each call is checked against the current mapping and allowlist. Asking every upstream on each `tools/list` cost a session 650–800 ms, bound by the slowest server. Per-session servers and the built-in tools are asked every time: their lists can change without a notice.
- One listing runs at a time per session, so parallel first calls share it. A call for a tool the kept lists don't have asks once more before answering that the tool is unavailable.
- Each forwarded `tools/call` names the client that made it, from the session's `initialize`, under `_meta` `dev.agentgate/client` (`{ name, title, version }`), so a server behind agentgate can tell Claude Code from Codex.
- To give a repo's sessions fewer tools, map that project to only the servers it needs (project mappings in [`mapping.blood`](../../daemon/mcp/mapping.blood)); its sessions then list and load only those.

### agentgate mcp

Every session of every coding tool keeps an `agentgate mcp` process running, so it handles only framing and reconnects while keeping memory under 1 MB. It holds no other logic so that nothing exists in two places: put changes to what sessions receive in the daemon.

- A session starts with `POST /api/session`: the tool's `initialize`, the folder and the environment. Per-session servers run with those, not the daemon's. A daemon that restarted starts them again, so they lose what they held in memory.
- A call is sent once. Only a 404 for a session the daemon no longer knows, which it answers before running anything, lets it be sent once more.
- An open notification stream is how the daemon knows that the tool is still there. A session without one loses its own servers after 30 s.

## Runtime and crypto tradeoffs

The entire program ships on Blood's standard library, `bsqlite`, `http` and `http.tls`, pinned by hash in [`scripts/env.sh`](../../scripts/env.sh). Linux releases link against musl so binaries run on older distributions and keep memory low. This is a deliberate tradeoff:

- Blood's TLS 1.3 and cryptographic primitives are pre-alpha and unaudited; all outbound HTTPS and relay encryption run on them.
- Outbound connections are IPv4-only and TLS 1.3-only, rely on the system's CA certificates, and ignore `HTTPS_PROXY` and `NODE_EXTRA_CA_CERTS`.
- The daemon keeps its own socket HTTP server ([`server.blood`](../../daemon/kit/server.blood)) because Blood's stock `http` server caps request headers around 32 headers / 8 KiB, which coding tools exceed. On machines with up to 16 CPUs (`carrier_limit = 254`), long-lived model and tool requests are capped at 84 concurrent requests (`carrier_limit / 3`) so worker threads cannot be exhausted.

## Records and convergence

Everything a user configures is a record in `records`, typed by [`protocol/records.blood`](../../daemon/protocol/records.blood) and validated by [`protocol/check.blood`](../../daemon/protocol/check.blood). There is no leader and no consensus: every node accepts writes and records converge by last-writer-wins ([`merge.blood`](../../daemon/store/merge.blood)).

- `Version` compares `rev` first, then `updated_at`, then node name. The replica with more edits beats a later single edit, so do not "fix" it to compare time first.
- Merging is idempotent. Receiving a record twice or out of order is harmless, which is what lets both Tailscale sync and the relay stay simple.
- Every local write or merge gets a new local `seq`. A node's change feed therefore also carries what it learned from others, and peers pull everything after their cursor.
- Deletions are tombstones and are never purged. An offline node can return after any amount of time without resurrecting deleted configuration.
- Revision checks (`store.check_revision`) protect concurrent edits on one node. They do not serialize changes across disconnected replicas; the merge decides those.

## Replicated and node-local state

Records sync, including secrets, to every paired node. The `local` table and the `peers`, `proxy_*`, `handoffs` and `relay_*` tables never sync and are not in backups. Keep a value local when it describes this machine or this daemon's runtime: the node name, admin token, peer tokens, registered checkouts, Claude Desktop logins, cooldowns, session affinity, Codex continuation owners, model snapshots and telemetry. Account policies and quota observations are replicated, and so are token totals: each node publishes its own as `tokens` records, one per day, and folds its days older than 90 into one record per month ([`token_history.blood`](../../daemon/llm/token_history.blood)).

## Versions and old nodes

Nodes upgrade independently, so a new field or kind must not break a node on the previous version.

**0.58.0 is the oldest version this one works with**, whether paired machine, managed daemon, app, CLI, `agentgate mcp` process or relay. Code for older ones goes. Upgrading has no such floor: any older store, file or setting on this machine still opens and is brought up to date, so the code that reads or repairs those stays.

- An unknown record kind fails decoding, and a Tailscale pull parses a whole page before it commits its cursor. One such record stalls sync on old nodes. Prefer new fields on an existing kind.
- A known kind whose data a node refuses, such as a skill over its older size limit, is skipped and not read again until it changes. Loosening a limit therefore keeps such a record from old nodes.
- Old nodes drop fields they do not know when they edit a record, and when they merge one, so they also pass the stripped copy on to other nodes. If losing a field matters, gate the feature: each daemon writes `protocol: store.NODE_PROTOCOL` into its own `node` record ([`store.blood`](../../daemon/store/store.blood)), and the feature refuses to enable until every node has it ([`antigravity.blood`](../../daemon/logins/tools/antigravity.blood) is the example: it holds the field back). Once every supported node has a protocol, its gate goes, unless what an older node stripped would stay stripped after it updates.
- `SYNC_PROTOCOL` ([`peers.blood`](../../daemon/sync/peers.blood)) rejects incompatible Tailscale peers, `API_VERSION` ([`ids.blood`](../../daemon/protocol/ids.blood)) incompatible app and daemon pairs, and `PROTOCOL` ([`relay/calls.blood`](../../daemon/sync/relay/calls.blood)) incompatible relay payloads. The sync version also travels inside the encrypted relay payload, so older nodes skip newer entries instead of stripping their fields.
- A change to the record payload format must clear the `relay:pushed` and `relay:rot:pushed` keys and `relay_pending` when the store opens, so each node republishes its relay copy.

## Credential refresh

Some providers rotate refresh tokens, so two nodes refreshing the same credential log each other out. Each credential has a holder node that refreshes it (`may_refresh` in [`credentials.blood`](../../daemon/llm/credentials.blood)), 30 minutes before it expires or in the last quarter of a shorter-lived token's life. Other nodes ask through a synced refresh request, and take over only when the holder has been unseen for more than two minutes and the token is close to expiry, and only after syncing for two minutes themselves: a laptop waking briefly from sleep (macOS dark wakes), or one whose relay pulls are failing, otherwise sees the holder as long gone and refreshes with a token the holder already rotated, which gets the login revoked everywhere. A pull counts as syncing only once it reaches the last page. A newer token could still be waiting on the next page. The holder itself pulls before refreshing when it has not been syncing (back from sleep, it may have been taken over and its refresh token rotated), and waits while nobody answers during its first two minutes awake (`sync.awake_for`). A login for a server on a loopback address stays with the machine it was made on, since the address is another server elsewhere. A refused refresh token is never sent again, and marks the login as needing a sign-in only once every machine answered or this one has been awake two minutes, since another may hold the newer copy. A local lease stops the CLI and daemon on one machine from refreshing at once. During a network partition two nodes can still race; that is accepted, not solved.

The same holds for a shared login whose refresh token rotates (`protocol.LoginId` held logins in [`protocol/logins.blood`](../../daemon/protocol/logins.blood), so far Vercel's): the login record carries the holder and the refresh token, and every machine's own tool gets the access token alone, since a tool that refreshed by itself would revoke the holder's token. A login whose token does not rotate (gcloud's application-default credentials, agy's Google login) is plainly copied, and each machine refreshes its own access token.

## Proxy

The proxy picks an account by quota, policy and pin ([`routing.blood`](../../daemon/llm/routing.blood), [`pool.blood`](../../daemon/llm/pool.blood)) and moves on when one is exhausted. A failure before response headers is treated as an uncertain outcome and is never replayed on another account, and neither is an interrupted stream. Codex continuations must reach the account that served the original response; the owner is recorded on the serving node only, and an unknown owner returns 409 so the client starts over. User-facing controls are in the [proxy guide](../user/proxy.md).

## Loopback trust

Provider and MCP traffic, and the control API without a token, are served on loopback only ([`daemon.blood`](../../daemon/app/daemon.blood)). The daemon rejects foreign `Host` headers (DNS rebinding), and the control API and `/mcp` refuse any request with `Origin` or Fetch Metadata headers, so a web page cannot use them. The provider proxies refuse web pages too, preflights included: a provider's own CORS answer would otherwise let any site use the accounts. They let through what an app built on Chromium can send and a page cannot: `Sec-Fetch-Site: none`, or an origin with the app's own scheme. On the tailnet listener the control API requires the admin bearer token and peer sync (`/peer`) its peer tokens; the proxy and MCP endpoints are never served there. Code that is reachable from the relay, such as remote MCP endpoints, must be called directly and never through a loopback listener, so it cannot borrow loopback trust.
