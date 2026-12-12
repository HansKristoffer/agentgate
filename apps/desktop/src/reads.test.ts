/// <reference types="bun" />
// The app's tsconfig loads only the browser's types; this test runs under Bun.
import { describe, expect, test } from "bun:test";
import { moved } from "./useChanges.ts";
import { reuse } from "./useDaemon.ts";

describe("reuse", () => {
  test("an answer equal to the last one is the last one", () => {
    const prev = { node: "a", accounts: [{ id: "x", used: 1 }], relay: null };
    expect(reuse(prev, structuredClone(prev))).toBe(prev);
  });

  test("a changed answer keeps every part that did not change", () => {
    const prev = {
      node: "a",
      accounts: [
        { id: "x", used: 1 },
        { id: "y", used: 2 },
      ],
      servers: [{ id: "s" }],
    };
    const next = {
      node: "a",
      accounts: [
        { id: "x", used: 1 },
        { id: "y", used: 3 },
      ],
      servers: [{ id: "s" }],
    };
    const shared = reuse(prev, next);
    expect(shared).toEqual(next);
    expect(shared).not.toBe(prev);
    expect(shared.servers).toBe(prev.servers);
    expect(shared.accounts[0]).toBe(prev.accounts[0]!);
    expect(shared.accounts[1]).not.toBe(prev.accounts[1]!);
  });

  test("a field that appears or goes away is a change, even when undefined", () => {
    const prev: { list: number[]; flag?: boolean } = { list: [1, 2], flag: undefined };
    const without = { list: [1, 2] };
    expect(reuse(prev, without)).not.toBe(prev);
    expect(reuse(without, prev)).not.toBe(without);
  });

  test("arrays keep identity when equal, share unchanged elements on length change, and replace across array/object boundaries", () => {
    const prev = [
      { id: 1, v: "a" },
      { id: 2, v: "b" },
    ];
    expect(reuse(prev, structuredClone(prev))).toBe(prev);
    const grown = reuse(prev, [
      { id: 1, v: "a" },
      { id: 2, v: "b" },
      { id: 3, v: "c" },
    ]);
    expect(grown).not.toBe(prev);
    expect(grown[0]).toBe(prev[0]!);
    expect(grown[1]).toBe(prev[1]!);
    expect(reuse(prev, { id: 1 } as unknown)).toEqual({ id: 1 });
    expect(reuse({ id: 1 }, prev)).toBe(prev);
  });
});

describe("moved", () => {
  const snapshot = (versions: Record<string, number>, token = "boot.1") => ({ versions, token });

  test("only the topics whose counter changed move, and unknown topics are ignored", () => {
    const before = { status: 1, desktop: 1, threads: 1, activity: 1, someday: 1 };
    expect(moved(snapshot(before), snapshot({ ...before, threads: 2, someday: 2 }, "boot.3"))).toEqual(["threads"]);
    expect(moved(snapshot(before), snapshot({ ...before, someday: 2 }, "boot.2"))).toEqual([]);
  });

  test("a daemon restart refreshes every view even if the counters match", () => {
    const versions = { status: 1, desktop: 0, threads: 0, activity: 0 };
    expect(moved(snapshot(versions), snapshot(versions, "restarted.1"))).toEqual([
      "status",
      "desktop",
      "threads",
      "activity",
    ]);
  });

  test("a topic the daemon does not report always moves", () => {
    const before = { status: 1, desktop: 1, threads: 1 };
    expect(moved(snapshot(before), snapshot({ ...before, status: 2 }, "boot.2"))).toEqual(["status", "activity"]);
    expect(moved(snapshot(before), snapshot(before))).toEqual([]);
  });
});
