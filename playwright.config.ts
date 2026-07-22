import { defineConfig } from "@playwright/test";

const port = 4398;
const chromiumPath =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || process.env.AGENT_BROWSER_EXECUTABLE_PATH || undefined;

export default defineConfig({
  testDir: "tests",
  testMatch: "forge_ui.spec.js",
  workers: 1,
  retries: 1,
  use: {
    headless: true,
    launchOptions: chromiumPath ? { executablePath: chromiumPath } : {},
  },
  webServer: {
    command: `NODE_ENV=production PORT=${port} node tests/forge_ui_server.mjs`,
    url: `http://127.0.0.1:${port}/healthz`,
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
