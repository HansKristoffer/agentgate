# Releasing Agentgate

Squash PRs with conventional titles. Release Please updates one release PR with the root `package.json` version, the five Blood files marked `x-release-please-version` (`daemon/setup/update.blood`, `daemon/package.blood`, `app/local.blood`, `app/package.blood`, `relay/package.blood`), and a changelog; `bun scripts/test.ts versions` fails if one drifts. Keep the `@hanskristoffer/agentpool` release identity: it is the existing npm package; the installed binary remains `agentgate`.

Merging the passing release PR tags the commit and runs `.github/workflows/release.yml`, which builds, tests, signs, notarizes and publishes all four CLI binaries, the universal macOS app, `SHA256SUMS`, `THIRD-PARTY-NOTICES.txt` and the npm packages. Select **Approve workflows to run** on the bot-created release PR, then wait for its PR checks before merging. GitHub requires this approval with the built-in repository token; manual CI dispatches do not satisfy branch protection ([Triggering a workflow](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow#triggering-a-workflow-from-a-workflow)).

Configure npm trusted publishing for `@hanskristoffer/agentpool` and all four `agentpool-{darwin,linux}-{arm64,x64}` packages: owner `HansKristoffer`, repository `agentgate`, workflow `release.yml`, no environment, publish permission. Node 24 supplies compatible npm. No npm token is needed.

If publication fails, manually run `release.yml` with the existing release tag. `scripts/pack.ts --publish` publishes platform packages before `@hanskristoffer/agentpool`, skips versions already on npm and fails on registry errors. A source fix needs a new release; npm versions are immutable.

The hosted relay is not part of a release: deploy it ([the relay](relay.md#deploying-and-self-hosting)) before releasing a daemon that uses a new relay route.

The workflows name every action by commit hash, because the release job holds the signing keys and a tag can be moved. To update one, change the hash and the version in its comment together.

See [running agentgate](running.md#distribution-checks) for the live checks CI cannot do.

## What a release builds

`scripts/build.sh` builds the static musl Linux binaries (`dist/agentgate-linux-{x64,arm64}`) on Linux and the macOS binaries (`dist/agentgate-darwin-{arm64,x64}`) on Apple silicon. Each binary carries the daemon, CLI and `agentgate mcp` in one executable, and `scripts/build.sh` runs `scripts/check.ts` on each one (static ELF check + smoke test under QEMU `qemu64` / `cortex-a53`, or Rosetta on macOS) before writing its `.checked` receipt. `scripts/pack.ts` refuses any binary whose SHA-256 does not match its `.checked` receipt.

The release workflow does this on several machines at once and hands the programs on as artifacts, so the machine that holds the signing keys compiles nothing. Artifacts named `macpart-*` hold unsigned programs with the names of the signed ones: never let `publish` download them.

On macOS, `app/package-mac.sh` builds the universal Blood desktop app (`dist/mac/Agentgate.app`, bundling the universal `agentgate` binary and `THIRD-PARTY-NOTICES.txt`), and `app/release-mac.sh` signs the standalone macOS CLI binaries, signs and notarizes the app and DMG, and signs the updater archive via `scripts/sign-update.sh` (using `@tauri-apps/cli signer sign` with the existing updater key so installed apps can update seamlessly) to produce `latest.json`. Installed apps check `latest.json` on launch and every four hours and offer a restart to update; on launch, an updated app replaces the daemon copy the service runs when it differs from the bundled one, then restarts the service.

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

The Blood daemon opens the same store and speaks the same sync, relay and handoff protocols as `0.57.2`, so machines can roll back without recreating their store:

- **Quick rollback for CLI installs:** move the latest pointers back so `install.sh`, `agentgate update` and `npm install -g @hanskristoffer/agentpool` serve `0.57.2` again:
  ```sh
  gh release edit v0.57.2 --latest
  npm dist-tag add @hanskristoffer/agentpool@0.57.2 latest
  ```
- **Mac app rollback:** the app's updater (`app/updater.blood`) only offers versions higher than the installed one, so Macs that already updated cannot downgrade through the updater. Install the `0.57.2` DMG by hand, or revert the Blood cutover on `main` and cut a higher release version.
- **Full rollback:** revert the squash commit on `main` and merge the resulting Release Please PR so every machine updates forward to the TypeScript build.

## Landing page

`apps/site` is a static Astro page. It reads the latest GitHub release at build time to link the DMG, so rebuild it after a release. In Cloudflare Pages, keep the repository root as the root directory, set the build command to `bun run build:site` and the output directory to `apps/site/dist`. Set `GITHUB_TOKEN` in the build environment if the release lookup hits GitHub's rate limit. To upload from your machine instead: `bun run --filter @agentgate/site deploy`.
