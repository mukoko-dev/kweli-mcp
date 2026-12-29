import { expect, test } from "@playwright/test";
import { PLACES_APP_HTML } from "../src/places-app";
import { STATS_APP_HTML } from "../src/stats-app";
import { openCard } from "./host";

// EXPERIMENT, not for merging: what makes WebKit report the size loop.
const NEXT_FRAME = (h: string) =>
  h.replace(
    "if (window.ResizeObserver) new ResizeObserver(function () {\n    tellSize();\n    requestAnimationFrame(function () { if (map) map.resize(); });\n  })",
    "if (window.ResizeObserver) new ResizeObserver(function () {\n    requestAnimationFrame(function () { tellSize(); if (map) map.resize(); });\n  })",
  );
const NO_BAR = (h: string) =>
  h.replace("html, body { margin: 0;", "html { scrollbar-width: none; } html, body { margin: 0;");
const same = (h: string) => h;
const place = (n: number) => ({
  id: `p${n}`, name: `Place ${n} of the market`, type: ["LocalBusiness"], category: "Restaurant", area: "Harare",
  country: "Zimbabwe", tier: 0, tierName: "Unverified", lat: -17.8 - n / 100, lng: 31 + n / 100,
  url: `https://kweli.mukoko.com/en/place/${n}`, events: [],
});
const PLACES = { query: "market", city: null, places: Array.from({ length: 12 }, (_, i) => place(i)) };
const STATS = { countedAt: new Date().toISOString(), figures: [{ label: "Places", value: 9 }], rankings: [] };

const BOTH = (h: string) => NO_BAR(NEXT_FRAME(h));
for (const [name, html, change, result] of [
  ["places as it is", PLACES_APP_HTML, same, PLACES],
  ["places as it is, no bar", PLACES_APP_HTML, NO_BAR, PLACES],
  ["places next frame", PLACES_APP_HTML, NEXT_FRAME, PLACES],
  ["places next frame, no bar", PLACES_APP_HTML, BOTH, PLACES],
  ["stats as it is", STATS_APP_HTML, same, STATS],
] as const) {
  for (const part of [1, 2]) {
    test(`loop: ${name} ${part}`, async ({ page, browserName }) => {
      test.skip(browserName !== "webkit");
      test.setTimeout(170_000);
      const changed = change(html);
      if (change !== same) expect(changed).not.toBe(html);
      let errors = 0;
      page.on("pageerror", () => errors++);
      let host = await openCard(page, {}, undefined, changed);
      const ROUNDS = 150;
      for (let i = 0; i < ROUNDS; i++) {
        if (i) host = await host.restart();
        await host.bridge.sendToolInput({ arguments: {} });
        if (i % 3) await page.waitForTimeout((i * 7) % 40);
        await host.bridge.sendToolResult({ content: [], structuredContent: result });
        await page.waitForTimeout(120);
      }
      console.log(`RESULT "${name}" ${part}: ${errors} of ${ROUNDS}`);
    });
  }
}
