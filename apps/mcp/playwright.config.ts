import { defineConfig } from "@playwright/test";

// The places card in real browsers. WebKit first: it is what Claude's iPhone
// app draws the card with. Run by the "Places card in a browser" CI job.
export default defineConfig({
  testDir: "e2e",
  forbidOnly: true,
  reporter: [["list"]],
  outputDir: "test-results",
  use: {
    viewport: { width: 390, height: 760 },
    deviceScaleFactor: 2,
    hasTouch: true,
  },
  projects: [
    { name: "webkit", use: { browserName: "webkit" } },
    { name: "chromium", use: { browserName: "chromium" } },
  ],
});
