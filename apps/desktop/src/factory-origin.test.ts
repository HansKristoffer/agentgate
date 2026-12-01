import { expect, test } from "bun:test";
import { factoryEmbedUrl, factoryOrigin } from "./api.ts";

test("factoryOrigin resolves local daemon, remote daemon, Tailscale peers, and relay-only nodes", () => {
  const nodes = [
    { id: "mac", url: "http://mac.tail123.ts.net:7878", alwaysOn: false },
    { id: "worker", url: "http://worker.tail123.ts.net:7878", alwaysOn: true },
    { id: "relay-only", alwaysOn: false },
  ];

  // Connected to local daemon: connected node uses localhost, paired Tailscale peer uses its synced URL.
  expect(factoryOrigin({ url: "http://127.0.0.1:7878" }, { node: "mac", nodes }, "mac")).toBe("http://127.0.0.1:4440");
  expect(factoryOrigin({ url: "http://127.0.0.1:7878" }, { node: "mac", nodes }, "worker")).toBe(
    "http://worker.tail123.ts.net:4440",
  );
  expect(factoryOrigin({ url: "http://127.0.0.1:7878" }, { node: "mac", nodes }, "relay-only")).toBeNull();

  // Connected to remote daemon over Tailscale: connected node uses connection.url's host, not 127.0.0.1.
  expect(factoryOrigin({ url: "http://worker.tail123.ts.net:7878" }, { node: "worker", nodes }, "worker")).toBe(
    "http://worker.tail123.ts.net:4440",
  );
  expect(factoryOrigin({ url: "http://worker.tail123.ts.net:7878" }, { node: "worker", nodes }, "mac")).toBe(
    "http://mac.tail123.ts.net:4440",
  );
});

test("factoryEmbedUrl builds direct embed URLs with normalized hash", () => {
  expect(factoryEmbedUrl("http://127.0.0.1:4440", "#/dashboard", "dark")).toBe(
    "http://127.0.0.1:4440/?embed=1&theme=dark#/dashboard",
  );
  expect(factoryEmbedUrl("http://worker.tail123.ts.net:4440", "/done", "light")).toBe(
    "http://worker.tail123.ts.net:4440/?embed=1&theme=light#/done",
  );
});
