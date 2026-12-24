// Installs and updates agentgate every way there is, between the last TypeScript release and this source built as the next
// one, and back: install.sh, `agentgate update` and npm, on Linux x64.
//   bun scripts/try-update.ts [from, by default 0.57.2]
// It all happens in a Docker container with no network, where github.com and the npm registry are this file: no release is
// published, and nothing of this machine is read or changed. AGENTGATE_TEST_IMAGE names an image with bash, curl, git, npm
// and openssl instead of node:24-bookworm.
import { $ } from "bun";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const NEXT = "99.0.0";
/** A release whose program is for another CPU. */
const ALIEN = "99.0.1";
const asset = "agentgate-linux-x64";
const sha256 = (path: string) => new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex");

if (process.argv[2] === "inside") await inside(process.argv[3]!);
else if (process.argv[1]!.endsWith("systemctl")) await systemctl(process.argv.slice(2));
else await outside(process.argv[2] ?? "0.57.2");

async function outside(from: string) {
  const root = resolve(import.meta.dir, "..");
  const proof = join(root, "dist/try-update");
  const releases = join(proof, "releases");
  mkdirSync(releases, { recursive: true });

  // The last release as its users have it.
  const old = join(releases, from);
  if (!existsSync(join(old, "npm"))) {
    mkdirSync(join(old, "npm.new"), { recursive: true });
    for (const file of [asset, "SHA256SUMS"])
      await $`curl -fsSL -o ${join(old, file)} https://github.com/HansKristoffer/agentgate/releases/download/v${from}/${file}`;
    for (const name of ["@hanskristoffer/agentpool", "agentpool-linux-x64"])
      await $`npm pack --silent --pack-destination ${join(old, "npm.new")} ${name}@${from}`.quiet();
    await $`mv ${join(old, "npm.new")} ${join(old, "npm")}`;
  }
  // This source as the next one: a copy whose version is raised in the lines Release Please raises, built and packed as a
  // release is.
  const next = join(proof, "next");
  mkdirSync(next, { recursive: true });
  for (const name of ["daemon", "app", "relay", "scripts", "licenses", "workspace.blood", "package.lock"]) {
    rmSync(join(next, name), { recursive: true, force: true });
    cpSync(join(root, name), join(next, name), { recursive: true });
  }
  writeFileSync(join(next, "package.json"), JSON.stringify({ version: NEXT }));
  cpSync(join(root, "README.md"), join(next, "README.md"), { dereference: true });
  for (const file of readdirSync(next, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".blood") || file.startsWith("dist/") || file.startsWith(".blood")) continue;
    const text = readFileSync(join(next, file), "utf8");
    if (text.includes("// x-release-please-version"))
      writeFileSync(join(next, file), text.replace(/\d+\.\d+\.\d+(.*\/\/ x-release-please-version)/g, `${NEXT}$1`));
  }
  await $`bun scripts/test.ts versions && scripts/build.sh linux-x64 && bun scripts/pack.ts linux-x64`
    .cwd(next)
    .env({ ...process.env, AGENTGATE_BUILD: "try-update" });
  const fresh = join(releases, NEXT);
  rmSync(fresh, { recursive: true, force: true });
  mkdirSync(fresh);
  for (const file of [asset, "SHA256SUMS"]) cpSync(join(next, "dist", file), join(fresh, file));
  cpSync(join(next, "dist/npm/artifacts"), join(fresh, "npm"), { recursive: true });
  // An ELF program for another CPU, with the right checksum.
  const alien = join(releases, ALIEN);
  mkdirSync(alien, { recursive: true });
  const wrong = readFileSync(join(fresh, asset));
  wrong.writeUInt16LE(183, 18);
  writeFileSync(join(alien, asset), wrong);
  writeFileSync(join(alien, "SHA256SUMS"), `${sha256(join(alien, asset))}  ${asset}\n`);

  cpSync(join(root, "install.sh"), join(proof, "install.sh"), { dereference: true });
  cpSync(import.meta.path, join(proof, "try-update.ts"));
  const image = process.env.AGENTGATE_TEST_IMAGE ?? "node:24-bookworm";
  const run = Bun.spawnSync(
    [
      "docker",
      "run",
      "--rm",
      "--init",
      "--network",
      "none",
      "-v",
      `${proof}:/proof:ro`,
      "-v",
      `${process.execPath}:/usr/local/bin/bun:ro`,
      image,
      "bun",
      "/proof/try-update.ts",
      "inside",
      from,
    ],
    { stdio: ["ignore", "inherit", "inherit"] },
  );
  process.exit(run.exitCode);
}

/** As much of `systemctl --user` as agentgate uses, and of what systemd does with its unit: Restart=always. */
async function systemctl(args: string[]) {
  const unit = `${process.env.HOME}/.config/systemd/user/agentgate.service`;
  const main = `${process.env.HOME}/main.pid`;
  const wanted = `${process.env.HOME}/wanted`;
  const verb = args[args[0] === "--user" ? 1 : 0];
  const pid = () => (existsSync(main) ? Number(readFileSync(main, "utf8")) : 0);
  if (verb === "supervise") {
    const text = readFileSync(unit, "utf8");
    const words = [.../^ExecStart=(.*)$/m.exec(text)![1]!.matchAll(/"(?:[^"\\]|\\.)*"/g)].map((m) =>
      JSON.parse(m[0]).replaceAll("$$", "$").replaceAll("%%", "%"),
    );
    const env = Object.fromEntries(
      [...text.matchAll(/^Environment=(.*)$/gm)]
        .map((m) => JSON.parse(m[1]!).replaceAll("%%", "%"))
        .map((v: string) => [v.slice(0, v.indexOf("=")), v.slice(v.indexOf("=") + 1)]),
    );
    while (existsSync(wanted)) {
      const child = Bun.spawn(words, {
        env: { HOME: process.env.HOME!, USER: "user", ...env },
        cwd: "/",
        stdio: ["ignore", "ignore", "ignore"],
      });
      writeFileSync(main, String(child.pid));
      await child.exited;
      rmSync(main);
      await Bun.sleep(100);
    }
    return;
  }
  if (verb === "show") return void console.log(`MainPID=${pid()}`);
  if (verb === "stop" || verb === "restart") {
    const old = pid();
    if (verb === "stop") rmSync(wanted, { force: true });
    if (old) process.kill(old, "SIGTERM");
    while (old && existsSync(`/proc/${old}/exe`)) await Bun.sleep(20);
    if (old && verb === "restart") return;
  }
  if (verb === "start" || verb === "restart") {
    writeFileSync(wanted, "");
    Bun.spawn(["setsid", process.argv[1]!, "supervise"], {
      stdio: ["ignore", "ignore", "ignore"],
      env: { HOME: process.env.HOME!, PATH: process.env.PATH! },
    }).unref();
  }
}

/** In the container, as its root: the servers, and a user of their own for everything agentgate does. */
async function inside(from: string) {
  const state = { latest: from };
  const work = "/tmp/servers";
  mkdirSync(work);
  await $`openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=try-update-ca -keyout ca.key -out ca.crt -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign`
    .cwd(work)
    .quiet();
  await $`openssl req -newkey rsa:2048 -nodes -subj /CN=github.com -keyout tls.key -out tls.csr`.cwd(work).quiet();
  const names = ["github.com", "objects.githubusercontent.com", "registry.npmjs.org"];
  writeFileSync(
    `${work}/ext`,
    `subjectAltName=${names.map((n) => `DNS:${n}`).join(",")}\nextendedKeyUsage=serverAuth\nkeyUsage=critical,digitalSignature\nbasicConstraints=critical,CA:FALSE\n`,
  );
  await $`openssl x509 -req -days 2 -in tls.csr -CA ca.crt -CAkey ca.key -CAcreateserial -extfile ext -out tls.crt`
    .cwd(work)
    .quiet();
  await $`cp ${work}/ca.crt /usr/local/share/ca-certificates/try-update.crt && update-ca-certificates`.quiet();
  writeFileSync("/etc/hosts", `127.0.0.1 localhost ${names.join(" ")}\n`);

  writeFileSync("/usr/local/bin/systemctl", `#!/usr/local/bin/bun\n${readFileSync(import.meta.path, "utf8")}`, {
    mode: 0o755,
  });
  writeFileSync("/usr/local/bin/loginctl", "#!/bin/sh\n", { mode: 0o755 });

  const asked: string[] = [];
  Bun.serve({
    hostname: "127.0.0.1",
    port: 443,
    tls: { cert: readFileSync(`${work}/tls.crt`, "utf8"), key: readFileSync(`${work}/tls.key`, "utf8") },
    fetch(req) {
      const { host, pathname } = new URL(req.url);
      asked.push(`${host}${pathname}`);
      const repo = "/HansKristoffer/agentgate/releases";
      if (host === "github.com") {
        if (pathname === `${repo}/latest`)
          return Response.redirect(`https://github.com${repo}/tag/v${state.latest}`, 302);
        if (pathname.startsWith(`${repo}/tag/`)) return new Response("a release");
        const file = /\/download\/v([\d.]+)\/([\w-]+)$/.exec(pathname);
        // GitHub keeps the files elsewhere too.
        if (file) return Response.redirect(`https://objects.githubusercontent.com/${file[1]}/${file[2]}`, 302);
      }
      if (host === "objects.githubusercontent.com") return new Response(Bun.file(`/proof/releases${pathname}`));
      if (host === "registry.npmjs.org") {
        const tarball = /^\/tarball\/([\d.]+)\/(.+)$/.exec(pathname);
        if (tarball) return new Response(Bun.file(`/proof/releases/${tarball[1]}/npm/${tarball[2]}`));
        const name = decodeURIComponent(pathname.slice(1));
        const versions: Record<string, object> = {};
        for (const version of [from, NEXT]) {
          const file = `${name.replace("@", "").replace("/", "-")}-${version}.tgz`;
          const path = `/proof/releases/${version}/npm/${file}`;
          if (!existsSync(path)) continue;
          const manifest = JSON.parse(Bun.spawnSync(["tar", "-xOzf", path, "package/package.json"]).stdout.toString());
          const integrity = `sha512-${new Bun.CryptoHasher("sha512").update(readFileSync(path)).digest("base64")}`;
          versions[version] = {
            ...manifest,
            dist: { tarball: `https://registry.npmjs.org/tarball/${version}/${file}`, integrity },
          };
        }
        if (Object.keys(versions).length)
          return Response.json({ name, versions, "dist-tags": { latest: state.latest } });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const home = "/tmp/user";
  mkdirSync(home);
  await $`chown 1000:1000 ${home}`;
  const env = {
    HOME: home,
    USER: "user",
    PATH: `${home}/.local/bin:${home}/npm/bin:/usr/local/bin:/usr/bin:/bin`,
    npm_config_prefix: `${home}/npm`,
    npm_config_update_notifier: "false",
    // Bun and Node bring their own list of authorities; this program reads the system's.
    NODE_EXTRA_CA_CERTS: `${work}/ca.crt`,
  };
  type Ran = { code: number | null; out: string };
  async function sh(command: string, input = ""): Promise<Ran> {
    const child = Bun.spawn(
      ["setpriv", "--reuid=1000", "--regid=1000", "--clear-groups", "bash", "-c", `${command} 2>&1`],
      { env, cwd: home, stdin: new Blob([input]), stdout: "pipe", timeout: 120_000 },
    );
    const out = (await new Response(child.stdout).text()).trim();
    return { code: await child.exited, out };
  }
  let passed = 0;
  function check(what: string, ok: unknown, more: unknown = "") {
    if (!ok) throw new Error(`${what}: ${typeof more === "string" ? more : JSON.stringify(more)}`);
    passed++;
    console.log(`ok  ${what}`);
  }
  async function good(command: string, input?: string) {
    const r = await sh(command, input);
    if (r.code !== 0) throw new Error(`${command} ended with ${r.code}: ${r.out}`);
    return r.out;
  }
  const version = () => good("agentgate version");
  const installed = `${home}/.local/bin/agentgate`;
  const is = (v: string) => sha256(installed) === sha256(`/proof/releases/${v}/${asset}`);

  /** Runs the daemon that is installed, asks it what `questions` ask, and stops it. */
  async function served<T>(questions: (status: any) => Promise<T>) {
    const child = Bun.spawn(["setpriv", "--reuid=1000", "--regid=1000", "--clear-groups", "agentgate", "serve"], {
      env,
      cwd: home,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
    try {
      for (let i = 0; i < 200; i++) {
        const status = await fetch("http://127.0.0.1:7878/api/status").then(
          (r) => r.json(),
          () => undefined,
        );
        if (status) return await questions(status);
        await Bun.sleep(50);
      }
      child.kill();
      throw new Error(`the daemon did not start: ${await new Response(child.stderr).text()}`);
    } finally {
      child.kill("SIGTERM");
      await child.exited;
    }
  }
  const mcp = async () => {
    const lines = [
      {
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "x", version: "0" } },
      },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/list" },
    ].map((m) => JSON.stringify({ jsonrpc: "2.0", ...m }));
    return good(
      `(printf '%s\\n' ${lines.map((l) => `'${l}'`).join(" ")}; sleep 2) | AGENTGATE_PROJECT='*' agentgate mcp`,
    );
  };
  /** What the user set up, as a backup has it. On stderr is a note that the daemon last ran another release. */
  const kept = async () => {
    const backup = JSON.parse(await good("(agentgate export 2>/dev/null)"));
    return JSON.stringify(
      backup.records
        .filter((r: any) => !["node"].includes(r.kind))
        .map((r: any) => [r.kind, r.id, r.data])
        .sort(),
    );
  };

  console.log(`\n== install.sh and agentgate update, from ${from} to ${NEXT} and back`);
  check(
    `install.sh installs ${from}`,
    (await good("sh /proof/install.sh")).includes(`installed ${installed}`) && is(from) && (await version()) === from,
  );
  await good("agentgate init --name box");
  await good(
    `printf -- '---\\nname: mine\\ndescription: A skill\\n---\\nhello\\n' > SKILL.md && agentgate skills new mine --file SKILL.md --project '*'`,
  );
  await good("agentgate mcp add docs https://docs.example.com/mcp --project acme/app");
  await good("agentgate env set TOKEN", "a secret\n");
  const before = await kept();
  await served(async (s) => check(`${from} serves`, s.daemon.version === from && s.node === "box"));

  state.latest = NEXT;
  const up = await good("agentgate update");
  check(
    `${from}'s own updater installs ${NEXT}`,
    up.includes(`installed agentgate ${NEXT}`) && is(NEXT) && (await version()) === NEXT,
    up,
  );
  check("it keeps the store", (await kept()) === before, await kept());
  await served(async (s) => {
    check(
      `${NEXT} serves the same store`,
      s.daemon.version === NEXT && s.node === "box" && s.skills.length === 1 && s.servers.length === 1,
      s,
    );
    check("a coding tool's session reaches it", (await mcp()).includes("agentgate__agents_md_read"));
  });
  check(
    "a second update finds nothing newer",
    (await good("agentgate update")).includes("agentgate is up to date") && is(NEXT),
  );
  await good("agentgate env set LATER", "written since\n");
  const later = await kept();

  state.latest = ALIEN;
  const refused = await sh("agentgate update");
  check(
    "a release that cannot run here is refused and nothing changes",
    refused.code === 1 && refused.out.includes("does not run on this machine; nothing was changed") && is(NEXT),
    refused,
  );
  check("and leaves no file behind", readdirSync(`${home}/.local/bin`).length === 1, readdirSync(`${home}/.local/bin`));

  state.latest = from;
  const down = await good("agentgate update");
  check(
    `${NEXT}'s updater goes back to ${from}`,
    down.includes(`installed agentgate ${from}`) && is(from) && (await version()) === from,
    down,
  );
  check(`${from} reads what ${NEXT} wrote`, (await kept()) === later && later !== before, await kept());
  await served(async (s) => check(`${from} serves it`, s.daemon.version === from && s.skills.length === 1));

  state.latest = ALIEN;
  await good("agentgate update");
  check(
    `${from}'s updater takes a release that cannot run, which is why scripts/check.ts exists`,
    (await sh("agentgate version")).code !== 0 && is(ALIEN),
  );
  state.latest = NEXT;
  await good("sh /proof/install.sh");
  check(`install.sh repairs that with ${NEXT}`, is(NEXT) && (await version()) === NEXT && (await kept()) === later);

  console.log(`\n== the service, whose daemon updates itself, from ${from} to ${NEXT} and back`);
  state.latest = from;
  await good("agentgate update");
  await good("agentgate service install --no-routing");
  const running = async () =>
    ((await fetch("http://127.0.0.1:7878/api/status").then((r) => r.json())) as { daemon: { version: string } }).daemon
      .version;
  check(`${from}'s service runs`, (await running()) === from);
  state.latest = NEXT;
  const restarted = await good("agentgate update");
  check(
    `its update restarts it as ${NEXT}`,
    restarted.includes(`this node runs agentgate ${NEXT}`) && (await running()) === NEXT,
    restarted,
  );
  state.latest = from;
  const asNode = await good("agentgate update box");
  check(
    `${NEXT}'s daemon replaces itself with ${from}, as a paired machine asks it to`,
    asNode.includes(`box runs agentgate ${from}`) && (await running()) === from,
    asNode,
  );
  state.latest = NEXT;
  const andBack = await good("agentgate update box");
  check(
    `${from}'s daemon replaces itself with ${NEXT}`,
    andBack.includes(`box runs agentgate ${NEXT}`) && (await running()) === NEXT,
    andBack,
  );
  await good("agentgate service stop");
  check("and stops with its service", !(await running().catch(() => undefined)));

  console.log(`\n== npm, from ${from} to ${NEXT} and back`);
  await good(`rm ${installed}`);
  state.latest = from;
  await good("npm install -g --no-audit --no-fund @hanskristoffer/agentpool");
  check(`npm installs ${from}`, (await version()) === from && (await good("agentpool version")) === from);
  state.latest = NEXT;
  const told = await sh("agentgate update");
  check(
    `${from} says npm updates it`,
    told.code === 1 && told.out.includes("npm install -g @hanskristoffer/agentpool@latest"),
    told,
  );
  await good("npm install -g --no-audit --no-fund @hanskristoffer/agentpool@latest");
  check(`npm installs ${NEXT} over it`, (await version()) === NEXT && (await kept()) === later);
  check("with the notices", (await good(`find npm -name THIRD-PARTY-NOTICES.txt | wc -l`)) === "2");
  const again = await sh("agentgate update");
  check(`${NEXT} says npm updates it`, again.code === 1 && again.out === told.out, again);
  await served(async (s) => check(`${NEXT} serves from npm`, s.daemon.version === NEXT && s.node === "box"));
  await good(`npm install -g --no-audit --no-fund @hanskristoffer/agentpool@${from}`);
  check(`npm goes back to ${from}`, (await version()) === from && (await kept()) === later);

  console.log(`\n${passed} checks passed; ${asked.length} requests reached the stand-ins`);
  process.exit(0);
}
