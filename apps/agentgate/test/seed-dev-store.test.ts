import { afterEach, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { scrubDevStore } from "../../../scripts/seed-dev-store.ts";
import { Store } from "../src/store.ts";
import { removeTmp, tmp } from "./fixtures/git.ts";

afterEach(removeTmp);

test("a dev store copied from the live one holds no secret, not even in the file's free pages", () => {
  const dir = tmp();
  const s = new Store(join(dir, "agentgate.db"));
  s.setLocal("node", "live");
  s.setLocal("adminToken", "live-admin");
  const key = (c: string, n: number) => `live-${c.repeat(n - 5)}`;
  const file = {
    path: ".env",
    data: Buffer.from("KEY=live-env").toString("base64"),
    updatedAt: "2026-12-01T00:00:00Z",
  };
  s.put("account", "a", { id: "a", provider: "claude", label: "work" });
  s.put("credential", "a", {
    accountId: "a",
    accessToken: "live-access",
    refreshToken: "live-refresh",
    expiresAt: 1,
    holder: "live",
  });
  s.put("mcp", "m", {
    id: "m",
    template: "custom",
    transport: "http",
    url: "https://me:live-password@x.test/mcp?key=live-query",
    headers: { authorization: "live-header" },
  });
  s.put("project", "@web", {
    id: "@web",
    mcp: { m: "m" },
    remote: {
      key: key("k", 22),
      secret: key("s", 43),
      token: key("t", 43),
      enabled: true,
      servedBy: "live",
      relay: "https://relay.test",
    },
  });
  s.put("project", "o/r", { id: "o/r", files: [file] });

  scrubDevStore(s);
  expect(s.nodeId).toBe("dev");
  expect(s.list("account").map((a) => a.label)).toEqual(["work"]);
  expect(s.get("mcp", "m")?.url).toBe("https://x.test/mcp");
  expect(s.get("project", "@web")).toMatchObject({ mcp: { m: "m" } });
  s.close();
  const bytes = readdirSync(dir).map((name) => readFileSync(join(dir, name), "latin1"));
  expect(bytes.join("").match(/live-[a-z]+/g)).toBeNull();
  expect(bytes.join("")).not.toContain(file.data);
});
