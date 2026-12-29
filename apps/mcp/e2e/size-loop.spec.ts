import { expect, test } from "@playwright/test";
import { PLACES_APP_HTML } from "../src/places-app";
import { STATS_APP_HTML } from "../src/stats-app";
import { openCard } from "./host";

// EXPERIMENT, not for merging: what makes WebKit report the size loop.
const SPY = `<script>(function () {
  var RO = window.ResizeObserver, last = [];
  function at(when) { last.push([when, innerWidth, document.documentElement.clientWidth, innerHeight,
    document.body.offsetWidth, document.body.offsetHeight].join(",")); last = last.slice(-6); }
  window.ResizeObserver = function (f) { return new RO(function (e, o) {
    var b = e[0].contentRect; last.push("told " + b.width + "x" + b.height); f(e, o); at("after"); }); };
  addEventListener("error", function (e) { at("error"); console.log("LOOP " + e.message.slice(0, 30) + " | " + last.join(" | ")); });
})();</script>`;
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

for (const [name, html, change, result] of [
  ["places as it is", PLACES_APP_HTML, same, PLACES],
  ["places next frame", PLACES_APP_HTML, NEXT_FRAME, PLACES],
  ["places no bar", PLACES_APP_HTML, NO_BAR, PLACES],
  ["places both", PLACES_APP_HTML, (h: string) => NO_BAR(NEXT_FRAME(h)), PLACES],
  ["stats as it is", STATS_APP_HTML, same, STATS],
] as const) {
  test(`loop: ${name}`, async ({ page }) => {
    test.setTimeout(150_000);
    const changed = change(html);
    if (change !== same) expect(changed).not.toBe(html);
    let errors = 0;
    const said: string[] = [];
    page.on("pageerror", () => errors++);
    page.on("console", (m) => m.text().startsWith("LOOP") && said.push(m.text()));
    let host = await openCard(page, {}, undefined, changed.replace("<head>", `<head>${SPY}`));
    const ROUNDS = 60;
    for (let i = 0; i < ROUNDS; i++) {
      if (i) host = await host.restart();
      await host.bridge.sendToolInput({ arguments: {} });
      await host.bridge.sendToolResult({ content: [], structuredContent: result });
      await page.waitForTimeout(250);
    }
    console.log(`RESULT ${test.info().project.name} "${name}": ${errors} errors in ${ROUNDS}\n${said.slice(0, 4).join("\n")}`);
  });
}
