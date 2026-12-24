What a release says about code in it that is not ours. `scripts/pack.ts` joins these with Blood's own notices, which come with the compiler, into `THIRD-PARTY-NOTICES.txt`: a file of the GitHub release, of each npm package and of the Mac app.

- `musl.txt`: the C library in the Linux binaries, from musl 1.2.4's `COPYRIGHT`. Replace it when `scripts/env.sh` pins another musl.
- `lucide.txt`: the app's icons (`app/icons.blood`).

Clang's runtime, also in the Linux binaries, asks for no notice in what it compiles (its license's LLVM exception). Nothing else is linked in: SQLite, TLS, TOML, YAML, ZIP, tar and regular expressions are Blood's own packages, under its MIT license.
