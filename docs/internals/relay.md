# Relay

The relay lets nodes sync without sharing a tailnet. Each node makes outbound HTTPS calls to a Cloudflare Worker ([`relay/group.blood`](../../relay/group.blood), compiled to WebAssembly behind [`relay/worker/shell.js`](../../relay/worker/shell.js)) that stores only ciphertext. The daemon client is in [`daemon/sync/relay/`](../../daemon/sync/relay/relay.blood) with sealing in [`seal.blood`](../../daemon/sync/relay/seal.blood). Trust model, limits, deployment and crypto test vectors are in the [operations guide](../operations/relay.md).

## A mailbox, not a sync engine

The relay keeps the latest sealed blob per `(node, key)` and hands out entries after a cursor. That is enough only because of the store properties in the [overview](overview.md#records-and-convergence): idempotent last-writer-wins merges, a new local `seq` for every merged record, and tombstones that are never purged. Do not add sync logic to the Worker.

Echo is deliberate. A node uploads records it merged from others under its own name; A → B → A stops because the echoed record is not newer. The echo is also how records from Tailscale-only peers reach the relay group. Do not remove it without tagging where records came from.

## Trust the ciphertext, not the relay

- The AAD binds `[1, groupId, generation, node, key, pusherSeq]`, so a blob cannot be moved to another slot. The relay's `seq` and its `seen` heartbeats are not authenticated; treat them as hints.
- Replay protection is a counter per group, generation, node and key. `relay_counters` holds the highest authenticated `pusherSeq`, updated in the same transaction as the merge and the cursor.
- The upload chunk (`relay_pending`, one per group) is saved before sending and resent byte for byte until acknowledged, so a crash never reuses a counter for different ciphertext.

## Resets and restores

- Cursors are `(generation, seq)`. A recreated group gets a new generation, so a reset is detected even after the new head has passed an old cursor. A stale generation returns 409 `resetRequired`, and the client resets both its upload and download checkpoints.
- Full reconciliation runs on every process start, not only when something looks wrong. A restored database also restores its own upload checkpoints, so nothing inside the database can detect the restore.

## Concurrency

- The CLI and daemon share the store, so every relay mutation is serialized in the process (`relay/turns.blood`) and under the cross-process `relay-lease` ([`calls.blood`](../../daemon/sync/relay/calls.blood)). Completion handlers re-check the current group identity before committing, because a rotation may have happened meanwhile.
- Pulling continues while uploads are blocked (quota), so newer credentials still arrive. A record over the relay's limit is left out and named in the upload error until it changes. Holding the feed at it instead stopped every later record for every relay machine, refreshed credentials included, and a connected skill repository can bring such a skill in unattended.
- The blob limit grew from 1 MiB to 5 MiB. A daemon before that rejects a whole `/changes` page holding a larger blob and would stop pulling, so the relay leaves larger entries out for a daemon that does not ask with `blobBytes`. An older relay rejects a whole push chunk holding one, so a daemon uploads them only to a relay whose `groupState` names its limit. Durable Object SQLite refuses a value much over 2 MB, so the Worker stores a larger blob in parts of one legacy blob each; an entry with parts is exactly one an older daemon cannot take.
- Rotation records the new invite before anything else, seeds the new group, then swaps the `relay:rot:*` keys into `relay:*` in one transaction. Deleting the old group is cleanup, not revocation: old members could recreate it.
- A rotation that fails before the swap is undone (its new group queued for deletion), so `rotate` and `unpair` either show the new join command or changed nothing. A rotation cut off by a crash or shutdown stays pending instead. The daemon finishes it and flags `rotatedAt` in the status until `pair --relay` shows the command, since nobody has seen it.

## Node channel

Thread handoff needs request and response between two machines, which the mailbox cannot give. Its entries persist, count against the group quota and reach every member. So a separate `RelayChannel` object per group ([`relay/node_channel.blood`](../../relay/node_channel.blood)) forwards a call over the WebSocket the target keeps open ([`daemon/sync/channel.blood`](../../daemon/sync/channel.blood)) and keeps nothing. The daemon tunnels the same `/peer/handoff/*` requests it sends over Tailscale, so handoff code does not know the transport. The channel also carries a sync poke with no content. After a push of its own writes, a daemon asks each member seen in the last five minutes to pull from the relay now. A member on an older release answers 404 and keeps pulling on its timer.

- The channel object does not know the group's token; it asks the group object once (any authenticated read) and remembers the hash in memory. A group id never changes its token: rotation makes a new group.
- The relay's call id is only for matching replies. The sealed envelope carries its own id and time, bound in the AAD `[2, req|res, groupId, from, to, id, ts]`, so the relay cannot redirect a call, swap answers or replay one; receivers keep seen ids in the store for twice the five-minute skew window, so a restart does not reopen it.
- A refused call (unreadable, stale, replayed) gets an empty answer rather than an error, so the relay learns nothing from probing. The caller then reports that the other machine refused the call.
- Every member keeps its socket, also before T3 Code is connected there, because connecting it can be done from another machine through the channel (`/peer/t3/connect`). An idle hibernated socket costs the relay nothing.

## Worker traps

- **Preserve deployed bindings and schema.** The Durable Object storage schema, class names (`RelayGroup`, `RelayAdmission`, `RemoteEndpoint`, `RelayChannel`), bindings and migrations in [`relay/wrangler.toml`](../../relay/wrangler.toml) must stay compatible with deployed storage; existing groups and endpoints depend on them.
- **No input may trap the WASM module.** Every decision lives in Blood compiled to WebAssembly (`relay/step.blood`, `relay/worker.blood`). Use fallible parsing and bounds checks on all inputs; `shell.js` discards a trapped instance and rolls back the Durable Object transaction, and [`relay/worker/shell.test.ts`](../../relay/worker/shell.test.ts) fuzzes it for 60,000 rounds.
- Durable Object input gates do not stop interleaving across `await`s such as `admission.reserve()`, so `Shell.run` serializes held turns in `relay/worker/shell.js`.
- Group creation stores the record with an alarm before reserving admission, so a crash at any point is cleaned up by the alarm.
- Unit tests in `relay/tests/` and `relay/worker/shell.test.ts` run on in-memory/SQLite fakes. Anything that depends on Durable Object transactions, alarms or WebSocket hibernation also needs `bun scripts/test.ts relay-workers`, which runs [`relay/workers/`](../../relay/workers/relay.worker.ts) on real Durable Objects in `workerd`.
