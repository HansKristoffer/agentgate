# Releasing Agentgate

Squash PRs with conventional titles. Release Please updates one release PR with the root `package.json` version, the five Blood files marked `x-release-please-version` (`daemon/setup/update.blood`, `daemon/package.blood`, `app/local.blood`, `app/package.blood`, `relay/package.blood`), and a changelog; `bun scripts/test.ts versions` fails if one drifts. Keep the `@hanskristoffer/agentpool` release identity: it is the existing npm package; the installed binary remains `agentgate`.

Merging the passing release PR tags the commit and runs `.github/workflows/release.yml`, which builds, tests, signs, notarizes and publishes all four CLI binaries, the universal macOS app, `SHA256SUMS`, `THIRD-PARTY-NOTICES.txt` and the npm packages. Select **Approve workflows to run** on the bot-created release PR, then wait for its PR checks before merging. GitHub requires this approval with the built-in repository token; manual CI dispatches do not satisfy branch protection ([Triggering a workflow](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow#triggering-a-workflow-from-a-workflow)).

Configure npm trusted publishing for `@hanskristoffer/agentpool` and all four `agentpool-{darwin,linux}-{arm64,x64}` packages: owner `HansKristoffer`, repository `agentgate`, workflow `release.yml`, no environment, publish permission. Node 24 supplies compatible npm. No npm token is needed.

If publication fails, manually run `release.yml` with the existing release tag. `scripts/pack.ts --publish` publishes platform packages before `@hanskristoffer/agentpool`, skips versions already on npm and fails on registry errors. A source fix needs a new release; npm versions are immutable.

The hosted relay is not part of a release: deploy it ([the relay](relay.md#deploying-and-self-hosting)) before releasing a daemon that uses a new relay route.

The workflows name every action by commit hash, because the release job holds the signing keys and a tag can be moved. To update one, change the hash and the version in its comment together.

See [running agentgate](running.md#distribution-checks) for the live checks CI cannot do.

Installed apps check `latest.json` on launch and every four hours and offer a restart to update; on launch, an updated app replaces the daemon copy the service runs when it differs from the bundled one, and restarts a running daemon that is on another version. A stopped service stays stopped, and runs the new copy when it starts.

To bump the Blood toolchain, Clang, musl or QEMU versions, update the pinned versions and SHA-256 hashes at the top of `scripts/env.sh` (and `toolchain` in `workspace.blood` / `package.lock` via `blood pkg update`).

## Signing secrets

| Secret                               | Value                                                              |
| ------------------------------------ | ------------------------------------------------------------------ |
| `APPLE_CERTIFICATE`                  | base64 of the Developer ID Application `.p12`, including G2 chain  |
| `APPLE_CERTIFICATE_PASSWORD`         | its password                                                       |
| `APPLE_SIGNING_IDENTITY`             | `Developer ID Application: Name (TEAMID)`                          |
| `APPLE_API_KEY`                      | App Store Connect API key id                                       |
| `APPLE_API_ISSUER`                   | its issuer id                                                      |
| `APPLE_API_KEY_CONTENT`              | contents of the `.p8`                                              |
| `TAURI_SIGNING_PRIVATE_KEY`          | contents of the updater private key (`bunx tauri signer generate`) |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | its password                                                       |

The public key in `app/updater.blood` (matching earlier Tauri releases) rejects any update not signed with the updater key. Keep that key: without it, or after changing it without a migration, installed copies can never update again.

## Going back

Machines can go back to `0.58.x` with the store they have: it opens the same one and speaks the same sync, relay and handoff protocols. Do not go back further. [0.58.0 is the oldest version](../internals/overview.md#versions-and-old-nodes) that still works with machines on this one.

- **CLI installs:** move the latest pointers back so `install.sh`, `agentgate update` and `npm install -g @hanskristoffer/agentpool` serve `0.58.1` again:
  ```sh
  gh release edit v0.58.1 --latest
  npm dist-tag add @hanskristoffer/agentpool@0.58.1 latest
  ```
- **Mac app:** its updater (`app/updater.blood`) only offers versions higher than the installed one. Install the `0.58.1` DMG by hand, or release forward.
- **Release forward:** revert the change on `main` and merge the resulting Release Please PR, so every machine updates to a higher version.

## Landing page

`apps/site` is a static Astro page. It reads the latest GitHub release at build time to link the DMG, so rebuild it after a release. In Cloudflare Pages, keep the repository root as the root directory, set the build command to `bun run build:site` and the output directory to `apps/site/dist`. Set `GITHUB_TOKEN` in the build environment if the release lookup hits GitHub's rate limit. To upload from your machine instead: `bun run --filter @agentgate/site deploy`.
