// Supplies `cloudflare:workers` and `dist/relay.wasm` when running relay/worker/shell.test.ts in Bun:
//   bun test --preload ./relay/worker/preload.ts ./relay/worker/shell.test.ts
import { readFileSync } from "node:fs";

class DurableObject {
  constructor(
    public ctx: unknown,
    public env: unknown,
  ) {}
}
Object.assign(globalThis, { WebSocketRequestResponsePair: class {} });

Bun.plugin({
  name: "relay in Blood",
  setup(build) {
    build.module("cloudflare:workers", () => ({ exports: { DurableObject }, loader: "object" }));
    build.onLoad({ filter: /dist\/relay\.wasm$/ }, ({ path }) => ({
      exports: { default: new WebAssembly.Module(readFileSync(path)) },
      loader: "object",
    }));
  },
});
