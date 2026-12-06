import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { plist, rotateLogs, stampLogs, unit, waitForService } from "../src/service.ts";

test("generated service definitions propagate custom configuration", () => {
  expect(plist()).toContain("AGENTGATE_HOME");
  expect(plist()).toContain("AGENTGATE_PORT");
  expect(unit()).toContain("AGENTGATE_HOME=");
  expect(unit()).toContain("AGENTGATE_PORT=");
});

test("systemd escapes executable dollar/percent signs while preserving literal environment dollars", () => {
  const definition = unit(["/path$literal/%binary"], {
    PATH: "/bin",
    AGENTGATE_HOME: "/home/$literal",
    AGENTGATE_PORT: "9876",
  });
  expect(definition).toContain('ExecStart="/path$$literal/%%binary"');
  expect(definition).toContain('Environment="AGENTGATE_HOME=/home/$literal"');
});

test("launchd logs are rotated with bounded archives without replacing the open inode", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentgate-log-")),
    file = join(dir, "agentgate.log");
  writeFileSync(file, "12345");
  const inode = statSync(file).ino;
  rotateLogs(dir, 1);
  expect(readFileSync(`${file}.1`, "utf8")).toBe("12345");
  expect(statSync(file).size).toBe(0);
  expect(statSync(file).ino).toBe(inode);
  rmSync(dir, { recursive: true });
});

test("service readiness retries startup, and reports an unhealthy or absent daemon with recovery instructions", async () => {
  let requests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("", { status: ++requests === 1 ? 503 : 200 }),
  });
  const url = `http://127.0.0.1:${server.port}`;
  try {
    await waitForService(url, 2000);
    expect(requests).toBe(2);
    server.reload({ fetch: () => new Response("", { status: 503 }) });
    await expect(waitForService(url, 50)).rejects.toThrow("did not become ready");
  } finally {
    server.stop(true);
  }
  await expect(waitForService(url, 50)).rejects.toThrow("cannot connect until the daemon is running");
});

test("daemon log lines start with an ISO 8601 timestamp", () => {
  const lines: unknown[][] = [];
  const out = {
    log: (...a: unknown[]) => lines.push(a),
    info: (...a: unknown[]) => lines.push(a),
    warn: (...a: unknown[]) => lines.push(a),
    error: (...a: unknown[]) => lines.push(a),
  };
  stampLogs(out, () => new Date("2026-10-16T08:30:00.000Z"));
  out.log("agentgate 0.21.1 n: http://127.0.0.1:7878");
  out.error("request failed:", "x");
  expect(lines).toEqual([
    ["2026-10-16T08:30:00.000Z", "agentgate 0.21.1 n: http://127.0.0.1:7878"],
    ["2026-10-16T08:30:00.000Z", "request failed:", "x"],
  ]);
});
