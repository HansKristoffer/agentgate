# Changelog

## [0.63.1](https://github.com/HansKristoffer/agentgate/compare/v0.63.0...v0.63.1) (2026-12-31)


### Bug Fixes

* **app:** the quota chart shows its full history and forecast ([#294](https://github.com/HansKristoffer/agentgate/issues/294)) ([d8e325f](https://github.com/HansKristoffer/agentgate/commit/d8e325f3fb2f634893b91f34b4b38e2ac70f4915))
* **simlock:** fix Copy token op field, macOS service.json CLI discovery, and Android doctor filter ([#292](https://github.com/HansKristoffer/agentgate/issues/292)) ([a43d0f1](https://github.com/HansKristoffer/agentgate/commit/a43d0f19b3846b57d96b2e2c07e0b1805a1b5c66))

## [0.63.0](https://github.com/HansKristoffer/agentgate/compare/v0.62.3...v0.63.0) (2026-12-29)


### Features

* **simlock:** show fleet status, alerts, and remote worker join ([#291](https://github.com/HansKristoffer/agentgate/issues/291)) ([17582c9](https://github.com/HansKristoffer/agentgate/commit/17582c960cbe11de61c541d3a1997025084826fb))


### Bug Fixes

* **logins:** the fullest of several Antigravity limits for the same models and period counts ([#289](https://github.com/HansKristoffer/agentgate/issues/289)) ([50015a5](https://github.com/HansKristoffer/agentgate/commit/50015a50d866d8dcf3f8a59e4a9c4d1362718766))

## [0.62.3](https://github.com/HansKristoffer/agentgate/compare/v0.62.2...v0.62.3) (2026-12-28)


### Bug Fixes

* **logins:** Gemini Enterprise Antigravity accounts show their usage ([#287](https://github.com/HansKristoffer/agentgate/issues/287)) ([1c060bf](https://github.com/HansKristoffer/agentgate/commit/1c060bfa9c3979dd1f42d73c778a8d5062538cb6))

## [0.62.2](https://github.com/HansKristoffer/agentgate/compare/v0.62.1...v0.62.2) (2026-12-28)


### Bug Fixes

* **logins:** offline machines on old versions no longer block adding Antigravity accounts ([#284](https://github.com/HansKristoffer/agentgate/issues/284)) ([ff3cb14](https://github.com/HansKristoffer/agentgate/commit/ff3cb14eaffef623c7b2be99a2c825a84ccb732c))

## [0.62.1](https://github.com/HansKristoffer/agentgate/compare/v0.62.0...v0.62.1) (2026-12-28)


### Bug Fixes

* **logins:** Antigravity sharing finds agy 1.6's unified login ([#282](https://github.com/HansKristoffer/agentgate/issues/282)) ([326345d](https://github.com/HansKristoffer/agentgate/commit/326345dc1a50f56f51020091fb3d268a90f9659c))

## [0.62.0](https://github.com/HansKristoffer/agentgate/compare/v0.61.0...v0.62.0) (2026-12-28)


### ⚠ BREAKING CHANGES

* thread handoff is removed, and T3 Code moves to Machines ([#280](https://github.com/HansKristoffer/agentgate/issues/280))

### Features

* thread handoff is removed, and T3 Code moves to Machines ([#280](https://github.com/HansKristoffer/agentgate/issues/280)) ([dda8044](https://github.com/HansKristoffer/agentgate/commit/dda8044249c35e80e8d608beae14e3eec1de1918))

## [0.61.0](https://github.com/HansKristoffer/agentgate/compare/v0.60.0...v0.61.0) (2026-12-28)


### Features

* **accounts:** switch Antigravity accounts and forecast quota usage ([#278](https://github.com/HansKristoffer/agentgate/issues/278)) ([2e32376](https://github.com/HansKristoffer/agentgate/commit/2e32376213f06fe2eef3fdb6b0dc5417ba15f4a8))

## [0.60.0](https://github.com/HansKristoffer/agentgate/compare/v0.59.0...v0.60.0) (2026-12-27)


### Features

* **accounts:** show Antigravity usage and sharing controls on Accounts ([#276](https://github.com/HansKristoffer/agentgate/issues/276)) ([512a1ca](https://github.com/HansKristoffer/agentgate/commit/512a1ca35dc17789339dae0bd99c0feae54c2816))

## [0.59.0](https://github.com/HansKristoffer/agentgate/compare/v0.58.1...v0.59.0) (2026-12-25)


### ⚠ BREAKING CHANGES

* less code, about 35 bugs fixed, and 0.58.0 is the oldest supported version ([#274](https://github.com/HansKristoffer/agentgate/issues/274))

### Bug Fixes

* less code, about 35 bugs fixed, and 0.58.0 is the oldest supported version ([#274](https://github.com/HansKristoffer/agentgate/issues/274)) ([4f7b1b8](https://github.com/HansKristoffer/agentgate/commit/4f7b1b855cc38ee5acda4564831868c22b6c3599))

## [0.58.1](https://github.com/HansKristoffer/agentgate/compare/v0.58.0...v0.58.1) (2026-12-24)


### Bug Fixes

* **app:** the blurred desktop shows around the content card again ([#267](https://github.com/HansKristoffer/agentgate/issues/267)) ([6082a72](https://github.com/HansKristoffer/agentgate/commit/6082a7253bb1a28174838dbed414929ab734ce00))

## [0.58.0](https://github.com/HansKristoffer/agentgate/compare/v0.57.2...v0.58.0) (2026-12-24)


### ⚠ BREAKING CHANGES

* Outbound connections now use direct IPv4 and TLS 1.3 with system CA certificates only (`HTTPS_PROXY`, `NODE_EXTRA_CA_CERTS`, IPv6-only hosts, and TLS 1.2 servers are no longer supported), machines with up to 16 CPUs cap at 84 concurrent long-lived requests, and CLIs from `0.57` or earlier must update to talk to the new daemon.

### Features

* rewrite daemon, CLI, relay, and desktop app in Blood ([#265](https://github.com/HansKristoffer/agentgate/issues/265)) ([07f450e](https://github.com/HansKristoffer/agentgate/commit/07f450ed649f21b7a6ce15b430291f047a17d254))

## [0.57.2](https://github.com/HansKristoffer/agentgate/compare/v0.57.1...v0.57.2) (2026-12-24)


### Performance Improvements

* **mcp:** each session's agentgate mcp takes under 1 MB instead of about 30 ([#263](https://github.com/HansKristoffer/agentgate/issues/263)) ([e8ebf36](https://github.com/HansKristoffer/agentgate/commit/e8ebf36f7190fb3611da5d4cd997e337f13ec9a7))

## [0.57.1](https://github.com/HansKristoffer/agentgate/compare/v0.57.0...v0.57.1) (2026-12-22)


### Bug Fixes

* slow replies no longer block every session, and 21 more fixes from a full audit ([#261](https://github.com/HansKristoffer/agentgate/issues/261)) ([1451947](https://github.com/HansKristoffer/agentgate/commit/14519476b8cce7f322f7a16e5023773e5b63bab1))

## [0.57.0](https://github.com/HansKristoffer/agentgate/compare/v0.56.4...v0.57.0) (2026-12-20)


### Features

* **projects:** choose groups when connecting MCP servers and adding skills ([#259](https://github.com/HansKristoffer/agentgate/issues/259)) ([6dbb60a](https://github.com/HansKristoffer/agentgate/commit/6dbb60a9ec75e924f1b1329f5d987c560da42170))

## [0.56.4](https://github.com/HansKristoffer/agentgate/compare/v0.56.3...v0.56.4) (2026-12-18)


### Bug Fixes

* **projects:** older paired machines no longer block project groups ([#257](https://github.com/HansKristoffer/agentgate/issues/257)) ([9bf397b](https://github.com/HansKristoffer/agentgate/commit/9bf397b44725743cf88725847cdeb07d0689c1fb))

## [0.56.3](https://github.com/HansKristoffer/agentgate/compare/v0.56.2...v0.56.3) (2026-12-18)


### Bug Fixes

* **skills:** synced repos now include the top-level skills folder ([#255](https://github.com/HansKristoffer/agentgate/issues/255)) ([5a4040b](https://github.com/HansKristoffer/agentgate/commit/5a4040b9e885221a6b90c940c87749005417f967))

## [0.56.2](https://github.com/HansKristoffer/agentgate/compare/v0.56.1...v0.56.2) (2026-12-15)


### Bug Fixes

* **antigravity:** repo .agents/skills stay readable without resolving under ~/.config ([#253](https://github.com/HansKristoffer/agentgate/issues/253)) ([ae7065b](https://github.com/HansKristoffer/agentgate/commit/ae7065b4098672b06126853ea4eff8f802c16b31))

## [0.56.1](https://github.com/HansKristoffer/agentgate/compare/v0.56.0...v0.56.1) (2026-12-15)


### Bug Fixes

* **antigravity:** T3 Code threads can read global skills and use long MCP tool names ([#251](https://github.com/HansKristoffer/agentgate/issues/251)) ([09b195c](https://github.com/HansKristoffer/agentgate/commit/09b195ccda353fdcbf54febfc1747bb81443e26d))

## [0.56.0](https://github.com/HansKristoffer/agentgate/compare/v0.55.10...v0.56.0) (2026-12-14)


### Features

* **projects:** share skills and MCP servers across project groups ([#249](https://github.com/HansKristoffer/agentgate/issues/249)) ([b0b9a66](https://github.com/HansKristoffer/agentgate/commit/b0b9a6643af61e84b55f3e10eded5580aca7fad7))

## [0.55.10](https://github.com/HansKristoffer/agentgate/compare/v0.55.9...v0.55.10) (2026-12-14)


### Bug Fixes

* **accounts:** a usage refresh whose token is refused refreshes the login and retries ([#247](https://github.com/HansKristoffer/agentgate/issues/247)) ([af7fff3](https://github.com/HansKristoffer/agentgate/commit/af7fff386567431105861c6543dc7c78a257559e))

## [0.55.9](https://github.com/HansKristoffer/agentgate/compare/v0.55.8...v0.55.9) (2026-12-14)


### Bug Fixes

* **accounts:** Codex quota stays recognized, and failed usage refreshes say why ([#245](https://github.com/HansKristoffer/agentgate/issues/245)) ([36bcd7f](https://github.com/HansKristoffer/agentgate/commit/36bcd7f71c3e382740dd7351eecc2832614471c5))

## [0.55.8](https://github.com/HansKristoffer/agentgate/compare/v0.55.7...v0.55.8) (2026-12-14)


### Bug Fixes

* **proxy:** Codex quota stays known after model list calls ([#243](https://github.com/HansKristoffer/agentgate/issues/243)) ([721bfc4](https://github.com/HansKristoffer/agentgate/commit/721bfc44d082c48f574f7dca8428a5fbe30ceb3c))

## [0.55.7](https://github.com/HansKristoffer/agentgate/compare/v0.55.6...v0.55.7) (2026-12-14)


### Bug Fixes

* **accounts:** a Claude organization login no longer replaces the individual account with the same email ([#241](https://github.com/HansKristoffer/agentgate/issues/241)) ([e082edb](https://github.com/HansKristoffer/agentgate/commit/e082edb51f43b750c3e4b4aeb35465cd2228b910))

## [0.55.6](https://github.com/HansKristoffer/agentgate/compare/v0.55.5...v0.55.6) (2026-12-12)


### Bug Fixes

* **sync:** keep accounts, shared logins, MCP tools and skills current across machines ([#239](https://github.com/HansKristoffer/agentgate/issues/239)) ([e54bfe9](https://github.com/HansKristoffer/agentgate/commit/e54bfe9a7eb48235feccfd39c1cf6d814da94352))

## [0.55.5](https://github.com/HansKristoffer/agentgate/compare/v0.55.4...v0.55.5) (2026-12-11)


### Bug Fixes

* **logins:** T3 Code's own copy of the agy login gets the shared login on Linux ([#237](https://github.com/HansKristoffer/agentgate/issues/237)) ([cc29f7a](https://github.com/HansKristoffer/agentgate/commit/cc29f7a521d577dfb31b1e83693ebadb1ac2bb85))

## [0.55.4](https://github.com/HansKristoffer/agentgate/compare/v0.55.3...v0.55.4) (2026-12-11)


### Bug Fixes

* **logins:** an old machine that is offline no longer holds back a Gemini Enterprise agy login ([#235](https://github.com/HansKristoffer/agentgate/issues/235)) ([ec6fd19](https://github.com/HansKristoffer/agentgate/commit/ec6fd19866486f6172eb2e6e9dd190b3ad3de173))

## [0.55.3](https://github.com/HansKristoffer/agentgate/compare/v0.55.2...v0.55.3) (2026-12-11)


### Bug Fixes

* **logins:** Gemini Enterprise Antigravity logins work on every machine ([#233](https://github.com/HansKristoffer/agentgate/issues/233)) ([5c0fc5a](https://github.com/HansKristoffer/agentgate/commit/5c0fc5ad5851abb7193455448fe8e443e8aeb8a4))

## [0.55.2](https://github.com/HansKristoffer/agentgate/compare/v0.55.1...v0.55.2) (2026-12-07)


### Bug Fixes

* **logins:** signing in again clears warnings from machines that have not checked the new login yet ([#231](https://github.com/HansKristoffer/agentgate/issues/231)) ([b389ac9](https://github.com/HansKristoffer/agentgate/commit/b389ac9974a95008ded0340c473ae44054601910))

## [0.55.1](https://github.com/HansKristoffer/agentgate/compare/v0.55.0...v0.55.1) (2026-12-06)


### Bug Fixes

* agentgate runs on less code, with one way to do each thing and one error policy ([#228](https://github.com/HansKristoffer/agentgate/issues/228)) ([65ed95d](https://github.com/HansKristoffer/agentgate/commit/65ed95d0999df15559ca7be43992052e983e3147))

## [0.55.0](https://github.com/HansKristoffer/agentgate/compare/v0.54.0...v0.55.0) (2026-12-03)


### Features

* **skills:** repos can replace same-named skills, and larger skills sync ([#226](https://github.com/HansKristoffer/agentgate/issues/226)) ([560cb28](https://github.com/HansKristoffer/agentgate/commit/560cb28a34ac3aa3d25795f6be07e8258fe28177))

## [0.54.0](https://github.com/HansKristoffer/agentgate/compare/v0.53.0...v0.54.0) (2026-12-03)


### Features

* **mcp:** Intercom presets for US and EU workspaces ([#224](https://github.com/HansKristoffer/agentgate/issues/224)) ([cf823e1](https://github.com/HansKristoffer/agentgate/commit/cf823e16d1bbc424813509cdb9ff9ad938abff88))

## [0.53.0](https://github.com/HansKristoffer/agentgate/compare/v0.52.1...v0.53.0) (2026-12-01)


### Features

* **factory:** connect the embedded Factory directly over localhost and Tailscale ([#222](https://github.com/HansKristoffer/agentgate/issues/222)) ([f469c9b](https://github.com/HansKristoffer/agentgate/commit/f469c9be20e0b32f2ef8761c90f30581dc5120a0))

## [0.52.1](https://github.com/HansKristoffer/agentgate/compare/v0.52.0...v0.52.1) (2026-12-01)


### Bug Fixes

* **factory:** the embedded Factory's stack review and review requests load again ([#220](https://github.com/HansKristoffer/agentgate/issues/220)) ([f145cd2](https://github.com/HansKristoffer/agentgate/commit/f145cd204a717df405785fb47983c90fab1f9ee2))

## [0.52.0](https://github.com/HansKristoffer/agentgate/compare/v0.51.0...v0.52.0) (2026-12-01)


### Features

* **handoff:** Codex threads move between machines ([#218](https://github.com/HansKristoffer/agentgate/issues/218)) ([ced2d93](https://github.com/HansKristoffer/agentgate/commit/ced2d93e081a32cf2ef2b7b6a5c75d69b476b3dc))

## [0.51.0](https://github.com/HansKristoffer/agentgate/compare/v0.50.1...v0.51.0) (2026-12-01)


### Features

* **factory:** opening the Factory updates it to the latest version ([#217](https://github.com/HansKristoffer/agentgate/issues/217)) ([d8eb25d](https://github.com/HansKristoffer/agentgate/commit/d8eb25d650c815ec87db9df4b9e8727346370199))
* **mcp:** Google's MCP servers as presets, signed in with the shared gcloud login ([#213](https://github.com/HansKristoffer/agentgate/issues/213)) ([22c181e](https://github.com/HansKristoffer/agentgate/commit/22c181ec45c1f22f8403594ca58c210f7343b009))
* **mcp:** tool previews show how big each tool's definition is ([#211](https://github.com/HansKristoffer/agentgate/issues/211)) ([445a862](https://github.com/HansKristoffer/agentgate/commit/445a8623433adde325ae2b4bb4bf873136874cc1))
* **t3:** snoozed threads fold into a Snoozed section, as in T3 Code ([#215](https://github.com/HansKristoffer/agentgate/issues/215)) ([72ff871](https://github.com/HansKristoffer/agentgate/commit/72ff87138888b3ff1e77e5756904a8e153b5e140))
* **t3:** warn when a machine's T3 Code isn't connected ([#214](https://github.com/HansKristoffer/agentgate/issues/214)) ([a388445](https://github.com/HansKristoffer/agentgate/commit/a3884457766320f352de38c15ebc9383aa0afe8f))


### Bug Fixes

* **handoff:** preserve binary files, avoid setup races, and speed up T3 thread handoffs ([#216](https://github.com/HansKristoffer/agentgate/issues/216)) ([eebf0c1](https://github.com/HansKristoffer/agentgate/commit/eebf0c10078adc3a0c403d3507247d251f5851a0))

## [0.50.1](https://github.com/HansKristoffer/agentgate/compare/v0.50.0...v0.50.1) (2026-11-30)


### Bug Fixes

* **env:** keep a shell's own NODE_OPTIONS flags when loading shared variables ([#209](https://github.com/HansKristoffer/agentgate/issues/209)) ([34ac0ff](https://github.com/HansKristoffer/agentgate/commit/34ac0ffe93dbd56c3b3972a63e5b19684d86b8d8))

## [0.50.0](https://github.com/HansKristoffer/agentgate/compare/v0.49.2...v0.50.0) (2026-11-30)


### Features

* new T3 Code worktrees get synced files and Infisical profile as they appear, and project show lists a repo's full setup ([#207](https://github.com/HansKristoffer/agentgate/issues/207)) ([8c692a5](https://github.com/HansKristoffer/agentgate/commit/8c692a55e859d14f75820e681d7db378ed305e26))

## [0.49.2](https://github.com/HansKristoffer/agentgate/compare/v0.49.1...v0.49.2) (2026-11-30)


### Bug Fixes

* **mcp:** a sign-in that cannot start says why instead of "request failed" ([#205](https://github.com/HansKristoffer/agentgate/issues/205)) ([02eb62c](https://github.com/HansKristoffer/agentgate/commit/02eb62c551dcd2d70be7f602897ffec3d7fc537e))

## [0.49.1](https://github.com/HansKristoffer/agentgate/compare/v0.49.0...v0.49.1) (2026-11-30)


### Bug Fixes

* load shell variables at the top of .bashrc, retry stale PATH copies, and add --version ([#203](https://github.com/HansKristoffer/agentgate/issues/203)) ([03dc2ab](https://github.com/HansKristoffer/agentgate/commit/03dc2ab3af82e425a0348fbf986b8244a4f1b542))

## [0.49.0](https://github.com/HansKristoffer/agentgate/compare/v0.48.0...v0.49.0) (2026-11-30)


### Features

* **mcp:** a Figma preset connects to the Figma desktop app ([#201](https://github.com/HansKristoffer/agentgate/issues/201)) ([19ba9ed](https://github.com/HansKristoffer/agentgate/commit/19ba9ed483ea85f1725a795d29255c8afad18eb3))

## [0.48.0](https://github.com/HansKristoffer/agentgate/compare/v0.47.0...v0.48.0) (2026-11-30)


### Features

* wait for worktree setup, update every stale PATH copy, and give Claude Code shell variables right away ([#199](https://github.com/HansKristoffer/agentgate/issues/199)) ([d7bfa1f](https://github.com/HansKristoffer/agentgate/commit/d7bfa1f5857152a144aae2d64283c44520e9db3d))

## [0.47.0](https://github.com/HansKristoffer/agentgate/compare/v0.46.0...v0.47.0) (2026-11-30)


### Features

* **logins:** one catalog entry and adapter per shared login, and Vercel's login held like a pool account ([#194](https://github.com/HansKristoffer/agentgate/issues/194)) ([6cbf576](https://github.com/HansKristoffer/agentgate/commit/6cbf5760e5bf63b8c67eac8f54dbc7f4845722ec))
* one T3 setup script per worktree, flag a T3 service that needs a restart, and keep the PATH copy of agentgate current ([#197](https://github.com/HansKristoffer/agentgate/issues/197)) ([cadb9c7](https://github.com/HansKristoffer/agentgate/commit/cadb9c7e88b71b86cef14aa654213872135916db))

## [0.46.0](https://github.com/HansKristoffer/agentgate/compare/v0.45.0...v0.46.0) (2026-11-30)


### Features

* share Vercel and gcloud logins, fill synced files into new worktrees, and set a repository's T3 setup command ([#192](https://github.com/HansKristoffer/agentgate/issues/192)) ([758938b](https://github.com/HansKristoffer/agentgate/commit/758938bec647a88bc1524931cacdf9d0d047bbe0))

## [0.45.0](https://github.com/HansKristoffer/agentgate/compare/v0.44.0...v0.45.0) (2026-11-30)


### Features

* **env:** every machine loads shell variables by itself, no setup click ([#190](https://github.com/HansKristoffer/agentgate/issues/190)) ([154290a](https://github.com/HansKristoffer/agentgate/commit/154290ac755d18acde27f290e3398b77c728f551))

## [0.44.0](https://github.com/HansKristoffer/agentgate/compare/v0.43.0...v0.44.0) (2026-11-30)


### Features

* **projects:** choose a repository's Infisical profile in the app, and every machine's checkouts use it ([#188](https://github.com/HansKristoffer/agentgate/issues/188)) ([d53f2c0](https://github.com/HansKristoffer/agentgate/commit/d53f2c0eea1b4e510ddbe49a28b5f4154fd53675))

## [0.43.0](https://github.com/HansKristoffer/agentgate/compare/v0.42.0...v0.43.0) (2026-11-30)


### Features

* **env:** create env files from name and value rows, and share shell variables with every machine ([#185](https://github.com/HansKristoffer/agentgate/issues/185)) ([44896ab](https://github.com/HansKristoffer/agentgate/commit/44896ab88261e78461d353f471b5bf47c7866bc0))
* **logins:** Infisical Add sign-in works from the app, failed sign-ins say why, and profiles can be removed ([#186](https://github.com/HansKristoffer/agentgate/issues/186)) ([3c390e5](https://github.com/HansKristoffer/agentgate/commit/3c390e56e1a1c5fb40eb4fb2ce0c30478a0ea600))

## [0.42.0](https://github.com/HansKristoffer/agentgate/compare/v0.41.0...v0.42.0) (2026-11-30)


### Features

* **logins:** every Infisical profile works on every machine, bound repos follow, and each profile signs in from the app ([#183](https://github.com/HansKristoffer/agentgate/issues/183)) ([71d09cc](https://github.com/HansKristoffer/agentgate/commit/71d09cc87732edfb58df515dc7e168bdadf229af))

## [0.41.0](https://github.com/HansKristoffer/agentgate/compare/v0.40.1...v0.41.0) (2026-11-28)


### Features

* **desktop:** polish UI callouts, badges, icons, and perceived speed ([#181](https://github.com/HansKristoffer/agentgate/issues/181)) ([c90765a](https://github.com/HansKristoffer/agentgate/commit/c90765a0a4e7513b59c90b3501338b38326ac6ab))

## [0.40.1](https://github.com/HansKristoffer/agentgate/compare/v0.40.0...v0.40.1) (2026-11-26)


### Bug Fixes

* **relay:** records up to 5 MiB sync through the relay ([#179](https://github.com/HansKristoffer/agentgate/issues/179)) ([4b1ab97](https://github.com/HansKristoffer/agentgate/commit/4b1ab976b8239c3a912d8e6189bceee0a5ee0ff2))

## [0.40.0](https://github.com/HansKristoffer/agentgate/compare/v0.39.0...v0.40.0) (2026-11-26)


### Features

* support T3 Antigravity MCP/AGENTS.md, auto-reload factory on skill sync, and add Machine Health hygiene signals ([#176](https://github.com/HansKristoffer/agentgate/issues/176)) ([ff8b213](https://github.com/HansKristoffer/agentgate/commit/ff8b213491dc922553dd3575b35e8f8a0bcbc9b7))


### Bug Fixes

* **logins:** detect Infisical profile sessions ([#178](https://github.com/HansKristoffer/agentgate/issues/178)) ([febd745](https://github.com/HansKristoffer/agentgate/commit/febd7452f3756fbaacc8e22d9a8756e720c2a233))

## [0.39.0](https://github.com/HansKristoffer/agentgate/compare/v0.38.0...v0.39.0) (2026-11-23)


### Features

* **desktop:** simplify UI flows and speed up app and daemon refreshes ([#174](https://github.com/HansKristoffer/agentgate/issues/174)) ([92f8253](https://github.com/HansKristoffer/agentgate/commit/92f82537221843a90c2bca0f95380d935e808614))
* **health:** machine health shows in the app instead of a web page ([#173](https://github.com/HansKristoffer/agentgate/issues/173)) ([bd52b7e](https://github.com/HansKristoffer/agentgate/commit/bd52b7ee3d1b1f1bc3c3e9106e5cde1eaf4c1a0d))

## [0.38.0](https://github.com/HansKristoffer/agentgate/compare/v0.37.1...v0.38.0) (2026-11-23)


### Features

* **factory:** keep embedded Factory mounted, preserve gzip/ETag, and fix sidebar nav ([#171](https://github.com/HansKristoffer/agentgate/issues/171)) ([956f214](https://github.com/HansKristoffer/agentgate/commit/956f214c3aaa8b96dd33810c1458d8532abb04fe))

## [0.37.1](https://github.com/HansKristoffer/agentgate/compare/v0.37.0...v0.37.1) (2026-11-23)


### Bug Fixes

* **factory:** issues open in the desktop app and old peers name the update ([#169](https://github.com/HansKristoffer/agentgate/issues/169)) ([2b167ad](https://github.com/HansKristoffer/agentgate/commit/2b167adacca07a1d0c6a25249cda23fb99ac0910))

## [0.37.0](https://github.com/HansKristoffer/agentgate/compare/v0.36.0...v0.37.0) (2026-11-23)


### Features

* **factory:** embed skill-factory in desktop app over Tailscale and relay ([#168](https://github.com/HansKristoffer/agentgate/issues/168)) ([4a489b0](https://github.com/HansKristoffer/agentgate/commit/4a489b05ff621aea8df3a14984bb7a91478f7b42))
* remove the software factory from agentgate ([#166](https://github.com/HansKristoffer/agentgate/issues/166)) ([9668139](https://github.com/HansKristoffer/agentgate/commit/9668139ed435d80a17dc1a242ccc7f256096eeb0))

## [0.36.0](https://github.com/HansKristoffer/agentgate/compare/v0.35.1...v0.36.0) (2026-11-21)


### Features

* **antigravity:** share agy's login and give it agentgate's MCP servers, skills and token counts ([#163](https://github.com/HansKristoffer/agentgate/issues/163)) ([afb6d59](https://github.com/HansKristoffer/agentgate/commit/afb6d59a7cdb334126f9f73e31ef65f0ab4d3133))

## [0.35.1](https://github.com/HansKristoffer/agentgate/compare/v0.35.0...v0.35.1) (2026-11-16)


### Bug Fixes

* **claude:** use proxy auth when native login expires ([#161](https://github.com/HansKristoffer/agentgate/issues/161)) ([26560ea](https://github.com/HansKristoffer/agentgate/commit/26560ea2e2178dfdea1dca65a321123a5a3eb914))

## [0.35.0](https://github.com/HansKristoffer/agentgate/compare/v0.34.0...v0.35.0) (2026-11-15)


### Features

* **skills:** one AGENTS.md for every session, shared by all machines ([#158](https://github.com/HansKristoffer/agentgate/issues/158)) ([9182e3a](https://github.com/HansKristoffer/agentgate/commit/9182e3affc88161458efecdc708da48a90bd6cdf))

## [0.34.0](https://github.com/HansKristoffer/agentgate/compare/v0.33.0...v0.34.0) (2026-11-14)


### Features

* **accounts:** renew this machine's Claude Code login ([#156](https://github.com/HansKristoffer/agentgate/issues/156)) ([a688dbf](https://github.com/HansKristoffer/agentgate/commit/a688dbf8e90378ccdec0a2accdb000b51375a613))

## [0.33.0](https://github.com/HansKristoffer/agentgate/compare/v0.32.0...v0.33.0) (2026-11-14)


### Features

* signed-in Claude Code keeps its claude.ai connectors, and the app checks for updates on focus ([#154](https://github.com/HansKristoffer/agentgate/issues/154)) ([e385f61](https://github.com/HansKristoffer/agentgate/commit/e385f619d62c1c2e3f8ebae67e69f1d67c4214d4))

## [0.32.0](https://github.com/HansKristoffer/agentgate/compare/v0.31.0...v0.32.0) (2026-11-13)


### Features

* **mcp:** recover failed servers and bypass expired Claude logins ([#151](https://github.com/HansKristoffer/agentgate/issues/151)) ([dd0cfdd](https://github.com/HansKristoffer/agentgate/commit/dd0cfddca59bb5c8d36074e72021bc2b363a49a9))


### Bug Fixes

* **logins:** surface expired shared sessions and explain Infisical CLI requirements ([#153](https://github.com/HansKristoffer/agentgate/issues/153)) ([1fce5b4](https://github.com/HansKristoffer/agentgate/commit/1fce5b4701dadbd681da2a4f0f837c5e3318f618))

## [0.31.0](https://github.com/HansKristoffer/agentgate/compare/v0.30.0...v0.31.0) (2026-11-12)


### Features

* **proxy:** automatic routing spends the quota that resets soonest first ([#149](https://github.com/HansKristoffer/agentgate/issues/149)) ([4bd9f5b](https://github.com/HansKristoffer/agentgate/commit/4bd9f5bde424e7dade2ee082c2c49f41ebbf5861))

## [0.30.0](https://github.com/HansKristoffer/agentgate/compare/v0.29.0...v0.30.0) (2026-11-12)


### Features

* **logins:** share OpenCode API keys with every machine ([#148](https://github.com/HansKristoffer/agentgate/issues/148)) ([89c718c](https://github.com/HansKristoffer/agentgate/commit/89c718c57ac00fac5a559fbc738acf174467159f))
* the app stays live with every change, and the CLI and app share one set of operations ([#146](https://github.com/HansKristoffer/agentgate/issues/146)) ([8dbbc32](https://github.com/HansKristoffer/agentgate/commit/8dbbc322fea8682db7bc74535cd6f29caff05017))

## [0.29.0](https://github.com/HansKristoffer/agentgate/compare/v0.28.0...v0.29.0) (2026-11-11)


### Features

* **factory:** an opt-in software factory works labelled issues in T3 Code threads up to a PR ready to merge ([#134](https://github.com/HansKristoffer/agentgate/issues/134)) ([36c9a74](https://github.com/HansKristoffer/agentgate/commit/36c9a74361aaa5b403d99c1e44719860d3baef33))
* stuck handoffs can be cancelled, and half-finished state no longer wipes tokens or strands relays and threads ([#137](https://github.com/HansKristoffer/agentgate/issues/137)) ([1fd21b2](https://github.com/HansKristoffer/agentgate/commit/1fd21b25134f1ba69fb1e33208bc807fc1afbb98))


### Bug Fixes

* **quota:** accept early resets from usage refreshes ([#145](https://github.com/HansKristoffer/agentgate/issues/145)) ([72783c6](https://github.com/HansKristoffer/agentgate/commit/72783c6c5a81d388b896fb004863746007c86bfa))

## [0.28.0](https://github.com/HansKristoffer/agentgate/compare/v0.27.2...v0.28.0) (2026-11-03)


### Features

* **mcp:** long tool calls no longer time out at 5 s, and big results are cut to 20,000 characters ([#105](https://github.com/HansKristoffer/agentgate/issues/105)) ([f125045](https://github.com/HansKristoffer/agentgate/commit/f125045c3f8eed87b654d59b6b386912dd7367eb))


### Performance Improvements

* **mcp:** sessions list each upstream's tools once, and calls name the client behind them ([#103](https://github.com/HansKristoffer/agentgate/issues/103)) ([b3935a1](https://github.com/HansKristoffer/agentgate/commit/b3935a1fa94e5a60783a23a14333b8340f75a346))

## [0.27.2](https://github.com/HansKristoffer/agentgate/compare/v0.27.1...v0.27.2) (2026-10-31)


### Bug Fixes

* **mcp:** signing in again works after a server drops agentgate's registration ([#101](https://github.com/HansKristoffer/agentgate/issues/101)) ([1f84e6e](https://github.com/HansKristoffer/agentgate/commit/1f84e6e129dd0a8b29e65f583a505e7dfdcd8eae))

## [0.27.1](https://github.com/HansKristoffer/agentgate/compare/v0.27.0...v0.27.1) (2026-10-30)


### Bug Fixes

* **mcp:** MCP logins get a refresh token, on the v2 MCP SDK ([#99](https://github.com/HansKristoffer/agentgate/issues/99)) ([2d8fffd](https://github.com/HansKristoffer/agentgate/commit/2d8fffd21469aca31109bff1c0f23a58de4ba94e))

## [0.27.0](https://github.com/HansKristoffer/agentgate/compare/v0.26.0...v0.27.0) (2026-10-30)


### Features

* **setup:** installing the service routes your own Claude Code, Codex and Cursor ([#97](https://github.com/HansKristoffer/agentgate/issues/97)) ([61d2b42](https://github.com/HansKristoffer/agentgate/commit/61d2b422b189a2ed706817484170276dc2f159ac))
* **skills:** a repo's first session on another machine gets its skills, and MCP entries follow a moved binary ([#98](https://github.com/HansKristoffer/agentgate/issues/98)) ([916c6be](https://github.com/HansKristoffer/agentgate/commit/916c6be05d15788986a193099df101aa0185e1c9))
* **skills:** settle a skill name clash with one click ([#95](https://github.com/HansKristoffer/agentgate/issues/95)) ([8593787](https://github.com/HansKristoffer/agentgate/commit/85937874504b375402f6b8d01d1540849f465999))


### Bug Fixes

* **logins:** an expired Infisical login shows where it fails, with a button to sign in again ([#94](https://github.com/HansKristoffer/agentgate/issues/94)) ([b042334](https://github.com/HansKristoffer/agentgate/commit/b0423343ca292e8bb131a8add40092258901c77c))

## [0.26.0](https://github.com/HansKristoffer/agentgate/compare/v0.25.1...v0.26.0) (2026-10-27)


### Features

* **mcp:** add an Infisical server preset ([#92](https://github.com/HansKristoffer/agentgate/issues/92)) ([d704038](https://github.com/HansKristoffer/agentgate/commit/d70403825d653337a139bbbe5ad71c7774dbcec1))
* new MCP servers sign in on their own, and usage refreshes in the background ([#93](https://github.com/HansKristoffer/agentgate/issues/93)) ([bee338d](https://github.com/HansKristoffer/agentgate/commit/bee338d2d4a51f0dfa9c692ca5025d2db390bc1c))


### Bug Fixes

* **proxy:** raise the model request body limit ([#91](https://github.com/HansKristoffer/agentgate/issues/91)) ([9f86d59](https://github.com/HansKristoffer/agentgate/commit/9f86d591c666fcdd400060049168e5f08ad8a4e3))
* **tokens:** count final Claude output in history ([#89](https://github.com/HansKristoffer/agentgate/issues/89)) ([5d21622](https://github.com/HansKristoffer/agentgate/commit/5d216228c3b4543da7f6e2aee9c5d116d2b97479))

## [0.25.1](https://github.com/HansKristoffer/agentgate/compare/v0.25.0...v0.25.1) (2026-10-22)


### Build System

* move to Bun 1.4.4, typecheck with bun check and format with bun fmt ([#87](https://github.com/HansKristoffer/agentgate/issues/87)) ([73ee1fc](https://github.com/HansKristoffer/agentgate/commit/73ee1fcb3e1ca23951621c54a559f54f98043f79))

## [0.25.0](https://github.com/HansKristoffer/agentgate/compare/v0.24.0...v0.25.0) (2026-10-21)


### Features

* **handoff:** gitignored files such as plans move with a thread ([#84](https://github.com/HansKristoffer/agentgate/issues/84)) ([1dd65d7](https://github.com/HansKristoffer/agentgate/commit/1dd65d73d82ff14389ad3ea5784a9dd77fce78e4))

## [0.24.0](https://github.com/HansKristoffer/agentgate/compare/v0.23.0...v0.24.0) (2026-10-19)


### Features

* **health:** machine health dashboard, switched on from Machines ([#82](https://github.com/HansKristoffer/agentgate/issues/82)) ([1210e1c](https://github.com/HansKristoffer/agentgate/commit/1210e1c7ad2e1318a7cf20d9e7c710abf3490130))

## [0.23.0](https://github.com/HansKristoffer/agentgate/compare/v0.22.0...v0.23.0) (2026-10-17)


### Features

* **nodes:** see and switch each machine's Claude Code and Codex routing from Machines ([#79](https://github.com/HansKristoffer/agentgate/issues/79)) ([e8ef588](https://github.com/HansKristoffer/agentgate/commit/e8ef58873f5f1b59832af7f281bee63f9179c46f))

## [0.22.0](https://github.com/HansKristoffer/agentgate/compare/v0.21.2...v0.22.0) (2026-10-17)


### Features

* **app:** actions no longer freeze the window, and machine updates show their progress ([#78](https://github.com/HansKristoffer/agentgate/issues/78)) ([d1f0058](https://github.com/HansKristoffer/agentgate/commit/d1f0058e835a6ae6a17bddcfb372f03b5d8c5192))


### Bug Fixes

* **handoff:** recognize clones of renamed repositories ([#75](https://github.com/HansKristoffer/agentgate/issues/75)) ([fdd4030](https://github.com/HansKristoffer/agentgate/commit/fdd403008f9962080b08a422cc8b5216f5d9e454))
* **app:** the Machines page shows the relay and how each machine is reached ([#77](https://github.com/HansKristoffer/agentgate/issues/77)) ([2e41cda](https://github.com/HansKristoffer/agentgate/commit/2e41cda1a6eaf9b620db2be7f11833538f8c4950))
* **credentials:** a holder back from sleep can no longer revoke a login everywhere ([#77](https://github.com/HansKristoffer/agentgate/issues/77)) ([2e41cda](https://github.com/HansKristoffer/agentgate/commit/2e41cda1a6eaf9b620db2be7f11833538f8c4950))
* **daemon:** switching Claude Desktop, updating and status can no longer hang ([#77](https://github.com/HansKristoffer/agentgate/issues/77)) ([2e41cda](https://github.com/HansKristoffer/agentgate/commit/2e41cda1a6eaf9b620db2be7f11833538f8c4950))
* **daemon:** token refresh failures and MCP connect failures reach the daemon log ([#77](https://github.com/HansKristoffer/agentgate/issues/77)) ([2e41cda](https://github.com/HansKristoffer/agentgate/commit/2e41cda1a6eaf9b620db2be7f11833538f8c4950))
* **handoff:** a handoff never leaves the thread on both machines, and never hangs ([#77](https://github.com/HansKristoffer/agentgate/issues/77)) ([2e41cda](https://github.com/HansKristoffer/agentgate/commit/2e41cda1a6eaf9b620db2be7f11833538f8c4950))
* **mcp:** one slow server no longer empties a session, and pages cannot reach /mcp ([#77](https://github.com/HansKristoffer/agentgate/issues/77)) ([2e41cda](https://github.com/HansKristoffer/agentgate/commit/2e41cda1a6eaf9b620db2be7f11833538f8c4950))
* **proxy:** non-streaming requests are no longer cut off after 30 seconds ([#77](https://github.com/HansKristoffer/agentgate/issues/77)) ([2e41cda](https://github.com/HansKristoffer/agentgate/commit/2e41cda1a6eaf9b620db2be7f11833538f8c4950))
* **relay:** one large record no longer stops relay sync, and the service key stays off the hosted relay ([#77](https://github.com/HansKristoffer/agentgate/issues/77)) ([2e41cda](https://github.com/HansKristoffer/agentgate/commit/2e41cda1a6eaf9b620db2be7f11833538f8c4950))

## [0.21.2](https://github.com/HansKristoffer/agentgate/compare/v0.21.1...v0.21.2) (2026-10-16)


### Bug Fixes

* **daemon:** timestamped logs, detailed request errors, update waits for the node, quieter skill retries ([#73](https://github.com/HansKristoffer/agentgate/issues/73)) ([ceded96](https://github.com/HansKristoffer/agentgate/commit/ceded968a227734cda3c770ea40546730532b7a4))

## [0.21.1](https://github.com/HansKristoffer/agentgate/compare/v0.21.0...v0.21.1) (2026-10-16)


### Bug Fixes

* **files:** a saved env file reaches every worktree, and saves are logged ([#71](https://github.com/HansKristoffer/agentgate/issues/71)) ([6748bae](https://github.com/HansKristoffer/agentgate/commit/6748baef7cc46309b04ba53d84b12402bffb1069))

## [0.21.0](https://github.com/HansKristoffer/agentgate/compare/v0.20.0...v0.21.0) (2026-10-16)


### Features

* **files:** edit an env file's contents from the app and CLI ([#69](https://github.com/HansKristoffer/agentgate/issues/69)) ([d556957](https://github.com/HansKristoffer/agentgate/commit/d556957c1a848a23f6c1f19b2358c297a8615754))

## [0.20.0](https://github.com/HansKristoffer/agentgate/compare/v0.19.0...v0.20.0) (2026-10-15)


### Features

* **files:** env files follow a repository to every machine and travel with handoffs ([#67](https://github.com/HansKristoffer/agentgate/issues/67)) ([c69ad98](https://github.com/HansKristoffer/agentgate/commit/c69ad98f33608275fc2252436df47f29cfe46617))

## [0.19.0](https://github.com/HansKristoffer/agentgate/compare/v0.18.0...v0.19.0) (2026-10-15)


### Features

* **handoff:** a thread that comes back shows what was said on the other machine ([#65](https://github.com/HansKristoffer/agentgate/issues/65)) ([1cbdcc4](https://github.com/HansKristoffer/agentgate/commit/1cbdcc458f57205511ac1998070081a05dbc6913))
* **handoff:** simplify T3 pairing and share Infisical identities ([#61](https://github.com/HansKristoffer/agentgate/issues/61)) ([41d3091](https://github.com/HansKristoffer/agentgate/commit/41d30913863decc15e975416cf89257d02e3d930))


### Bug Fixes

* **credentials:** a machine back from sleep no longer asks you to sign in to logins another machine refreshed ([#62](https://github.com/HansKristoffer/agentgate/issues/62)) ([cbfad34](https://github.com/HansKristoffer/agentgate/commit/cbfad347d73c6989106013a4db1a01d3ee7bd348))
* **setup:** Claude Code on a new server no longer answers "Not logged in" ([#63](https://github.com/HansKristoffer/agentgate/issues/63)) ([110b5fd](https://github.com/HansKristoffer/agentgate/commit/110b5fdafb972c99b978727e9b75b59c94596b15))

## [0.18.0](https://github.com/HansKristoffer/agentgate/compare/v0.17.1...v0.18.0) (2026-10-14)


### Features

* **cursor:** pool Cursor with the other providers and count a year of its usage ([#59](https://github.com/HansKristoffer/agentgate/issues/59)) ([5908bdf](https://github.com/HansKristoffer/agentgate/commit/5908bdfadd12fda3d9b128fdc458fe04d67f53ad))
* **handoff:** queued messages move with the thread to the other machine ([#55](https://github.com/HansKristoffer/agentgate/issues/55)) ([1af5e26](https://github.com/HansKristoffer/agentgate/commit/1af5e26db69168e955db68bbf53184500ef39e2e))
* **logins:** new machines sign in to GitHub and Infisical with your logins ([#60](https://github.com/HansKristoffer/agentgate/issues/60)) ([6b14d95](https://github.com/HansKristoffer/agentgate/commit/6b14d95cc7e0f95c2b42fdc3e4a05e0d2baedb84))


### Bug Fixes

* **handoff:** moved threads no longer greet with "Not logged in" ([#57](https://github.com/HansKristoffer/agentgate/issues/57)) ([059be77](https://github.com/HansKristoffer/agentgate/commit/059be778f3f4eff7f0b03c4d06efbac921a2e082))

## [0.17.1](https://github.com/HansKristoffer/agentgate/compare/v0.17.0...v0.17.1) (2026-10-06)


### Bug Fixes

* **release:** macOS servers no longer ask for folder access after every update ([#53](https://github.com/HansKristoffer/agentgate/issues/53)) ([ed39a2d](https://github.com/HansKristoffer/agentgate/commit/ed39a2d35b737fc15295bfb23006e5f2fa51793a))

## [0.17.0](https://github.com/HansKristoffer/agentgate/compare/v0.16.1...v0.17.0) (2026-10-06)


### Features

* **tokens:** token usage covers your history and every machine, with a daily calendar ([#52](https://github.com/HansKristoffer/agentgate/issues/52)) ([4f5a383](https://github.com/HansKristoffer/agentgate/commit/4f5a3833e6ff99d38dc1c81664b214f26d94fe59))


### Bug Fixes

* **credentials:** a machine whose sync is failing no longer takes over token refreshes with an outdated token ([#50](https://github.com/HansKristoffer/agentgate/issues/50)) ([461bfe3](https://github.com/HansKristoffer/agentgate/commit/461bfe3a4e736dd38baa8077d57c479bca339714))

## [0.16.1](https://github.com/HansKristoffer/agentgate/compare/v0.16.0...v0.16.1) (2026-10-06)


### Bug Fixes

* **t3:** synced projects clone over HTTPS unless the machine uses SSH, and a failed clone can be retried ([#48](https://github.com/HansKristoffer/agentgate/issues/48)) ([8c7e2c9](https://github.com/HansKristoffer/agentgate/commit/8c7e2c9029b0bb580247d2d2a9232456bd1ef35d))

## [0.16.0](https://github.com/HansKristoffer/agentgate/compare/v0.15.0...v0.16.0) (2026-10-06)


### Features

* **t3:** projects added in T3 Code on one machine show up on your other machines ([#47](https://github.com/HansKristoffer/agentgate/issues/47)) ([779f755](https://github.com/HansKristoffer/agentgate/commit/779f755f1d846d61962c2ebb4c81409f99cdd02e))


### Bug Fixes

* **credentials:** a machine back from sleep no longer takes over token refreshes with an outdated token ([#45](https://github.com/HansKristoffer/agentgate/issues/45)) ([545880b](https://github.com/HansKristoffer/agentgate/commit/545880b03a7510e11c27ef16fded95700653bbec))

## [0.15.0](https://github.com/HansKristoffer/agentgate/compare/v0.14.0...v0.15.0) (2026-10-06)


### Features

* **handoff:** handed-over threads arrive active, ready for the next message, with their background tasks named ([#44](https://github.com/HansKristoffer/agentgate/issues/44)) ([f50a06b](https://github.com/HansKristoffer/agentgate/commit/f50a06bbc35597ef1a04cbc6e36cbc35abf0a3bb))
* **nodes:** update an outdated machine from the app or CLI ([#42](https://github.com/HansKristoffer/agentgate/issues/42)) ([e1f2266](https://github.com/HansKristoffer/agentgate/commit/e1f2266bb4c3554dccf12b3860c2d564e7b70c27))

## [0.14.0](https://github.com/HansKristoffer/agentgate/compare/v0.13.0...v0.14.0) (2026-10-05)


### Features

* **cli:** agentgate update installs the latest release and restarts the service ([#39](https://github.com/HansKristoffer/agentgate/issues/39)) ([781f0f8](https://github.com/HansKristoffer/agentgate/commit/781f0f87b26f15146907833cc4a3c5f9abfd2727))


### Bug Fixes

* **handoff:** find the session in the Claude home T3 Code's provider uses ([#41](https://github.com/HansKristoffer/agentgate/issues/41)) ([7b8978c](https://github.com/HansKristoffer/agentgate/commit/7b8978caea1b11b8dc59448c1cbb3d05ca696a54))

## [0.13.0](https://github.com/HansKristoffer/agentgate/compare/v0.12.0...v0.13.0) (2026-10-05)


### Features

* **accounts:** add Cursor accounts with sign-in, plan usage and token usage ([#36](https://github.com/HansKristoffer/agentgate/issues/36)) ([fb3239b](https://github.com/HansKristoffer/agentgate/commit/fb3239bbf52b866fc718330a2397d0d9315bdcb7))
* **app:** token usage by model on the overview ([#35](https://github.com/HansKristoffer/agentgate/issues/35)) ([5850fd9](https://github.com/HansKristoffer/agentgate/commit/5850fd96c4d73d40b937ae78f5ca7d0fba48309d))
* **handoff:** hand T3 Code threads between machines ([#38](https://github.com/HansKristoffer/agentgate/issues/38)) ([df4ea06](https://github.com/HansKristoffer/agentgate/commit/df4ea06d7cb011417d65c7beec00489ff0f70fbc))

## [0.12.0](https://github.com/HansKristoffer/agentgate/compare/v0.11.0...v0.12.0) (2026-10-05)


### Features

* **app:** pin accounts on their rows, stale usage icon and tidier project MCP list ([#33](https://github.com/HansKristoffer/agentgate/issues/33)) ([075c0ca](https://github.com/HansKristoffer/agentgate/commit/075c0ca12c65b258801f2dbbd1766340a55c24d2))
* **mcp:** show whether each MCP server is reachable, and Sign in when it needs one ([#32](https://github.com/HansKristoffer/agentgate/issues/32)) ([f77d85c](https://github.com/HansKristoffer/agentgate/commit/f77d85c808b3ee55adfd76c7199b9f1b9ba21034))
* **pair:** pairing names the new machine and routes its own Claude Code and Codex ([#31](https://github.com/HansKristoffer/agentgate/issues/31)) ([805e48c](https://github.com/HansKristoffer/agentgate/commit/805e48c852ca76e405dd634f2812f7e80588d0b9))

## [0.11.0](https://github.com/HansKristoffer/agentgate/compare/v0.10.0...v0.11.0) (2026-10-05)


### Features

* **pair:** pairing command installs agentgate on the other machine ([#29](https://github.com/HansKristoffer/agentgate/issues/29)) ([301bbca](https://github.com/HansKristoffer/agentgate/commit/301bbca7ccc3e23fbb4112203b449c64398392c2))

## [0.10.0](https://github.com/HansKristoffer/agentgate/compare/v0.9.0...v0.10.0) (2026-10-05)


### Features

* **app:** simpler pages, free-form names and self-updating skills ([#27](https://github.com/HansKristoffer/agentgate/issues/27)) ([bab3b5b](https://github.com/HansKristoffer/agentgate/commit/bab3b5bded3f6d5c70406682551cc63903e506c4))

## [0.9.0](https://github.com/HansKristoffer/agentgate/compare/v0.8.0...v0.9.0) (2026-10-04)


### Features

* **dev:** isolate checkout state from live agentgate installs ([#25](https://github.com/HansKristoffer/agentgate/issues/25)) ([179dd88](https://github.com/HansKristoffer/agentgate/commit/179dd880202f30c74f1dce645f9b5bc6ea3dd7f0))
* **remote:** expose virtual projects as shared MCP endpoints ([#23](https://github.com/HansKristoffer/agentgate/issues/23)) ([90e6ee1](https://github.com/HansKristoffer/agentgate/commit/90e6ee118221078e85362af47a968858ef06a07b))
* **skills:** sync skills from connected GitHub repositories ([#26](https://github.com/HansKristoffer/agentgate/issues/26)) ([b8359bd](https://github.com/HansKristoffer/agentgate/commit/b8359bd0e979201979d043f44fb264614c333883))

## [0.8.0](https://github.com/HansKristoffer/agentgate/compare/v0.7.0...v0.8.0) (2026-10-03)


### Features

* **desktop:** polish account and activity workflows ([#21](https://github.com/HansKristoffer/agentgate/issues/21)) ([fccec76](https://github.com/HansKristoffer/agentgate/commit/fccec76f7fc8fa78c0957bccea9bb6c08e442bdd))

## [0.7.0](https://github.com/HansKristoffer/agentgate/compare/v0.6.0...v0.7.0) (2026-10-03)


### Features

* **proxy:** add quota-aware routing and request diagnostics ([#19](https://github.com/HansKristoffer/agentgate/issues/19)) ([7f0d756](https://github.com/HansKristoffer/agentgate/commit/7f0d756fa2e38dca038b1f96036fbee16e78caaa))

## [0.6.0](https://github.com/HansKristoffer/agentgate/compare/v0.5.0...v0.6.0) (2026-10-03)


### Features

* **cli:** add per-repo skills with synced checkout links ([#15](https://github.com/HansKristoffer/agentgate/issues/15)) ([a51ab8b](https://github.com/HansKristoffer/agentgate/commit/a51ab8b7caac9e55a6f018bb2f5f845a810d7e29))
* **relay:** sync machines over an end-to-end encrypted relay ([#18](https://github.com/HansKristoffer/agentgate/issues/18)) ([41b9f37](https://github.com/HansKristoffer/agentgate/commit/41b9f37153a38dac5ebfee3166c92582acc2fd71))
* use your subscriptions in Claude Desktop ([#17](https://github.com/HansKristoffer/agentgate/issues/17)) ([457a6d2](https://github.com/HansKristoffer/agentgate/commit/457a6d2611fae00efef720d52b8adedf5c37150f))

## [0.5.0](https://github.com/HansKristoffer/agentgate/compare/v0.4.0...v0.5.0) (2026-10-01)


### Features

* **desktop:** migrate app to Taurio and HeroUI ([1f6c5e3](https://github.com/HansKristoffer/agentgate/commit/1f6c5e3f297be2e3a3ac797899fe99087cfd114a))
* **desktop:** migrate the app to Taurio and HeroUI ([a243d58](https://github.com/HansKristoffer/agentgate/commit/a243d5898dc7661a77c4105eb410d9697cdad563))
* **desktop:** update the app in place from GitHub releases ([3119319](https://github.com/HansKristoffer/agentgate/commit/31193196a394bdc82b60bfbe67a888ad2bec3399))
* **desktop:** update the app in place from GitHub releases ([37a7dab](https://github.com/HansKristoffer/agentgate/commit/37a7dabc7afe9c71758e238b000cf1f80a98c711))

## [0.4.0](https://github.com/HansKristoffer/agentgate/compare/v0.3.0...v0.4.0) (2026-10-01)


### Features

* **projects:** select MCP servers from a checklist ([c5997b3](https://github.com/HansKristoffer/agentgate/commit/c5997b324f6c7b9cf7738f8413dd22e673c1262d))
* **projects:** select MCP servers from a checklist ([9c99a7d](https://github.com/HansKristoffer/agentgate/commit/9c99a7dc444fdc9fd3ddda56a4f77d01228128dd))

## [0.3.0](https://github.com/HansKristoffer/agentgate/compare/v0.2.0...v0.3.0) (2026-10-01)


### Features

* **desktop:** add a native macOS control app ([95f878f](https://github.com/HansKristoffer/agentgate/commit/95f878f24f21a3405590ee17d19afc393583f863))
* **desktop:** add native macOS control app ([23597a7](https://github.com/HansKristoffer/agentgate/commit/23597a7220723ea7f366a8ed973514854594d730))
* **desktop:** restyle the app to match Wallflower ([48679a5](https://github.com/HansKristoffer/agentgate/commit/48679a53079a6edef2e92917dea30a83c9271da7))
* **desktop:** ship a signed, notarized universal DMG ([173a217](https://github.com/HansKristoffer/agentgate/commit/173a217077a54915c4ca968173265db59839102b))
* **desktop:** ship a signed, notarized universal DMG ([b60e993](https://github.com/HansKristoffer/agentgate/commit/b60e9930405944a4c1666c91cff7580052fe9f8e))
* **site:** add Agentgate landing page ([04b2702](https://github.com/HansKristoffer/agentgate/commit/04b270240c161b8778a1c115ffdc44c0c300892e))
* **site:** add Agentgate landing page ([2d9136a](https://github.com/HansKristoffer/agentgate/commit/2d9136a521ad074b68ef8deeaee02873311c2124))

## [0.2.0](https://github.com/HansKristoffer/agentgate/compare/v0.1.2...v0.2.0) (2026-09-30)


### Features

* **setup:** route the default ~/.codex through agentgate with setup --primary ([9d1bea2](https://github.com/HansKristoffer/agentgate/commit/9d1bea2ac1b834551657b53e5521fb9aa5037b55))
* **ui:** Grant access button opens Full Disk Access settings and reveals the binary ([fc0f871](https://github.com/HansKristoffer/agentgate/commit/fc0f871a996a11082a823952ac2fef27a1aa2b63))


### Bug Fixes

* **mcp:** match repos to their mapping regardless of letter case ([755ddab](https://github.com/HansKristoffer/agentgate/commit/755ddabba36b62980130bd016c12ada6fad27bb9))
* **setup:** add the agentgate MCP server to ~/.claude and ~/.codex with --primary ([d047a43](https://github.com/HansKristoffer/agentgate/commit/d047a4386ddb82455cd74c9b2d5d548262d51be4))
* **ui:** explain why the repo scan found nothing instead of showing 0 repos ([90e1c06](https://github.com/HansKristoffer/agentgate/commit/90e1c06aad6d6635af50b06d3c98548eddfb414f))

## [0.1.2](https://github.com/HansKristoffer/agentgate/compare/v0.1.1...v0.1.2) (2026-09-30)


### Bug Fixes

* **service:** hide launchd errors from bootstrap attempts that get retried ([bc77230](https://github.com/HansKristoffer/agentgate/commit/bc77230963de53d57ae2c80a96b5ccc2b0806f52))
