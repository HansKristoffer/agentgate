import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// Runs workers/*.worker.ts inside workerd against real SQLite-backed Durable Objects.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.toml" },
      miniflare: { bindings: { RELAY_MAX_GROUPS: "6" } },
    }),
  ],
  test: { include: ["workers/**/*.worker.ts"] },
});
