import { describe, expect, it } from "vitest";
import { VERIFICATION_TIERS } from "@kweli-mcp/mongo";
import { MAPS_APPS } from "../src/place-context";
import {
  MAPLIBRE,
  NYUCHI_MAPS,
  NOTO_SERIF,
  PLACES_APP_CSP,
  PLACES_APP_HTML,
  PLACES_APP_MIME,
  PLACES_APP_URI,
} from "../src/places-app";

// The places map MCP App view that hosts render for search_places results.

describe("places map view", () => {
  it("is an MCP App resource", () => {
    expect(PLACES_APP_URI.startsWith("ui://")).toBe(true);
    expect(PLACES_APP_MIME).toBe("text/html;profile=mcp-app");
    expect(PLACES_APP_HTML).toContain("<!doctype html>");
    expect(PLACES_APP_HTML).toContain("ui/initialize");
  });

  it("draws Nyuchi Maps, not Leaflet or the OpenStreetMap tile servers", () => {
    expect(PLACES_APP_HTML).toContain(`${NYUCHI_MAPS}/v1/styles/`);
    const all = PLACES_APP_HTML + JSON.stringify(PLACES_APP_CSP);
    expect(all).not.toMatch(/leaflet|tile\.openstreetmap/i);
  });

  it("declares the origins of the map and its library in its CSP", () => {
    expect(PLACES_APP_CSP.connectDomains).toContain(NYUCHI_MAPS);
    expect(PLACES_APP_CSP.resourceDomains).toContain(NYUCHI_MAPS);
    expect(PLACES_APP_CSP.resourceDomains).toContain(MAPLIBRE.origin);
    for (const url of [MAPLIBRE.js, MAPLIBRE.css]) {
      expect(new URL(url).origin).toBe(MAPLIBRE.origin);
      expect(url).toMatch(/maplibre-gl@\d+\.\d+\.\d+\//);
      expect(PLACES_APP_HTML).toContain(url);
    }
    for (const hash of [MAPLIBRE.jsHash, MAPLIBRE.cssHash])
      expect(PLACES_APP_HTML).toContain(hash);
  });

  it("loads the font of the names from an origin in its CSP, by version", () => {
    expect(PLACES_APP_CSP.resourceDomains).toContain(
      new URL(NOTO_SERIF).origin,
    );
    expect(NOTO_SERIF).toMatch(/noto-serif@\d+\.\d+\.\d+\//);
    expect(PLACES_APP_HTML).toContain(`src: url("${NOTO_SERIF}")`);
  });

  it("has one watcher of sizes, which measures and changes nothing until the next frame", () => {
    expect(PLACES_APP_HTML).toContain("trackResize: false");
    expect(PLACES_APP_HTML.match(/new ResizeObserver/g)).toHaveLength(1);
    expect(PLACES_APP_HTML).toMatch(
      /new ResizeObserver\(function \(\) \{\s+requestAnimationFrame\(function \(\) \{ tellSize\(\); if \(map\) map\.resize\(\); \}\);\s+\}\)/,
    );
  });

  it("has a script that parses", () => {
    const parts = PLACES_APP_HTML.split("<script>");
    expect(parts).toHaveLength(2);
    const [script, ...rest] = parts[1]!.split("</script>");
    expect(rest).toHaveLength(1);
    expect(() => new Function(script!)).not.toThrow();
  });

  it("styles every tier above 0 in light and dark", () => {
    for (const tier of Object.keys(VERIFICATION_TIERS).map(Number)) {
      if (tier === 0) continue;
      expect(PLACES_APP_HTML).toContain(`.tier[data-t="${tier}"]`);
      expect(PLACES_APP_HTML.split(`--t${tier}-fg: #`)).toHaveLength(3);
    }
  });

  it("lays the cards over the map and the details underneath", () => {
    const at = (part: string) => PLACES_APP_HTML.indexOf(part);
    const stage = PLACES_APP_HTML.slice(
      at('<div class="stage">'),
      at('<div class="detail"'),
    );
    expect(stage).toContain('id="map"');
    expect(stage).toContain('id="row"');
    // The credit and the pins stay clear of the cards.
    expect(PLACES_APP_HTML).toContain(
      'new gl.AttributionControl({ compact: false }), "top-left"',
    );
    expect(PLACES_APP_HTML).toContain("bottom: cardsHeight() + ");
  });

  it("names who runs a place and lists its events", () => {
    for (const part of ["Run by ", "Coming up here", "p.events", "s.events"])
      expect(PLACES_APP_HTML).toContain(part);
  });

  it("offers directions in the maps app the person picks", () => {
    for (const m of MAPS_APPS) expect(PLACES_APP_HTML).toContain(m.url);
    // Underneath the cards, so the card itself stays as short as it was.
    const at = (part: string) => PLACES_APP_HTML.indexOf(part);
    expect(at('id="row"')).toBeLessThan(at('id="ways"'));
    expect(at('id="ways"')).toBeLessThan(at('id="detail"'));
  });

  it("lets a finger scroll the row of cards on an iPhone", () => {
    // Scrolling there is not something the browsers in e2e/ do as an iPhone does.
    const styles = PLACES_APP_HTML.replace(/@media[^{]*\{.*\}\s*\}/g, "");
    expect(styles).toMatch(/\.row \{[^}]*overflow-x: auto/);
    expect(styles).not.toMatch(/\.row \{[^}]*pointer-events/);
    expect(styles).not.toContain("scroll-snap");
  });

  it("shows a place's icon, and drops it when it does not load", () => {
    expect(PLACES_APP_HTML).toContain("logo.src = p.icon");
    expect(PLACES_APP_HTML).toContain(
      "logo.onerror = function () { logo.remove(); }",
    );
  });

  it("keeps its icon symbols out of the page's flow", () => {
    // `hidden` does nothing on an SVG: it took a line above the card, and the
    // host cut that much off the bottom. e2e/ checks this in real browsers.
    expect(PLACES_APP_HTML).not.toMatch(/<svg[^>]*\shidden/);
  });

  it("answers the host before it is moved or closed", () => {
    expect(PLACES_APP_HTML).toContain("ui/resource-teardown");
  });

  it("never writes community text as HTML", () => {
    expect(PLACES_APP_HTML).not.toContain("innerHTML");
  });
});
