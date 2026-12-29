import { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import { expect, test, type Browser } from "@playwright/test";
import { PLACES_APP_HTML } from "../src/places-app";
import { STATS_APP_HTML } from "../src/stats-app";

// EXPERIMENT, not for merging: what makes WebKit report the size loop. The card is held as the release
// check holds it: on its own origin, in a new context every time.
const HOST = "https://host.example/";
const CARD = "https://card.example/";
const PAGE = `<!doctype html><meta charset="utf-8"><style>body{margin:0}iframe{display:block;border:0;width:100%;height:0}</style>
<iframe id="card" sandbox="allow-scripts allow-same-origin"></iframe>
<script>addEventListener("message",(e)=>{if(e.origin==="https://card.example")window.toHost(e.data)})</script>`;
const OLD = "if (window.ResizeObserver) new ResizeObserver(function () {\n    tellSize();\n    requestAnimationFrame(function () { if (map) map.resize(); });\n  })";
const swap = (to: string) => (h: string) => h.replace(OLD, to);
const NEXT = swap("if (window.ResizeObserver) new ResizeObserver(function () {\n    requestAnimationFrame(function () { tellSize(); if (map) map.resize(); });\n  })");
const NOTHING = swap("if (window.ResizeObserver) new ResizeObserver(function () {})");
const LATER = swap("if (window.ResizeObserver) new ResizeObserver(function () {\n    setTimeout(function () { tellSize(); if (map) map.resize(); }, 0);\n  })");
const NONE = swap("if (0) new ResizeObserver(function () {})");
const same = (h: string) => h;
const place = (n: number) => ({
  id: `p${n}`, name: `Place ${n} of the market`, type: ["LocalBusiness"], category: "Restaurant", area: "Harare",
  country: "Zimbabwe", tier: 0, tierName: "Unverified", lat: -17.8 - n / 100, lng: 31 + n / 100,
  url: `https://kweli.mukoko.com/en/place/${n}`, events: [],
});
const PLACES = { query: "market", city: null, places: Array.from({ length: 12 }, (_, i) => place(i)) };
const STATS = { countedAt: new Date().toISOString(), figures: [{ label: "Places", value: 9 }], rankings: [] };

async function once(browser: Browser, html: string, result: Record<string, unknown>) {
  const context = await browser.newContext({ viewport: { width: 390, height: 760 }, deviceScaleFactor: 2, hasTouch: true });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/*", (r) => {
    const url = r.request().url();
    if (url === HOST) return r.fulfill({ contentType: "text/html", body: PAGE });
    if (url === CARD) return r.fulfill({ contentType: "text/html; charset=utf-8", body: html });
    return r.abort();
  });
  let hears: ((m: unknown) => void) | undefined;
  await page.exposeFunction("toHost", (m: unknown) => hears?.(m));
  await page.goto(HOST);
  const transport = {
    start: async () => {}, close: async () => {},
    send: (m: unknown) => page.evaluate((x) => document.querySelector<HTMLIFrameElement>("#card")!.contentWindow!.postMessage(x, "https://card.example"), m),
    onmessage: undefined as ((m: unknown) => void) | undefined,
  };
  hears = (m) => transport.onmessage?.(m);
  const bridge = new AppBridge(null, { name: "t", version: "1.0.0" }, { openLinks: {} }, { hostContext: { theme: "light", displayMode: "inline", platform: "mobile" } });
  bridge.addEventListener("sizechange", ({ height }) => {
    page.evaluate((h) => (document.querySelector<HTMLElement>("#card")!.style.height = `${h}px`), height).catch(() => {});
  });
  const ready = new Promise<void>((ok) => bridge.addEventListener("initialized", () => ok()));
  await bridge.connect(transport as never);
  await page.evaluate((src) => (document.querySelector<HTMLIFrameElement>("#card")!.src = src), CARD);
  await ready;
  await bridge.sendToolInput({ arguments: {} });
  await page.waitForTimeout(20);
  await bridge.sendToolResult({ content: [], structuredContent: result });
  await page.waitForTimeout(400);
  await context.close();
  return errors;
}

for (const [name, html, change, result] of [
  ["places as it is", PLACES_APP_HTML, same, PLACES],
  ["places next frame", PLACES_APP_HTML, NEXT, PLACES],
  ["places later", PLACES_APP_HTML, LATER, PLACES],
  ["places watcher does nothing", PLACES_APP_HTML, NOTHING, PLACES],
  ["places no watcher", PLACES_APP_HTML, NONE, PLACES],
  ["stats as it is", STATS_APP_HTML, same, STATS],
] as const) {
  test(`loop: ${name}`, async ({ browser, browserName }) => {
    test.skip(browserName !== "webkit");
    test.setTimeout(170_000);
    const changed = change(html);
    if (change !== same) expect(changed).not.toBe(html);
    const ROUNDS = 50;
    let bad = 0;
    const words = new Set<string>();
    for (let i = 0; i < ROUNDS; i++) {
      const errors = await once(browser, changed, result);
      if (errors.length) bad++;
      errors.forEach((e) => words.add(e));
    }
    console.log(`RESULT "${name}": ${bad} of ${ROUNDS} ${[...words].join("; ")}`);
  });
}
