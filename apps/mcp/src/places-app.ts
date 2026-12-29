/**
 * Kweli places map: the MCP App (io.modelcontextprotocol/ui) that hosts
 * render for `kweli_search_places` results. A small map with numbered pins,
 * and the place cards laid over its lower part; each card names the place's
 * category, area and Bundu tier, says what is on there next, and gives
 * directions in the maps app the person picks. Selecting a place calls
 * `kweli_get_place` back through the host and opens the rest underneath: who
 * runs it and its upcoming events, when they are linked to it. Selecting it
 * again closes that.
 *
 * It is drawn inside a chat, mostly on a phone, so height is what it spends
 * least of. Its button asks for full screen, where the map is taller. Phones
 * may not offer that, so there the button opens the same search on Kweli's
 * website, as it does wherever full screen isn't given. The
 * map's credit and zoom buttons sit at its top, and the pins are fitted into
 * the part the cards leave open.
 *
 * The base map is Nyuchi Maps (maps.nyuchi.com) drawn by MapLibre GL, as on
 * Kweli's own site.
 *
 * Served as the `ui://kweli/places-map.html` resource (see `server.ts`). The
 * host renders it in a sandboxed iframe whose CSP only admits the origins
 * declared in PLACES_APP_CSP, so every script, style, tile and image origin
 * it uses must be listed there. The cards never wait for the map, and a host
 * that cannot draw it (no WebGL, or a CSP that refuses MapLibre's worker)
 * still shows the cards.
 *
 * Colours, tier names and sizes are Mzizi's: the `--tier-*` pairs, spacing
 * and touch floors of `mzizi-tokens-globals` (the iframe cannot read an app's
 * stylesheet). Host theme variables win where the host supplies them.
 *
 * No place text is ever written as HTML (every value goes through
 * `textContent`) because place names and descriptions are community data.
 */

import { KWELI_SITE } from "./links";
import { MAPS_APPS } from "./place-context";

export const PLACES_APP_URI = "ui://kweli/places-map.html";
export const PLACES_APP_MIME = "text/html;profile=mcp-app";

/**
 * Noto Serif, which names are set in on Kweli's site too: phones don't come
 * with it. One weight of the Latin letters, 17 kB, shown when it arrives.
 * SIL Open Font License 1.1.
 */
export const NOTO_SERIF =
  "https://cdn.jsdelivr.net/npm/@fontsource/noto-serif@6.0.1/files/noto-serif-latin-600-normal.woff2";

export const NYUCHI_MAPS = "https://maps.nyuchi.com";

/**
 * MapLibre GL, pinned with its hashes. 5.x and not 6.x: 6 ships ES modules
 * only and starts its worker from its own URL, which a sandboxed iframe
 * refuses. 5.20 or later: older ones ignore the worker's messages when the
 * iframe has no origin of its own.
 */
export const MAPLIBRE = {
  origin: "https://cdn.jsdelivr.net",
  js: "https://cdn.jsdelivr.net/npm/maplibre-gl@5.24.2/dist/maplibre-gl.js",
  jsHash:
    "sha384-X6kbdejl82fAIaiA17OIV7LfhWyT6rQvwuUjE6h1+vcrMM+DMjVkzy6lgHDrNksF",
  css: "https://cdn.jsdelivr.net/npm/maplibre-gl@5.24.2/dist/maplibre-gl.css",
  cssHash:
    "sha384-uTttxo/aOKbdE5RlD/SPzSDoDmNvGlUYPjONi2MN/b7c9HPSvW07OIuyP7uL6jxK",
} as const;

/** Image hosts for photos and logos on a record: those the web app's CSP admits. */
const IMAGE_ORIGINS = [
  "https://*.public.blob.vercel-storage.com",
  "https://*.googleusercontent.com",
  "https://tdcpuzqyoodrdsxldgsh.supabase.co",
  "https://cdn.brandfetch.io",
];

/** Whether the card's CSP lets it load an image from this address. */
export function cardMayLoad(address: string): boolean {
  let origin: string;
  try {
    origin = new URL(address).origin;
  } catch {
    return false;
  }
  return IMAGE_ORIGINS.some((o) =>
    o.startsWith("https://*.")
      ? origin.startsWith("https://") && origin.endsWith(o.slice(9))
      : origin === o,
  );
}

/** Every external origin the view touches. Hosts build the iframe CSP from this. */
export const PLACES_APP_CSP = {
  resourceDomains: [
    MAPLIBRE.origin,
    NYUCHI_MAPS,
    ...IMAGE_ORIGINS,
    // Icons of the places' websites, through this worker (place-icon.ts).
    KWELI_SITE,
  ],
  // The map style, tiles, glyphs and sprites are fetched, not embedded.
  connectDomains: [NYUCHI_MAPS],
};

export const PLACES_APP_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Kweli places</title>
<link rel="preload" href="${NOTO_SERIF}" as="font" type="font/woff2" crossorigin />
<style>
  @font-face { font-family: "Kweli Serif"; font-weight: 600; font-display: swap; src: url("${NOTO_SERIF}") format("woff2");
    unicode-range: U+0-FF, U+131, U+152-153, U+2C6, U+2DA, U+2DC, U+2002, U+2009, U+2013-2014, U+2018-201A, U+201C-201E, U+2022, U+2026, U+20AC, U+2122; }
  :root {
    --serif: "Kweli Serif", "Noto Serif", Georgia, serif;
    --bg: var(--color-background-primary, #ffffff);
    --surface: var(--color-background-secondary, #f4f3f0);
    --fg: var(--color-text-primary, #141413);
    --muted: var(--color-text-secondary, #5f5e5a);
    --line: var(--color-border-primary, #e5e4e1);
    --brand: #004d40;
    --brand-fg: #ffffff;
    /* Mzizi --tier-*-container and --tier-*-on-container, tiers 1 to 4. */
    --t1: #f5e6d3; --t1-fg: #5d2906;
    --t2: #e3f2fd; --t2-fg: #002966;
    --t3: #fff8e1; --t3-fg: #3e2723;
    --t4: #f3e5f5; --t4-fg: #2e004d;
    --radius-card: 14px;
    --radius-inner: 7px;
    color-scheme: light;
  }
  :root[data-theme="dark"] {
    --bg: var(--color-background-primary, #1f1e1d);
    --surface: var(--color-background-secondary, #2a2927);
    --fg: var(--color-text-primary, #f5f4ef);
    --muted: var(--color-text-secondary, #b4b2a9);
    --line: var(--color-border-primary, #3a3936);
    --brand: #64ffda;
    --brand-fg: #00251a;
    --t1: #3e2817; --t1-fg: #f5e6d3;
    --t2: #001f3f; --t2-fg: #b3e5fc;
    --t3: #332200; --t3-fg: #ffecb3;
    --t4: #1a0033; --t4-fg: #e3c2e8;
    color-scheme: dark;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; background: var(--bg); color: var(--fg);
    font: 17px/1.5 var(--font-sans, "Noto Sans", system-ui, sans-serif); }
  .card { border: 1px solid var(--line); border-radius: var(--radius-card); overflow: hidden; background: var(--bg); }
  .head { display: flex; align-items: center; gap: 9px; min-height: 48px; padding-left: 14px; border-bottom: 1px solid var(--line); font-weight: 600; }
  .head span { flex: 1 1 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .head > svg { flex: none; color: var(--brand); }
  .larger { flex: none; display: grid; place-items: center; width: 48px; height: 47px; padding: 0; border: 0; background: none; color: var(--muted); cursor: pointer; }
  .larger[hidden], .larger span { display: none; }
  .larger.out { display: flex; align-items: center; gap: 5px; width: auto; padding: 0 14px; color: var(--brand); font: inherit; font-size: 15px; font-weight: 600; white-space: nowrap; }
  .larger.out[hidden] { display: none; }
  .larger.out span { display: inline; }
  /* Not "hidden", which only works on HTML: an SVG left in the flow takes an empty line. */
  .symbols { position: absolute; width: 0; height: 0; overflow: hidden; }
  .icon { width: 1em; height: 1em; flex: none; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
  /* The padding is the part of the map the cards leave open. */
  .stage { position: relative; padding-top: 140px; }
  .wide .stage { padding-top: 340px; }
  #map { position: absolute; inset: 0; z-index: 0; background: var(--surface); }
  #app.nomap .stage { padding-top: 0; }
  .nomap #map { display: none; }
  #map .maplibregl-ctrl-attrib { background: var(--bg); color: var(--muted); }
  #map .maplibregl-ctrl-attrib a { color: inherit; }
  #map .maplibregl-ctrl-top-left { max-width: calc(100% - 68px); }
  /* The library's own zoom buttons, as Kweli's maps draw them: two round ones in one pill.
     The pseudo-element makes the 45px that a finger needs. */
  #map .maplibregl-ctrl-group { display: grid; gap: 3px; margin: 9px 9px 0 0; padding: 3px; border: 1px solid var(--line);
    border-radius: 999px; background: var(--bg); color: var(--fg); box-shadow: none; }
  #map .maplibregl-ctrl-group button { position: relative; display: grid; place-items: center; width: 42px; height: 42px;
    border: 0; border-radius: 999px; background: none; color: inherit; box-shadow: none; }
  #map .maplibregl-ctrl-group button::after { content: ""; position: absolute; inset: -1.5px; }
  #map .maplibregl-ctrl-group button:not(:disabled):active { background: var(--surface); }
  #map .maplibregl-ctrl-group button:focus-visible { outline: 2px solid var(--brand); outline-offset: -2px; }
  #map .maplibregl-ctrl-icon { display: grid; place-items: center; background-image: none; font-size: 20px; }
  @media (hover: hover) { #map .maplibregl-ctrl-group button:not(:disabled):hover { background: var(--surface); } }
  @media (hover: hover) and (pointer: fine) { #map .maplibregl-ctrl-group button { width: 36px; height: 36px; } }
  .pin { display: grid; place-items: center; min-width: 32px; height: 32px; padding: 0 9px; border-radius: 999px;
    background: var(--bg); color: var(--fg); border: 2px solid var(--fg);
    font: 600 15px/1 inherit; font-family: inherit; box-shadow: 0 1px 4px rgba(0,0,0,.3); cursor: pointer; position: relative; }
  .pin::after { content: ""; position: absolute; inset: -9px; }
  .pin.on { background: var(--brand); color: var(--brand-fg); border-color: var(--brand); }
  /* No scroll snapping: on an iPhone it takes the speed out of a swipe (webkit.org/b/243582). */
  .row { position: relative; z-index: 1; display: flex; gap: 9px; overflow-x: auto; overscroll-behavior-x: contain;
    padding: 7px 14px 14px; scrollbar-width: thin; scrollbar-color: var(--muted) transparent; }
  /* With a mouse only the cards take clicks, so the map between them stays in reach. Never where
     a finger swipes: an iPhone doesn't scroll what has no pointer events (webkit.org/b/183870). */
  @media (hover: hover) and (pointer: fine) { .row { pointer-events: none; } }
  .nomap .row { padding-top: 14px; }
  .place { flex: 0 0 auto; width: min(310px, 84vw); padding: 14px; display: flex; flex-direction: column; gap: 7px; pointer-events: auto;
    border-radius: var(--radius-card); border: 1px solid var(--line); background: var(--bg); }
  .place:only-child { flex: 1 1 auto; max-width: 420px; }
  #app:not(.nomap) .place { box-shadow: 0 1px 4px rgba(0,0,0,.3); }
  .place.on, #app .place.on { border-color: var(--brand); box-shadow: 0 0 0 1px var(--brand); }
  .pick { width: 100%; min-height: 45px; display: block; padding: 0; border: 0; background: none; color: inherit;
    font: inherit; text-align: left; cursor: pointer; border-radius: var(--radius-inner); }
  .pick:focus-visible, .btn:focus-visible, .tap:focus-visible, .event:focus-visible, .pin:focus-visible, .fact:focus-visible { outline: 2px solid var(--brand); outline-offset: 2px; }
  .larger:focus-visible { outline: 2px solid var(--brand); outline-offset: -2px; }
  .top { display: flex; gap: 9px; align-items: flex-start; }
  .top .name { flex: 1 1 0; min-width: 0; }
  .num { flex: none; min-width: 22px; height: 22px; padding: 0 5px; border-radius: 999px; background: var(--surface); color: var(--fg);
    font-size: 14px; font-weight: 600; line-height: 22px; text-align: center; }
  .place.on .num { background: var(--brand); color: var(--brand-fg); }
  /* Icons are drawn for a light page, so they keep one in dark mode too. */
  .logo { flex: none; width: 22px; height: 22px; padding: 2px; border-radius: 5px; background: #ffffff; object-fit: contain; }
  .thumb { flex: none; width: 45px; height: 45px; border-radius: var(--radius-inner); background: var(--surface); object-fit: cover; }
  .more { margin-top: 3px; color: var(--muted); }
  .place.on .more { transform: rotate(180deg); }
  .name { font: 600 17px/1.3 var(--serif); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .meta { color: var(--muted); font-size: 14px; }
  .place .meta { margin-top: 2px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .foot { display: flex; align-items: center; justify-content: space-between; gap: 9px; margin-top: auto; }
  .taps { display: flex; gap: 9px; }
  .btn.site { position: relative; min-height: 36px; padding: 0 14px; }
  .btn.site::after { content: ""; position: absolute; inset: -5.5px 0; }
  /* Drawn at 36px; the pseudo-element makes the 45px that a finger needs. */
  .tap { position: relative; display: grid; place-items: center; width: 36px; height: 36px; border-radius: 999px;
    padding: 0; border: 1px solid var(--line); background: var(--bg); color: var(--fg); text-decoration: none; cursor: pointer; }
  .tap[aria-expanded="true"] { background: var(--brand); color: var(--brand-fg); border-color: var(--brand); }
  .tap::after { content: ""; position: absolute; inset: -5.5px; }
  .tier { display: flex; width: fit-content; align-items: center; gap: 5px; padding: 2px 9px; border-radius: 999px; white-space: nowrap;
    font-size: 14px; font-weight: 600; background: var(--surface); color: var(--fg); }
  .tier[data-t="1"] { background: var(--t1); color: var(--t1-fg); }
  .tier[data-t="2"] { background: var(--t2); color: var(--t2-fg); }
  .tier[data-t="3"] { background: var(--t3); color: var(--t3-fg); }
  .tier[data-t="4"] { background: var(--t4); color: var(--t4-fg); }
  .ways { border-top: 1px solid var(--line); padding: 14px; }
  .ways[hidden] { display: none; }
  .facts .ways { padding: 0; border: 0; }
  .ways h4 { margin: 0 0 9px; font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
  .apps { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 9px; }
  .apps .btn { justify-content: center; }
  .detail { border-top: 1px solid var(--line); padding: 14px; display: none; }
  .detail.open { display: block; }
  .full { margin-bottom: 7px; font: 600 17px/1.3 var(--serif); }
  .facts { margin-bottom: 14px; display: grid; gap: 7px; }
  .facts:empty { display: none; }
  .facts p { margin: 0; overflow-wrap: anywhere; }
  .fact { display: flex; align-items: center; gap: 9px; width: 100%; min-height: 45px; padding: 0 14px; border: 1px solid var(--line); border-radius: var(--radius-inner);
    background: var(--bg); color: inherit; font: inherit; text-align: left; text-decoration: none; cursor: pointer; }
  .fact span { flex: 1 1 0; min-width: 0; overflow-wrap: anywhere; }
  .fact > svg { color: var(--brand); }
  .fact[aria-expanded="true"] { border-color: var(--brand); }
  .detail h4 { margin: 0 0 7px; font-size: 15px; font-weight: 600; }
  .events { display: grid; gap: 7px; margin-bottom: 14px; }
  .event { display: block; padding: 9px 14px; min-height: 45px; border: 1px solid var(--line); border-radius: var(--radius-inner);
    color: inherit; text-decoration: none; overflow-wrap: anywhere; }
  .event b { display: block; font-weight: 600; }
  .actions { display: flex; flex-wrap: wrap; gap: 9px; }
  .actions:empty { display: none; }
  .btn { display: inline-flex; align-items: center; gap: 9px; min-height: 45px; padding: 0 17px; border-radius: 999px;
    border: 1px solid var(--line); background: var(--bg); color: var(--fg); font-weight: 600; font-size: 15px; text-decoration: none; cursor: pointer; }
  .btn.primary { background: var(--brand); color: var(--brand-fg); border-color: var(--brand); }
  .note { padding: 14px; border-top: 1px solid var(--line); overflow-wrap: anywhere; user-select: text; }
  .note .btn { display: flex; width: fit-content; margin-top: 9px; }
  .note[hidden] { display: none; }
  .empty { color: var(--muted); }
</style>
</head>
<body>
<svg class="symbols" aria-hidden="true">
  <symbol id="i-pin" viewBox="0 0 24 24"><path d="M12 22s7-6.2 7-12a7 7 0 1 0-14 0c0 5.8 7 12 7 12z"/><circle cx="12" cy="10" r="2.5"/></symbol>
  <symbol id="i-larger" viewBox="0 0 24 24"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></symbol>
  <symbol id="i-out" viewBox="0 0 24 24"><path d="M15 3h6v6M21 3l-10 10M18 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5"/></symbol>
  <symbol id="i-more" viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></symbol>
  <symbol id="i-plus" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></symbol>
  <symbol id="i-minus" viewBox="0 0 24 24"><path d="M5 12h14"/></symbol>
  <symbol id="i-route" viewBox="0 0 24 24"><path d="M3 11 22 2l-9 19-2-8-8-2z"/></symbol>
  <symbol id="i-phone" viewBox="0 0 24 24"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3 19.5 19.5 0 0 1-6-6 19.8 19.8 0 0 1-3-8.7A2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 1.9.7 2.8a2 2 0 0 1-.5 2.1L8.1 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.8.7a2 2 0 0 1 1.7 2z"/></symbol>
  <symbol id="i-mail" viewBox="0 0 24 24"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-10 6L2 7"/></symbol>
  <symbol id="i-web" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15 15 0 0 1 0 20 15 15 0 0 1 0-20z"/></symbol>
  <symbol id="i-tier-1" viewBox="0 0 24 24"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8"/></symbol>
  <symbol id="i-tier-3" viewBox="0 0 24 24"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></symbol>
  <symbol id="i-tier-4" viewBox="0 0 24 24"><circle cx="12" cy="8" r="6"/><path d="M15.5 12.9 17 22l-5-3-5 3 1.5-9.1"/></symbol>
</svg>
<div class="card" id="app">
  <div class="head">
    <svg class="icon" aria-hidden="true"><use href="#i-pin"/></svg>
    <span id="title">Searching Kweli places…</span>
    <button type="button" class="larger" id="larger" hidden><svg class="icon" aria-hidden="true"><use href="#i-larger"/></svg><span id="larger-says"></span></button>
  </div>
  <div class="stage">
    <div id="map" role="region" aria-label="Map of these places"></div>
    <div class="row" id="row" role="list"></div>
  </div>
  <div class="ways" id="ways" role="group" aria-labelledby="ways-to" hidden></div>
  <div class="detail" id="detail" role="region" aria-live="polite"></div>
  <div class="note" id="note" role="status" hidden></div>
</div>
<script>
(function () {
  "use strict";
  // Longer than this without an answer, and the person is told what else they can do.
  var PATIENCE = 3000, SITE = "${KWELI_SITE}/en/search";
  var nextId = 1, pending = {};
  var root = document.documentElement;
  var app = document.getElementById("app");
  var places = [], markers = {}, map = null, selected = null, theme = "light";
  var ready = false, told = null, mode = "inline", modes = [], insets = null;
  var platform = "", site = SITE;
  var calm = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  // Tier 2 is a checked phone or email, so it wears the phone, as Mzizi's badge does.
  var TIER_ICONS = { 1: "i-tier-1", 2: "i-phone", 3: "i-tier-3", 4: "i-tier-4" };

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
  function icon(id) {
    var ns = "http://www.w3.org/2000/svg";
    var s = document.createElementNS(ns, "svg"), u = document.createElementNS(ns, "use");
    s.setAttribute("class", "icon"); s.setAttribute("aria-hidden", "true");
    u.setAttribute("href", "#" + id); s.appendChild(u);
    return s;
  }

  // ---- what a place says about itself; an unknown part is left out ----

  function kind(p) {
    if (p.category) return p.category;
    var t = String(p.type || "").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
    return t.charAt(0).toUpperCase() + t.slice(1);
  }
  function kindLine(p) {
    var bits = [kind(p)];
    if (p.rating && p.rating.value)
      bits.push(Math.round(p.rating.value * 10) / 10 + " \\u2605" + (p.rating.count ? " (" + p.rating.count + ")" : ""));
    return bits.filter(Boolean).join(" \\u00b7 ");
  }
  function whereLine(p) {
    var where = [p.area, p.country].filter(function (x, i, all) { return x && all.indexOf(x) === i; }).join(", ");
    return p.areaDistanceKm ? where + " \\u00b7 " + p.areaDistanceKm + " km from the centre" : where;
  }
  function tierChip(p) {
    var t = Number(p.tier) || 0;
    // "Unverified" on a place that nobody runs here yet reads like a warning.
    var says = !t && p.unclaimed ? "Not claimed yet" : p.tierName || "Unverified";
    var chip = el("div", "tier");
    chip.setAttribute("data-t", String(t));
    if (TIER_ICONS[t]) chip.appendChild(icon(TIER_ICONS[t]));
    chip.appendChild(el("span", null, says));
    return chip;
  }

  // Dates read as at the place itself. A start with no confirmed time is only a date.
  function when(e) {
    var o = { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" };
    if (e.timeConfirmed) { o.hour = "2-digit"; o.minute = "2-digit"; o.timeZone = e.timezone || "UTC"; }
    if (new Date(e.start).getUTCFullYear() !== new Date().getFullYear()) o.year = "numeric";
    try { return new Date(e.start).toLocaleString(undefined, o); }
    catch (err) { return String(e.start).slice(0, 10); }
  }
  function eventLine(e) {
    var by = e.organizer && e.organizer.name;
    // "EventPostponed" reads as "Postponed".
    var change = String(e.status || "").replace(/^Event/, "").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
    return [change && change.charAt(0).toUpperCase() + change.slice(1), when(e), by && "by " + by].filter(Boolean).join(" \\u00b7 ");
  }
  // An organisation with the place's own name was made along with the place, so it says nothing.
  function runBy(p) {
    var o = p.organization;
    if (!o || o.name.trim().toLowerCase() === String(p.name).trim().toLowerCase()) return null;
    return "Run by " + o.name + (o.tier ? " \\u00b7 " + o.tierName : "");
  }
  function addEvents(parent, events) {
    if (!events || !events.length) return;
    var box = el("div", "events");
    box.appendChild(el("h4", null, "Coming up here"));
    events.forEach(function (e) {
      var a = opens(el("a", "event"), web(e.url));
      a.appendChild(el("b", null, e.name));
      a.appendChild(el("span", "meta", eventLine(e)));
      box.appendChild(a);
    });
    parent.appendChild(box);
  }

  // ---- links: the host opens them, because the iframe may not ----

  function say(text, copy) {
    var n = document.getElementById("note");
    n.textContent = text || ""; n.hidden = !text;
    if (!copy) return;
    var b = el("button", "btn", "Copy"); b.type = "button";
    b.onclick = function () { copied(copy, function (ok) { b.textContent = ok ? "Copied" : "Hold your finger on it to copy it"; }); };
    n.appendChild(b);
  }
  // Not every app lets a card use the clipboard, so the older way is tried as well.
  function copied(text, then) {
    function older() {
      var t = el("textarea"), ok = false;
      t.value = text; t.readOnly = true; t.style.position = "fixed"; t.style.opacity = "0";
      document.body.appendChild(t); t.select(); t.setSelectionRange(0, text.length);
      try { ok = document.execCommand("copy"); } catch (e) { /* refused */ }
      t.remove(); then(ok);
    }
    if (!navigator.clipboard || !navigator.clipboard.writeText) return older();
    navigator.clipboard.writeText(text).then(function () { then(true); }, older);
  }
  function link(label, iconId, url, cls) {
    var a = el("a", "btn" + (cls ? " " + cls : ""));
    if (iconId) a.appendChild(icon(iconId));
    a.appendChild(el("span", null, label));
    return opens(a, url);
  }
  /** An icon on its own: its label is read out, and shown on hover. */
  function tap(label, iconId, url) {
    var a = el("a", "tap");
    a.setAttribute("aria-label", label); a.title = label;
    a.appendChild(icon(iconId));
    return opens(a, url);
  }
  function opens(a, url) {
    if (!url) return a;
    a.href = url; a.target = "_blank"; a.rel = "noopener noreferrer";
    a.onclick = function (ev) { ev.preventDefault(); go(url); };
    return a;
  }
  function go(url) {
    var direct = /^(tel|mailto):/.exec(url), waited = false, wait;
    say("");
    if (direct) {
      // An app can say yes to these and still do nothing, so what to do then is there from the start.
      var it = decodeURIComponent(url.slice(direct[0].length));
      say((direct[1] === "tel" ? "If no call starts, the number is " : "If no email opens, the address is ") + it, it);
      request("ui/open-link", { url: url }).catch(function () { /* said above */ });
      return;
    }
    // An app can take the request and never answer, or ask the person first.
    wait = setTimeout(function () { waited = true; say("If nothing opened, you can copy the link: " + url, url); }, PATIENCE);
    function refused() {
      clearTimeout(wait);
      say("This app didn\\u2019t open the link. You can copy it: " + url, url);
    }
    request("ui/open-link", { url: url }).then(function (r) {
      if (r && r.isError) return refused();
      clearTimeout(wait);
      if (waited) say("");
    }, refused);
  }
  function web(url) { return /^https?:\\/\\//i.test(String(url || "")) ? String(url) : null; }
  function telOf(phone) { return String(phone || "").replace(/[^+0-9]/g, ""); }
  function addTaps(parent, p) {
    var tel = telOf(p.phone);
    if (tel) parent.appendChild(tap("Call " + p.name + " on " + p.phone, "i-phone", "tel:" + tel));
    if (p.lat == null || p.lng == null) return;
    var to = "Directions to " + p.name;
    var b = el("button", "tap way"); b.type = "button";
    b.setAttribute("aria-label", to); b.title = to;
    b.appendChild(icon("i-route"));
    asksWay(b, to, p);
    parent.appendChild(b);
  }
  function asksWay(b, to, p, under) {
    b.setAttribute("aria-expanded", "false"); b.setAttribute("aria-controls", "ways");
    b.onclick = function () { if (b === asked) closeWays(); else openWays(b, to, p, under); };
  }

  // ---- directions: the person picks the maps app, underneath the cards ----

  var MAPS_APPS = ${JSON.stringify(MAPS_APPS)};
  var asked = null, ways = document.getElementById("ways");
  function closeWays() {
    if (asked) asked.setAttribute("aria-expanded", "false");
    asked = null;
    ways.hidden = true;
    app.insertBefore(ways, document.getElementById("detail"));
  }
  // Under the cards, or right under the button when that is among the details.
  function openWays(button, to, p, under) {
    closeWays(); say("");
    asked = button;
    button.setAttribute("aria-expanded", "true");
    var apps = el("div", "apps");
    if (under) button.parentNode.insertBefore(ways, button.nextSibling);
    ways.textContent = "";
    var title = el("h4", null, to); title.id = "ways-to";
    ways.appendChild(title);
    MAPS_APPS.forEach(function (m) {
      apps.appendChild(link(m.name, null, m.url.replace("{at}", p.lat + "," + p.lng)
        .replace("{name}", function () { return encodeURIComponent(p.name); })));
    });
    ways.appendChild(apps);
    ways.hidden = false;
    apps.firstChild.focus({ preventScroll: true });
  }
  document.addEventListener("keydown", function (ev) {
    if (ev.key !== "Escape" || !asked) return;
    var button = asked;
    closeWays(); button.focus();
  });

  // ---- cards and details ----

  function card(p, i) {
    var c = el("div", "place"); c.setAttribute("role", "listitem"); c.setAttribute("data-id", p.id);
    var pick = el("button", "pick"); pick.type = "button";
    pick.setAttribute("aria-expanded", "false"); pick.setAttribute("aria-controls", "detail");
    var number = el("span", "num", String(i + 1));
    number.setAttribute("aria-hidden", "true");
    var top = el("div", "top");
    top.appendChild(number);
    if (web(p.icon)) {
      // Its room is kept from the start, so the card doesn't move when it arrives.
      var logo = el("img", "logo");
      logo.alt = ""; logo.decoding = "async"; logo.referrerPolicy = "no-referrer";
      logo.onerror = function () { logo.remove(); };
      logo.src = p.icon;
      top.appendChild(logo);
    }
    top.appendChild(el("div", "name", p.name));
    if (web(p.image)) {
      var img = el("img", "thumb");
      img.alt = ""; img.loading = "lazy"; img.src = p.image;
      img.onerror = function () { img.remove(); };
      top.appendChild(img);
    }
    var more = icon("i-more");
    more.setAttribute("class", "icon more");
    top.appendChild(more);
    pick.appendChild(top);
    var about = [kindLine(p), whereLine(p)].filter(Boolean).join(" \\u00b7 ");
    if (about) pick.appendChild(el("div", "meta", about));
    var next = p.events && p.events[0];
    if (next) pick.appendChild(el("div", "meta", "Next: " + next.name + ", " + when(next)));
    pick.onclick = function () { if (selected === p.id) close(); else select(p.id, true); };
    c.appendChild(pick);
    c.appendChild(tierChip(p));
    var foot = el("div", "foot"), taps = el("div", "taps");
    if (web(p.url)) {
      var site = link("Open in Kweli", null, p.url, "primary site");
      site.setAttribute("aria-label", "Open in Kweli: " + p.name);
      foot.appendChild(site);
    }
    addTaps(taps, p);
    foot.appendChild(taps);
    c.appendChild(foot);
    return c;
  }

  function mark(id) {
    selected = id;
    say(""); closeWays();
    Array.prototype.forEach.call(document.querySelectorAll(".place"), function (c) {
      var on = c.getAttribute("data-id") === id;
      c.classList.toggle("on", on);
      c.firstChild.setAttribute("aria-expanded", String(on));
      if (on) c.scrollIntoView({ behavior: calm ? "auto" : "smooth", inline: "center", block: "nearest" });
    });
    Object.keys(markers).forEach(function (k) {
      var holder = markers[k].getElement();
      holder.firstChild.classList.toggle("on", k === id);
      holder.style.zIndex = k === id ? "1" : "";
    });
  }
  function close() {
    mark(null);
    document.getElementById("detail").classList.remove("open");
  }
  function select(id, pan) {
    mark(id);
    var p = places.filter(function (x) { return x.id === id; })[0];
    if (!p) return;
    // Centre it in the open part of the map, above the cards.
    if (pan && map && p.lat != null)
      map.easeTo({ center: [p.lng, p.lat], offset: [0, -cardsHeight() / 2], duration: calm ? 0 : 300 });
    showDetail(p);
  }

  // ---- swiping: with a place open, the one swiped to opens in its stead ----

  var row = document.getElementById("row"), swiped = false, held = false, still;
  function settle() { clearTimeout(still); still = setTimeout(follow, 100); }
  function follow() {
    if (held || !swiped) return;
    swiped = false;
    if (!selected) return;
    var view = row.getBoundingClientRect(), best = null, least = Infinity;
    for (var i = 0; i < row.children.length; i++) {
      var c = row.children[i], r = c.getBoundingClientRect(), id = c.getAttribute("data-id");
      // Where several fit side by side, the open one stays open while it can be seen.
      if (id === selected && r.left >= view.left - 1 && r.right <= view.right + 1) return;
      var off = Math.abs(r.left + r.right - view.left - view.right);
      if (off < least) { least = off; best = id; }
    }
    if (best && best !== selected) select(best, true);
  }
  row.addEventListener("touchstart", function () { held = true; }, { passive: true });
  ["touchend", "touchcancel"].forEach(function (end) {
    row.addEventListener(end, function () { held = false; settle(); }, { passive: true });
  });
  // Moving to a card that was tapped, here or on the map, scrolls the row too, and that is no swipe.
  row.addEventListener("touchmove", function () { swiped = true; }, { passive: true });
  row.addEventListener("scroll", settle, { passive: true });

  // Most places have a code and no street, and few people read codes, so what they know comes first.
  function whereabouts(s, p) {
    var a = s.address || {};
    var street = a.streetAddress || [a.houseNumber, a.street].filter(Boolean).join(" ");
    var town = a.city || a.addressLocality;
    return street ? "Address: " + [street, town].filter(Boolean).join(", ") : whereLine(p) ? "Area: " + whereLine(p) : "";
  }
  function fact(tag, iconId, text) {
    var n = el(tag, "fact");
    if (tag === "button") n.type = "button";
    n.appendChild(icon(iconId)); n.appendChild(el("span", null, text));
    return n;
  }
  function addContacts(parent, s, p) {
    if (s.plusCode) {
      if (p.lat == null || p.lng == null) parent.appendChild(el("p", null, "Plus Code: " + s.plusCode));
      else {
        var code = fact("button", "i-route", "Plus Code: " + s.plusCode);
        asksWay(code, "Directions to " + p.name, p, true);
        parent.appendChild(code);
      }
    }
    if (telOf(s.phone)) parent.appendChild(opens(fact("a", "i-phone", "Phone: " + s.phone), "tel:" + telOf(s.phone)));
    if (/^[^\\s@]+@[^\\s@]+$/.test(s.email || ""))
      parent.appendChild(opens(fact("a", "i-mail", "Email: " + s.email), "mailto:" + encodeURIComponent(s.email).replace("%40", "@")));
  }
  function showDetail(p) {
    var d = document.getElementById("detail");
    d.textContent = "";
    d.classList.add("open");
    d.setAttribute("aria-label", "More about " + p.name);
    // A long name is cut on its card, so it is given in full here.
    var name = document.querySelector(".place.on .name");
    if (name && name.scrollHeight > name.clientHeight + 1) d.appendChild(el("div", "full", p.name));
    var facts = el("div", "facts", "Loading details\\u2026");
    d.appendChild(facts);
    var on = el("div");
    d.appendChild(on);
    var actions = el("div", "actions");
    d.appendChild(actions);
    function drawActions(full) {
      actions.textContent = "";
      if (web(full.website)) {
        var w = link("Website", "i-web", web(full.website));
        w.setAttribute("aria-label", "Website of " + full.name);
        actions.appendChild(w);
      }
    }
    drawActions(p);
    addEvents(on, p.events);

    request("tools/call", { name: "kweli_get_place", arguments: { id: p.id } }).then(function (res) {
      if (selected !== p.id) return;
      facts.textContent = "";
      var s = res && res.structuredContent;
      if (!s) return;
      if (s.description) facts.appendChild(el("p", null, s.description));
      if (runBy(s)) facts.appendChild(el("p", null, runBy(s)));
      var at = whereabouts(s, p);
      if (at) facts.appendChild(el("p", null, at));
      addContacts(facts, s, p);
      on.textContent = "";
      addEvents(on, s.events);
      drawActions({ name: p.name, website: s.website });
    }).catch(function () { if (selected === p.id) facts.textContent = ""; });
  }

  // ---- the map ----

  function hideMap() {
    app.classList.add("nomap");
    if (map) { try { map.remove(); } catch (e) { /* already gone */ } }
    map = null; markers = {};
  }
  function cardsHeight() { return document.getElementById("row").offsetHeight; }
  function styleUrl() { return "${NYUCHI_MAPS}/v1/styles/" + theme + ".json"; }
  function loadMapLibre(then) {
    var css = el("link"); css.rel = "stylesheet"; css.href = "${MAPLIBRE.css}";
    css.integrity = "${MAPLIBRE.cssHash}"; css.crossOrigin = "anonymous";
    var js = el("script"); js.src = "${MAPLIBRE.js}";
    js.integrity = "${MAPLIBRE.jsHash}"; js.crossOrigin = "anonymous";
    js.onload = then; js.onerror = hideMap;
    document.head.appendChild(css); document.head.appendChild(js);
  }
  function drawMap(geo) {
    var gl = window.maplibregl, bounds = new gl.LngLatBounds();
    geo.forEach(function (p) { bounds.extend([p.lng, p.lat]); });
    try {
      map = new gl.Map({
        container: "map", style: styleUrl(), attributionControl: false,
        // One watcher of sizes, at the end of this script, or the two set each other off.
        trackResize: false,
        // Clear of the credit above, the zoom buttons on the right and the cards below.
        bounds: bounds, fitBoundsOptions: { padding: { top: 40, right: 77, bottom: cardsHeight() + 22, left: 27 }, maxZoom: 15 }
      });
    } catch (e) { hideMap(); return; }
    map.addControl(new gl.NavigationControl({ showCompass: false }), "top-right");
    // Mzizi's icons in the library's buttons, which keep their names and stop at the last zoom.
    [["in", "i-plus"], ["out", "i-minus"]].forEach(function (z) {
      var at = document.querySelector("#map .maplibregl-ctrl-zoom-" + z[0] + " .maplibregl-ctrl-icon");
      if (at) at.replaceChildren(icon(z[1]));
    });
    map.addControl(new gl.AttributionControl({ compact: false }), "top-left");
    var slow = setTimeout(hideMap, 30000);
    map.on("load", function () { clearTimeout(slow); });
    geo.forEach(function (p) {
      var n = places.indexOf(p) + 1;
      var pin = el("button", "pin", String(n)); pin.type = "button";
      pin.title = p.name; pin.setAttribute("aria-label", n + ". " + p.name);
      pin.onclick = function () { select(p.id, false); };
      // MapLibre positions the outer element, so the pin keeps its own styles.
      var holder = el("div"); holder.appendChild(pin);
      markers[p.id] = new gl.Marker({ element: holder, anchor: "center" }).setLngLat([p.lng, p.lat]).addTo(map);
    });
    if (selected) select(selected, true);
  }
  // The map library writes its credits' links itself, and one of them would load over the card.
  document.getElementById("map").addEventListener("click", function (ev) {
    var a = ev.target.closest && ev.target.closest("a[href]");
    if (a) { ev.preventDefault(); go(a.href); }
  });
  // A host whose CSP refuses blob workers would leave the map blank.
  document.addEventListener("securitypolicyviolation", function (ev) {
    if (String(ev.blockedURI).indexOf("blob") === 0) hideMap();
  });

  // An app that doesn't name its platform is a phone when a finger is all it has.
  function onPhone() {
    return platform === "mobile" ||
      (platform !== "desktop" && !!window.matchMedia && window.matchMedia("(pointer: coarse)").matches);
  }
  function opensSite() { return onPhone() || modes.indexOf("fullscreen") < 0; }
  // Only ever from a tap: hosts turn down a view that asks by itself.
  var larger = document.getElementById("larger");
  larger.onclick = function () {
    if (opensSite()) return go(site);
    var done = false;
    function instead() { if (!done) { done = true; go(site); } }
    say("");
    setTimeout(instead, PATIENCE);
    request("ui/request-display-mode", { mode: "fullscreen" })
      .then(function (r) { if (r && r.mode === "fullscreen") done = true; else instead(); }, instead);
  };

  // One place has its own "Open in Kweli" on its card, and that is all there is to see.
  function nameLarger() {
    var out = opensSite();
    var says = !out ? "Open full screen" : places.length ? "See all in Kweli" : "Open in Kweli";
    larger.hidden = mode === "fullscreen" || (out && places.length === 1);
    larger.classList.toggle("out", out);
    larger.querySelector("use").setAttribute("href", out ? "#i-out" : "#i-larger");
    document.getElementById("larger-says").textContent = says === "See all in Kweli" ? "See all" : says;
    larger.setAttribute("aria-label", says); larger.title = says;
  }

  // In full screen the host lays its own controls over the view.
  function applyLayout(ctx) {
    if (!ctx) ctx = {};
    if (ctx.availableDisplayModes) modes = ctx.availableDisplayModes;
    // A host that moves the view measures it afresh.
    if (ctx.displayMode && ctx.displayMode !== mode) { mode = ctx.displayMode; told = null; }
    if (ctx.safeAreaInsets) insets = ctx.safeAreaInsets;
    var clear = mode === "fullscreen" && insets;
    root.classList.toggle("wide", mode === "fullscreen");
    if (ctx.platform) platform = ctx.platform;
    nameLarger();
    ["top", "right", "bottom", "left"].forEach(function (side) {
      document.body.style.setProperty("padding-" + side, (clear && Number(insets[side]) || 0) + "px");
    });
    tellSize();
  }

  // The host gives the view the height it asks for and cuts off the rest, so
  // this is the height of the whole page, not of the card alone.
  function tellSize() {
    if (!ready) return;
    var r = document.body.getBoundingClientRect();
    var size = { width: Math.ceil(r.width), height: Math.ceil(r.height) };
    if (told && told.width === size.width && told.height === size.height) return;
    told = size;
    notify("ui/notifications/size-changed", size);
  }

  // The host waits for these answers: without the first it can't move or close the view.
  function answer(m) {
    if (m.method === "ui/resource-teardown" || m.method === "ping") post({ jsonrpc: "2.0", id: m.id, result: {} });
    else post({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
  }

  function applyTheme(ctx) {
    if (!ctx) return;
    if (ctx.theme) {
      root.setAttribute("data-theme", ctx.theme);
      var next = ctx.theme === "dark" ? "dark" : "light";
      if (next !== theme) { theme = next; if (map) map.setStyle(styleUrl()); }
    }
    var vars = ctx.styles && ctx.styles.variables;
    if (vars) Object.keys(vars).forEach(function (k) { if (vars[k]) root.style.setProperty(k, vars[k]); });
  }

  function render(data) {
    places = (data && data.places) || [];
    // The same search there: Kweli's own reads "pharmacy in Harare".
    var words = data ? [data.query, data.city].filter(Boolean).join(" in ") : "";
    site = places.length === 1 && web(places[0].url) || SITE + (words ? "?q=" + encodeURIComponent(words) : "");
    nameLarger();
    hideMap(); selected = null; closeWays();
    document.getElementById("detail").classList.remove("open");
    var title = "Places";
    if (data && data.query && data.city) title = "\\u201c" + data.query + "\\u201d in " + data.city;
    else if (data && data.city) title = "Places in " + data.city;
    else if (data && data.query) title = "Places matching \\u201c" + data.query + "\\u201d";
    document.getElementById("title").textContent = title;

    var row = document.getElementById("row");
    row.textContent = "";
    if (!places.length) {
      row.appendChild(el("div", "empty", "No places matched that search yet."));
      return;
    }
    places.forEach(function (p, i) { row.appendChild(card(p, i)); });
    if (places.length === 1) select(places[0].id, false);

    var geo = places.filter(function (p) { return p.lat != null && p.lng != null; });
    if (!geo.length) return;
    app.classList.remove("nomap");
    var shown = places;
    function draw() { if (places === shown) drawMap(geo); }
    if (window.maplibregl) draw(); else loadMapLibre(draw);
  }

  window.addEventListener("message", function (ev) {
    var m = ev.data;
    if (!m || m.jsonrpc !== "2.0") return;
    if (m.id != null && pending[m.id] && !m.method) {
      var p = pending[m.id]; delete pending[m.id];
      if (m.error) p.reject(m.error); else p.resolve(m.result);
      return;
    }
    if (m.id != null) {
      if (m.method) answer(m);
      return;
    }
    if (m.method === "ui/notifications/tool-input") {
      var a = (m.params && m.params.arguments) || {};
      if (a.city || a.query) document.getElementById("title").textContent =
        "Searching " + (a.query ? "\\u201c" + a.query + "\\u201d " : "places ") + (a.city ? "in " + a.city : "") + "\\u2026";
    } else if (m.method === "ui/notifications/tool-result") {
      render(m.params && m.params.structuredContent);
    } else if (m.method === "ui/notifications/host-context-changed") {
      applyTheme(m.params);
      applyLayout(m.params);
    }
  });

  if (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) applyTheme({ theme: "dark" });

  function start(ctx) {
    applyTheme(ctx);
    notify("ui/notifications/initialized");
    ready = true;
    applyLayout(ctx);
    tellSize();
  }
  request("ui/initialize", {
    protocolVersion: "2026-01-26",
    appInfo: { name: "Kweli places", version: "2.6.0" },
    appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] }
  }).then(function (res) { start(res && res.hostContext); }, function () { start(null); });

  // The map is resized in the next frame: a change of layout from inside the watcher is a loop,
  // which the browser reports as an error (seen in WebKit when the card opens).
  if (window.ResizeObserver) new ResizeObserver(function () {
    tellSize();
    requestAnimationFrame(function () { if (map) map.resize(); });
  }).observe(document.body);
})();
</script>
</body>
</html>
`;
