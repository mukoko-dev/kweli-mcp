/**
 * Kweli in numbers: the MCP App (io.modelcontextprotocol/ui) that hosts such
 * as Claude draw for `kweli_get_open_stats`. A few figures, each saying what
 * it counts, then the countries with the most places.
 *
 * It draws whatever `figures` and `rankings` the result holds, so the words
 * for a number are written once, in `server.ts`, for the model and the person
 * alike. A figure that could not be read is a dash and says so, never a zero.
 *
 * Colours, type and touch sizes are those of the places card
 * (`places-app.ts`). Host theme variables win where the host supplies them.
 * No name is ever written as HTML: every value goes through `textContent`.
 */

import { KWELI_SITE } from "./links";
import { NOTO_SERIF } from "./places-app";

export const STATS_APP_URI = "ui://kweli/stats.html";

/** The one origin the card touches: the font its figures are set in. */
export const STATS_APP_CSP = { resourceDomains: [new URL(NOTO_SERIF).origin] };

export const STATS_APP_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Kweli in numbers</title>
<link rel="preload" href="${NOTO_SERIF}" as="font" type="font/woff2" crossorigin />
<style>
  @font-face { font-family: "Kweli Serif"; font-weight: 600; font-display: swap; src: url("${NOTO_SERIF}") format("woff2"); }
  :root {
    --serif: "Kweli Serif", "Noto Serif", Georgia, serif;
    --bg: var(--color-background-primary, #ffffff);
    --surface: var(--color-background-secondary, #f4f3f0);
    --fg: var(--color-text-primary, #141413);
    --muted: var(--color-text-secondary, #5f5e5a);
    --line: var(--color-border-primary, #e5e4e1);
    --brand: #004d40;
    color-scheme: light;
  }
  :root[data-theme="dark"] {
    --bg: var(--color-background-primary, #1f1e1d);
    --surface: var(--color-background-secondary, #2a2927);
    --fg: var(--color-text-primary, #f5f4ef);
    --muted: var(--color-text-secondary, #b4b2a9);
    --line: var(--color-border-primary, #3a3936);
    --brand: #64ffda;
    color-scheme: dark;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; background: var(--bg); color: var(--fg);
    font: 17px/1.5 var(--font-sans, "Noto Sans", system-ui, sans-serif); }
  .card { border: 1px solid var(--line); border-radius: 14px; overflow: hidden; background: var(--bg); }
  .head { display: flex; align-items: center; gap: 9px; min-height: 48px; padding-left: 14px; border-bottom: 1px solid var(--line); font-weight: 600; }
  .head span { flex: 1 1 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .site { flex: none; min-height: 47px; padding: 0 14px; border: 0; background: none; color: var(--brand);
    font: inherit; font-size: 15px; font-weight: 600; white-space: nowrap; cursor: pointer; }
  .site:focus-visible { outline: 2px solid var(--brand); outline-offset: -2px; }
  .figures { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 9px; margin: 0; padding: 14px; }
  .figures div { padding: 9px 14px; border-radius: 7px; background: var(--surface); }
  .figures dt { font-size: 14px; font-weight: 600; }
  .figures dd { margin: 0; }
  .value { font: 600 24px/1.3 var(--serif); overflow-wrap: anywhere; }
  .figures .note { color: var(--muted); font-size: 14px; line-height: 1.4; }
  .ranking { padding: 0 14px 14px; }
  .ranking h2 { margin: 0 0 7px; font-size: 15px; font-weight: 600; }
  .ranking ol { margin: 0; padding: 0; list-style: none; display: grid; gap: 7px; }
  .ranking li { display: grid; grid-template-columns: 1fr auto; gap: 2px 9px; font-size: 15px; }
  .ranking li span { min-width: 0; overflow-wrap: anywhere; }
  .count { font-variant-numeric: tabular-nums; }
  .bar { grid-column: 1 / -1; height: 5px; border-radius: 999px; background: var(--surface); overflow: hidden; }
  .bar i { display: block; height: 100%; border-radius: inherit; background: var(--brand); }
  .say { margin: 0; padding: 14px; color: var(--muted); font-size: 14px; white-space: pre-line; overflow-wrap: anywhere; user-select: text; }
  .foot { padding: 9px 14px; border-top: 1px solid var(--line); }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<div class="card" id="app">
  <div class="head"><span id="title">Kweli in numbers</span><button type="button" class="site" id="site">Open Kweli</button></div>
  <div id="body" aria-live="polite"><p class="say">Counting&hellip;</p></div>
  <p class="say foot" id="foot" role="status" hidden></p>
</div>
<script>
(function () {
  "use strict";
  // Longer than this without an answer, and the person is given the address itself.
  var PATIENCE = 3000, SITE = "${KWELI_SITE}/en";
  var nextId = 1, pending = {}, ready = false, told = null, counted = "";
  var root = document.documentElement;
  var body = document.getElementById("body"), foot = document.getElementById("foot");

  function post(msg) { window.parent.postMessage(msg, "*"); }
  function request(method, params) {
    var id = nextId++;
    post({ jsonrpc: "2.0", id: id, method: method, params: params });
    return new Promise(function (resolve, reject) { pending[id] = { resolve: resolve, reject: reject }; });
  }
  function notify(method, params) { post({ jsonrpc: "2.0", method: method, params: params || {} }); }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function tell(text) { foot.textContent = text; foot.hidden = !text; }
  function say(text) { body.textContent = ""; body.appendChild(el("p", "say", text)); }
  function number(n) { return typeof n === "number" ? n.toLocaleString() : "\\u2014"; }

  document.getElementById("site").onclick = function () {
    function refused() { tell("This app didn\\u2019t open the link: " + SITE); }
    var wait = setTimeout(refused, PATIENCE);
    request("ui/open-link", { url: SITE }).then(function (r) {
      clearTimeout(wait);
      if (r && r.isError) refused(); else tell(counted);
    }, function () { clearTimeout(wait); refused(); });
  };

  function figure(f) {
    var tile = el("div"), dd = el("dd");
    tile.appendChild(el("dt", null, f.label));
    dd.appendChild(el("div", "value", number(f.value)));
    var note = typeof f.value === "number" ? f.note : "Could not be read just now";
    if (note) dd.appendChild(el("div", "note", note));
    tile.appendChild(dd);
    return tile;
  }
  function ranking(r) {
    var section = el("section", "ranking"), list = el("ol"), most = 0;
    r.rows.forEach(function (row) { most = Math.max(most, row.count); });
    section.appendChild(el("h2", null, r.title));
    r.rows.forEach(function (row) {
      var li = el("li"), bar = el("div", "bar"), fill = el("i");
      fill.style.width = (most ? row.count / most * 100 : 0) + "%";
      bar.appendChild(fill); bar.setAttribute("aria-hidden", "true");
      li.appendChild(el("span", null, row.name));
      li.appendChild(el("span", "count", number(row.count)));
      li.appendChild(bar);
      list.appendChild(li);
    });
    section.appendChild(list);
    return section;
  }
  function render(result) {
    var data = (result && result.structuredContent) || {};
    if (!result || result.isError || !data.figures) {
      var words = ((result && result.content) || []).filter(function (c) { return c.type === "text"; }).map(function (c) { return c.text; }).join("\\n");
      return say(words || "The numbers could not be read just now. Please try again.");
    }
    body.textContent = "";
    var dl = el("dl", "figures");
    data.figures.forEach(function (f) { dl.appendChild(figure(f)); });
    body.appendChild(dl);
    (data.rankings || []).forEach(function (r) { if (r.rows.length) body.appendChild(ranking(r)); });
    var at = new Date(data.countedAt || "");
    counted = isNaN(at.getTime()) ? "" : "Counted " + at.toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
    tell(counted);
  }

  // The host gives the view the height it asks for and cuts off the rest.
  function tellSize() {
    if (!ready) return;
    var r = document.body.getBoundingClientRect();
    var size = { width: Math.ceil(r.width), height: Math.ceil(r.height) };
    if (told && told.width === size.width && told.height === size.height) return;
    told = size;
    notify("ui/notifications/size-changed", size);
  }
  function applyTheme(ctx) {
    if (!ctx) return;
    if (ctx.theme) root.setAttribute("data-theme", ctx.theme);
    var vars = ctx.styles && ctx.styles.variables;
    if (vars) Object.keys(vars).forEach(function (k) { if (vars[k]) root.style.setProperty(k, vars[k]); });
  }
  // The host waits for these answers: without the first it can't move or close the view.
  function answer(m) {
    if (m.method === "ui/resource-teardown" || m.method === "ping") post({ jsonrpc: "2.0", id: m.id, result: {} });
    else post({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
  }
  window.addEventListener("message", function (e) {
    var m = e.data;
    if (e.source !== window.parent || !m || m.jsonrpc !== "2.0") return;
    if (m.id != null && !m.method) {
      var p = pending[m.id]; delete pending[m.id];
      if (p) { if (m.error) p.reject(m.error); else p.resolve(m.result); }
    } else if (m.id != null) answer(m);
    else if (m.method === "ui/notifications/tool-result") render(m.params);
    else if (m.method === "ui/notifications/tool-cancelled") say("This was stopped before it finished.");
    else if (m.method === "ui/notifications/host-context-changed") applyTheme(m.params);
  });
  if (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) applyTheme({ theme: "dark" });
  function start(ctx) {
    applyTheme(ctx);
    notify("ui/notifications/initialized");
    ready = true;
    tellSize();
  }
  request("ui/initialize", {
    protocolVersion: "2026-01-26",
    appInfo: { name: "Kweli in numbers", version: "1.0.0" },
    appCapabilities: { availableDisplayModes: ["inline"] }
  }).then(function (res) { start(res && res.hostContext); }, function () { start(null); });
  // In the next frame: measuring from inside the watcher makes WebKit lay the page out again,
  // and it reports the new size as a loop.
  if (window.ResizeObserver) new ResizeObserver(function () { requestAnimationFrame(tellSize); }).observe(document.body);
})();
</script>
</body>
</html>
`;
