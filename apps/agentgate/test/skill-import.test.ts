import { expect, test } from "bun:test";
import { SkillImports, parseSkillOutput, type FetchedSkill } from "../src/skill-import.ts";

const pack = (id = "x", text = "instructions"): FetchedSkill[] => [
  { id, description: id, files: [{ path: "SKILL.md", data: Buffer.from(text).toString("base64") }] },
];

test("a preview of the same source is reused, and mutable caller data cannot change an artifact", async () => {
  let calls = 0;
  const imports = new SkillImports(async () => {
    calls++;
    return pack();
  });
  try {
    const first = await imports.preview("owner/pack");
    const second = await imports.preview("owner/pack");
    expect(calls).toBe(1);
    expect(first.token).toBe(second.token);
    first.skills[0]!.files[0]!.data = "changed";
    expect(imports.get(first.token).skills[0]!.files[0]!.data).toBe(Buffer.from("instructions").toString("base64"));
  } finally {
    imports.close();
    await imports.drain();
  }
});

test("preview cache bounds retained bytes, expires artifacts, and uses unambiguous keys", async () => {
  let now = 0;
  const bytes = Buffer.byteLength(JSON.stringify(pack()));
  const imports = new SkillImports(
    async () => pack(),
    () => now,
    bytes + 1,
    100,
  );
  try {
    const first = await imports.preview("owner/pack#part", "x");
    const second = await imports.preview("owner/pack", "part#x");
    expect(first.token).not.toBe(second.token);
    expect(() => imports.get(first.token)).toThrow(/evicted/);
    now = 100;
    expect(() => imports.get(second.token)).toThrow(/expired/);
  } finally {
    imports.close();
    await imports.drain();
  }
});

test("a cancelled preview stops its fetch, and drain waits for the fetch to end", async () => {
  let aborted = false;
  const gate = Promise.withResolvers<FetchedSkill[]>();
  const imports = new SkillImports(async (_source, _selector, signal) => {
    signal!.addEventListener("abort", () => (aborted = true), { once: true });
    return gate.promise;
  });
  const abort = new AbortController();
  const running = imports.preview("owner/pack", "*", abort.signal);
  abort.abort(new Error("cancel"));
  await expect(running).rejects.toThrow("cancel");
  expect(aborted).toBe(true);
  let drained = false;
  const drain = imports.drain().then(() => (drained = true));
  await Bun.sleep(0);
  expect(drained).toBe(false);
  gate.resolve(pack());
  await drain;
  imports.close();
});

test("closing the importer cancels work and rejects additional imports", async () => {
  let aborted = false;
  const imports = new SkillImports(
    (_source, _selector, signal) =>
      new Promise((_, reject) => {
        signal!.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(new Error("shutdown"));
          },
          { once: true },
        );
      }),
  );
  const running = imports.preview("owner/pack");
  imports.close();
  await expect(running).rejects.toThrow("shutdown");
  await imports.drain();
  expect(aborted).toBe(true);
  await expect(imports.preview("another/pack")).rejects.toThrow(/closed/);
});

test("the importer rejects excess concurrency and malformed packs", async () => {
  const gates = [Promise.withResolvers<FetchedSkill[]>(), Promise.withResolvers<FetchedSkill[]>()];
  let calls = 0;
  const imports = new SkillImports(async () => gates[calls++]!.promise);
  const a = imports.preview("one/pack"),
    b = imports.preview("two/pack");
  await expect(imports.preview("three/pack")).rejects.toThrow(/already running/);
  gates[0]!.resolve(pack());
  gates[1]!.resolve([{ ...pack()[0]!, files: [] }]);
  await expect(b).rejects.toThrow();
  await a;
  imports.close();
  await imports.drain();
});

test("the pinned CLI JSON contract reports invalid and incompatible output clearly", () => {
  expect(() => parseSkillOutput("log lines instead of JSON")).toThrow(/invalid JSON/);
  expect(() => parseSkillOutput('{"results":[]}')).toThrow(/incompatible JSON/);
  expect(() => parseSkillOutput('[{"status":"installed"}]')).toThrow(/path/);
  expect(
    parseSkillOutput('[{"name":"x","status":"installed","path":"/scratch/x","hash":null,"security":{"gen":"low"}}]')[0]!
      .name,
  ).toBe("x");
});
