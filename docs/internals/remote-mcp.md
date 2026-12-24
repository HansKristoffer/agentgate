# Remote MCP endpoints

A virtual project can be served at a public relay URL for assistants that only accept a server URL and an `Authorization` header. The relay's endpoint Durable Object ([`relay/endpoint.blood`](../../relay/endpoint.blood)) forwards each request over a WebSocket held by the serving node ([`daemon/sync/endpoints.blood`](../../daemon/sync/endpoints.blood), [`daemon/sync/remote.blood`](../../daemon/sync/remote.blood), dispatching directly into [`daemon/mcp/calls.blood`](../../daemon/mcp/calls.blood)). User-facing trust and limits are in the [operations guide](../operations/relay.md#remote-mcp-endpoints).

## Decisions

- Virtual projects reuse the `project` kind with an `@slug` id instead of a new kind, because old nodes stall on unknown kinds.
- One explicitly chosen node serves each endpoint (`remote.served_by`, always-on nodes by default), not automatic routing: shared stdio servers depend on that machine's PATH and environment, and an HTTP server may point at `localhost`. Only `shared` instances can be served; a `perSession` instance needs a worktree that a remote client does not have.
- Project saves ([`daemon/projects/projects.blood`](../../daemon/projects/projects.blood)) — not just the UI — force `inherit_defaults: false` and reserve the `skills` alias for virtual projects, so `*` defaults never leak into a public endpoint.
- The relay holds the authoritative hashes of the secret and token, set by the serving node with `PUT /e/:key`, so a stale node cannot keep an old secret alive.
- Unpairing a node gives every endpoint a new key, URL and Durable Object instead of rotating the secret: the removed node knows every synced credential and could race a rotation. `relay rotate` does not touch endpoints.
- The public `/mcp/:key` route does not require `RELAY_KEY`, because clients like Grok only send a bearer token. Creating, connecting and deleting endpoints do.
- `export --no-secrets` drops the whole `remote` field.

## Traps

- Remote requests enter [`daemon/sync/remote.blood`](../../daemon/sync/remote.blood) directly from the WebSocket handler and never through a loopback HTTP listener, so they cannot borrow loopback trust.
- The relay never replays a request after a timeout or a dropped socket, because the tool call may already have run. A new connection closes older sockets, and responses are matched to the socket that carried the request, so a late close or reply from an old socket cannot affect the current one.
- Request cancellation and deadlines propagate through Blood's structured task scope (`race` / `scope_cancelled()`), so a closed remote request aborts the forwarded upstream tool call rather than leaving it running.
