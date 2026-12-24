# Releasing Agentgate

Squash PRs with conventional titles. Release Please updates one release PR with the root, Tauri config, Cargo package and lockfile versions plus a changelog. Keep the `@hanskristoffer/agentpool` release identity: it is the existing npm package; the installed binary remains `agentgate`.

Merging the passing release PR tags the commit and runs npm/binary publication and the signed universal macOS build. Select **Approve workflows to run** on the bot-created release PR, then wait for its PR checks before merging. GitHub requires this approval with the built-in repository token; manual CI dispatches do not satisfy branch protection ([Triggering a workflow](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow#triggering-a-workflow-from-a-workflow)). `scripts/npm.ts` publishes platform packages before the main package so optional dependencies resolve. It skips existing versions and fails on registry errors.

Configure npm trusted publishing for `@hanskristoffer/agentpool` and all four `agentpool-{darwin,linux}-{arm64,x64}` packages: owner `HansKristoffer`, repository `agentgate`, workflow `release.yml`, no environment, publish permission. Node 24 supplies compatible npm. No npm token is needed.

If publication fails, manually run Release with the existing release tag. An existing version is skipped, so partially published platform sets can be completed. A source fix needs a new release; npm versions are immutable. `build-macos.yml` also accepts an existing tag for rebuilding desktop assets. Inspect both paths before announcing availability.

The hosted relay is not part of a release: deploy it ([the relay](relay.md#deploying-and-self-hosting)) before releasing a daemon that uses a new relay route.

The workflows name every action by commit hash, because the release job holds the signing keys and a tag can be moved. To update one, change the hash and the version in its comment together.

See [running agentgate](running.md#distribution-checks) for the live checks CI cannot do.

## What a release builds

Each binary carries `agentgate mcp`, which is built first ([`scripts/mcp.ts`](../../scripts/mcp.ts)): the Linux ones on a Linux runner of each kind, and the macOS ones where the binaries are compiled. No single machine builds all four, so a local `bun run build` needs the others in `dist/mcp`.

`bun run build` compiles the four standalone CLI binaries (macOS and Linux, arm64 and x64) and `dist/SHA256SUMS`; the installer verifies a binary against the checksum from the same release before replacing an installed one. `scripts/npm.ts` packs them as `@hanskristoffer/agentpool` plus one `agentpool-<os>-<cpu>` package per binary. The release job signs the macOS CLI binaries with the Developer ID certificate, without the hardened runtime. macOS ties privacy grants such as access to `~/Documents` to that signature, so they survive `agentgate update`; an ad-hoc signed binary would ask again after every update.

`build-macos.yml` builds the universal app (`bun run --filter @agentgate/desktop tauri build --target universal-apple-darwin`, after `rustup target add x86_64-apple-darwin aarch64-apple-darwin`), signs and notarizes it, and attaches the DMG, a signed app archive and `latest.json` to the release. Installed apps check `latest.json` on launch and every four hours and offer a restart to update; on launch, an updated app also replaces the daemon copy the service runs when it differs from the bundled one, then restarts the service. The service executable lives outside the app bundle, so closing or updating the app never removes the daemon.

The bundled daemon is signed with the app's `Entitlements.plist`. It holds only `allow-jit`: under the hardened runtime, a compiled Bun binary without it falls back to the JavaScript interpreter and runs about 50 times slower.

## Signing secrets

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

The public key in `tauri.conf.json` rejects any update not signed with the updater key. Keep that key: without it, or after changing it without a migration, installed copies can never update again.

## Landing page

`apps/site` is a static Astro page. It reads the latest GitHub release at build time to link the DMG, so rebuild it after a release. In Cloudflare Pages, keep the repository root as the root directory, set the build command to `bun run build:site` and the output directory to `apps/site/dist`. Set `GITHUB_TOKEN` in the build environment if the release lookup hits GitHub's rate limit. To upload from your machine instead: `bun run --filter @agentgate/site deploy`.
