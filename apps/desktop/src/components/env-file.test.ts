import { expect, test } from "bun:test";
import { emptyRow, envChanges, envProblem, parseEnv, pastedRows, serializeEnv, withRows } from "./env-file.ts";

const FILE = `# Registry tokens
export GITHUB_PACKAGES_AUTH_TOKEN = "ghp_old"
FONTAWESOME_NPM_AUTH_TOKEN=fa_old

# done
`;

test("an env file round-trips unchanged, and an edit rewrites only its own line", () => {
  const rows = parseEnv(FILE)!;
  expect(serializeEnv(rows)).toBe(FILE);
  expect(rows.filter((r) => !r.raw).map((r) => [r.key, r.value])).toEqual([
    ["GITHUB_PACKAGES_AUTH_TOKEN", '"ghp_old"'],
    ["FONTAWESOME_NPM_AUTH_TOKEN", "fa_old"],
  ]);

  const edited = rows.map((r) => (r.key === "GITHUB_PACKAGES_AUTH_TOKEN" ? { ...r, value: "ghp_new" } : r));
  const added = withRows(edited, [{ ...emptyRow(), key: "NEW", value: "1" }]);
  expect(serializeEnv(added)).toBe(
    "# Registry tokens\nexport GITHUB_PACKAGES_AUTH_TOKEN=ghp_new\nFONTAWESOME_NPM_AUTH_TOKEN=fa_old\n\n# done\nNEW=1\n",
  );
  // A removed row drops its line; an empty row writes nothing.
  const removed = added.filter((r) => r.key !== "FONTAWESOME_NPM_AUTH_TOKEN");
  expect(serializeEnv([...removed, emptyRow()])).not.toContain("FONTAWESOME");
});

test("a new file gets one line per variable and a trailing newline", () => {
  const rows = withRows(parseEnv("")!, [
    { ...emptyRow(), key: "A", value: "1" },
    { ...emptyRow(), key: "B", value: "two words" },
  ]);
  expect(serializeEnv(rows)).toBe("A=1\nB=two words\n");
});

test("files the rows cannot show are edited as text", () => {
  expect(parseEnv('KEY="line one\nline two"\n')).toBeUndefined();
  expect(parseEnv("A=1\r\n")).toBeUndefined();
  expect(parseEnv("not a variable\n")).toBeUndefined();
});

test("a save names what is wrong with the rows", () => {
  const row = (key: string, value: string) => ({ ...emptyRow(), key, value });
  expect(envProblem([row("A", "1"), row("", "")])).toBeUndefined();
  expect(envProblem([row("", "secret")])).toBe("Give every value a name");
  expect(envProblem([row("MY-KEY", "1")])).toContain("not a variable name");
  expect(envProblem([row("A", "1"), row("A", "2")])).toBe("A is set twice");
});

test("pasted KEY=value lines become rows, and a plain value stays a paste", () => {
  expect(pastedRows("A=1\r\n# note\nexport B=2\n")!.map((r) => [r.key, r.value])).toEqual([
    ["A", "1"],
    ["B", "2"],
  ]);
  expect(pastedRows("ghp_plain_token")).toBeUndefined();
});

test("a save holds only what was edited, so variables another machine changed meanwhile stay", () => {
  const row = (key: string, value: string) => ({ ...emptyRow(), key, value });
  const opened = { KEEP: "1", EDIT: "old", RENAME: "x", REMOVE: "y" };
  const rows = [row("KEEP", "1"), row("EDIT", "new"), row("RENAMED", "x"), row("ADD", "z"), emptyRow()];
  expect(envChanges(opened, rows)).toEqual({ EDIT: "new", RENAMED: "x", ADD: "z", RENAME: null, REMOVE: null });
  expect(
    envChanges(
      opened,
      Object.entries(opened).map(([k, v]) => row(k, v)),
    ),
  ).toEqual({});
});
