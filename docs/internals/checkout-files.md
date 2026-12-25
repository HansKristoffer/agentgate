# Checkout files

A repository's gitignored files (`.env.local`, `apps/expo-app/.env`) live in a per-machine **file store** that [buncargo](https://github.com/HansKristoffer/buncargo) defines and copies into every checkout, keeping local edits. Buncargo owns what happens inside a checkout. Agentgate owns moving the store between machines and carrying a checkout's local edits in a handoff ([`env_files.blood`](../../daemon/projects/env_files.blood), [`env_store.blood`](../../daemon/projects/env_store.blood), [`env_sync.blood`](../../daemon/projects/env_sync.blood)).

## The contract (owned by buncargo)

The store's layout, repository keys, lock and the `buncargo files` commands agentgate calls are buncargo's [checkout files contract](https://github.com/HansKristoffer/buncargo/blob/main/docs/internals/checkout-files.md#contract). Change both programs or neither. The fixture stores in [`daemon/projects/env_tests.blood`](../../daemon/projects/env_tests.blood) pin the parts agentgate relies on.

## Decisions

- The store travels on the `project` record (`files`), not a record kind of its own, so older nodes keep syncing ([overview](overview.md#versions-and-old-nodes)).
- Projects are GitHub `owner/repo`, so only `github.com/<owner>/<repo>` stores sync. Other hosts and `local/` stores stay on their machine.
- Agentgate never runs buncargo for store sync: it works per machine, and buncargo exists only inside a repository, at the version that repository pins. It runs buncargo only inside a checkout (`files pull`, `files status`, in [`env_checkouts.blood`](../../daemon/projects/env_checkouts.blood)).
- Each file merges on its own by `updated_at`, and a removed file stays on the record as `deleted`. A file missing from one side is unknown there, not deleted. That lets two machines save different files while apart. The record as a whole is last-writer-wins, and the losing machine merges its own files back in the next pass. Each node keeps what it last reconciled (`checkoutFiles:base:<project>`, node-local) to tell a file removed from its store from one it never had.
- One project record may take 1 MiB sealed, as every change to a file sends all of it again, so all of a repository's files together can be about 700 KiB. A larger set stays on its machine with an error, rather than blocking relay uploads.
- File contents are secrets: status shows only paths, reading or editing contents is loopback-only, and `export --no-secrets` drops them. On disk in `agentgate.db` they are plaintext, like MCP secrets.
- A checkout's dev daemon uses `.agentgate/home/.buncargo/files` and runs buncargo with that `HOME`, so it never reads or writes the real store.
