import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    testTimeout: 20_000,
    // Dummy values so modules that read config can load; tests never call out.
    env: {
      AGENTPHONE_API_KEY: "test",
      AGENTPHONE_AGENT_ID: "test-agent",
      ANTHROPIC_API_KEY: "test",
      PUBLIC_BASE_URL: "https://agent.test",
      TOKEN_ENCRYPTION_KEY: "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
      WHOOP_CLIENT_ID: "whoop-test",
      WHOOP_CLIENT_SECRET: "whoop-secret",
      GOOGLE_CLIENT_ID: "g-id",
      GOOGLE_CLIENT_SECRET: "g-secret",
      NOTION_CLIENT_ID: "n-id",
      NOTION_CLIENT_SECRET: "n-secret",
      GOOGLE_MAPS_API_KEY: "maps-key",
      NOTION_MIN_GAP_MS: "0",
    },
  },
});
