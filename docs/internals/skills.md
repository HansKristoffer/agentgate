# Skills

Skill bundles are records like everything else. SQLite holds the whole bundle, and each daemon writes its own copy to disk and links it where it is assigned ([`skills.blood`](../../daemon/skills/skills.blood), [`links.blood`](../../daemon/skills/links.blood), [`folders.blood`](../../daemon/skills/folders.blood)).

## Decisions

- One validator ([`protocol/check.blood`](../../daemon/protocol/check.blood)) guards every way in: local writes, previews, peer merges and backup imports. Merges and imports bypass `records.blood`, so checks in individual helpers are not enough.
- Sync pages are bounded by bytes, and the cursor acknowledges only records actually included in the page (`store.change_page` in [`store.blood`](../../daemon/store/store.blood)). Skill records easily exceed the 16 MiB peer read limit.
- Installs use the exact files from an immutable preview token, never a fresh fetch, and the `skills` CLI is pinned (`SKILLS_CLI_VERSION` in [`sources.blood`](../../daemon/skills/sources.blood)).
- Project ids are canonicalized (`store.canonical_project` in [`store/projects.blood`](../../daemon/store/projects.blood)); otherwise case variants create duplicate projects.
- Links and managed copies agentgate creates are kept out of Git through `.git/info/exclude` and a folder-local `.gitignore`. Mirroring a repository's own skills for the other agent is an explicit opt-in per checkout. Agentgate never replaces an entry it did not create; a clash is reported instead.
- Antigravity's `read_file` resolves symlinks and rejects paths under `~/.config` (and its sandbox hides paths outside the workspace), while `factory` and existing scripts expect the canonical skill store under `~/.config/agentgate/skills`. Antigravity's global `config/skills` folders and repo `.agents/skills` folders therefore receive ownership-marked regular copies (`copy_owner` in [`folders.blood`](../../daemon/skills/folders.blood)) rather than symlinks into `~/.config/agentgate/skills`, and existing symlinks there migrate in place.
- A connected GitHub repository is a `skill_repos` entry on each project it feeds, not a record kind of its own, so older peers keep syncing (they drop the field) without a `SYNC_PROTOCOL` bump. Every node syncs connected repositories itself ([`repos.blood`](../../daemon/skills/repos.blood)); identical content writes nothing, so nodes converge without a leader. Skills are deleted only when a fresh fetch no longer has them, or on disconnect, never because a node has not yet seen the project change; otherwise a lagging node could tombstone a live repository's skills.
- Checkout registration (`/api/checkout`) is loopback-only and sits behind the `/api/*` guard.
- The global AGENTS.md is `agents_md` on the `*` project, and each node mirrors it to one file the user edits ([`agents_md.blood`](../../daemon/skills/agents_md.blood)). A file that differs from the digest the file and store last agreed on was edited here and goes to the store; anything else is overwritten from the store. Comparing the file with the store alone could not tell a local edit from a newer remote one.

## Traps

- Publishing a new disk copy is a two-rename swap (`dir → .old`, `.tmp → dir`) with rollback. A copy an interrupted swap leaves behind is deleted, and the store rebuilds the folder. There is a brief gap during the swap; avoiding it would need versioned directories behind a symlink.
- Claude Code and Codex read skills before a session's MCP servers start, so links must exist before a session launches. Watching worktrees ([`watching.blood`](../../daemon/skills/watching.blood)) cannot guarantee that for the first session; `skills prepare` exists for that.
