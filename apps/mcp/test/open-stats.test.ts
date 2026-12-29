// Kweli in numbers: what kweli_get_open_stats counts, and the card it is
// drawn with.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { MongoClient } from "mongodb";
import { openStats } from "../src/open-stats";
import { clearPlaceContextCache } from "../src/place-context";
import { NOTO_SERIF } from "../src/places-app";
import { STATS_APP_CSP, STATS_APP_HTML, STATS_APP_URI } from "../src/stats-app";

const SHOWN = { isActive: { $ne: false } };

function fake(
  data: Record<string, unknown[]>,
  asked: Record<string, unknown[]> = {},
): MongoClient {
  return {
    db: () => ({
      collection: (name: string) => ({
        aggregate: (pipeline: unknown[]) => {
          asked[name] = pipeline;
          return { toArray: async () => data[name] ?? [] };
        },
        find: () => ({
          toArray: async () => {
            if (!data[name]) throw new Error("no areas");
            return data[name];
          },
        }),
      }),
    }),
  } as unknown as MongoClient;
}

const group = (
  country: string | null,
  city: string | null,
  tier: number,
  count: number,
) => ({ _id: { country, city, tier }, count });

const DATA = {
  places: [
    group("tz", "Dar es Salaam", 0, 7),
    group("tz", "Dar es salaam", 0, 4),
    group("tz", " Dar es Salaam ", 1, 1),
    group("zw", "Harare", 0, 9),
    group("zw", null, 0, 20),
    group("zw", "", 2, 1),
    group("ng", "Harare", 0, 2),
    group(null, null, 0, 3),
  ],
  entities: [
    { _id: 0, count: 1200 },
    { _id: 1, count: 19 },
  ],
  placesGeo: [
    { _id: "tz", name: "Tanzania" },
    { _id: "zw", name: "Zimbabwe" },
    { _id: "ng", name: "Nigeria" },
  ],
};

afterEach(() => {
  clearPlaceContextCache();
  vi.restoreAllMocks();
});

describe("kweli_get_open_stats", () => {
  it("counts only what people can find, places and organizations alike", async () => {
    const asked: Record<string, unknown[]> = {};
    await openStats(fake(DATA, asked), SHOWN, 1000);
    expect(asked.places![0]).toEqual({ $match: SHOWN });
    expect(asked.entities![0]).toEqual({ $match: SHOWN });
  });

  it("adds up, with every total equal to the sum of its parts", async () => {
    const s = await openStats(fake(DATA), SHOWN, 1000);
    expect(s.totalPlaces).toBe(47);
    expect(s.totalOrganizations).toBe(1219);
    expect(s.totalCountries).toBe(3);
    expect(s.placesByTier).toEqual([
      { tier: 0, count: 45 },
      { tier: 1, count: 1 },
      { tier: 2, count: 1 },
    ]);
    expect(s.byCountry.reduce((n, r) => n + r.count, 0)).toBe(47);
    expect(s.figures.map((f) => [f.label, f.value])).toEqual([
      ["Places", 47],
      ["Countries", 3],
      ["Organizations", 1219],
      ["Verified", 21],
    ]);
    expect(s.figures[3]!.note).toBe("2 places and 19 organizations");
  });

  it("names the countries, and ranks only those it can name", async () => {
    const s = await openStats(fake(DATA), SHOWN, 1000);
    expect(s.byCountry[0]).toEqual({
      countryId: "zw",
      country: "Zimbabwe",
      count: 30,
    });
    expect(s.rankings[0]!.rows).toEqual([
      { name: "Zimbabwe", count: 30 },
      { name: "Tanzania", count: 12 },
      { name: "Nigeria", count: 2 },
    ]);
  });

  it("counts a city once however it is spelt, and says how many places name none", async () => {
    const s = await openStats(fake(DATA), SHOWN, 1000);
    expect(s.topCities).toEqual([
      { city: "Dar es Salaam", count: 12 },
      { city: "Harare", count: 9 },
      { city: "Harare", count: 2 },
    ]);
    expect(s.placesWithoutCity).toBe(24);
  });

  it("still counts when the names of the countries can't be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { placesGeo: _, ...rest } = DATA;
    const s = await openStats(fake(rest), SHOWN, 1000);
    expect(s.totalPlaces).toBe(47);
    expect(s.byCountry[0]).toMatchObject({ countryId: "zw", country: null });
    expect(s.rankings[0]!.rows).toEqual([]);
  });
});

describe("Kweli in numbers card", () => {
  it("is an MCP App resource whose script parses", () => {
    expect(STATS_APP_URI).toBe("ui://kweli/stats.html");
    const parts = STATS_APP_HTML.split("<script>");
    expect(parts).toHaveLength(2);
    expect(() => new Function(parts[1]!.split("</script>")[0]!)).not.toThrow();
  });

  it("loads only its font, from an origin in its CSP", () => {
    expect(STATS_APP_CSP.resourceDomains).toEqual([new URL(NOTO_SERIF).origin]);
    expect(STATS_APP_HTML).not.toMatch(/innerHTML|<script [^>]*src=/);
  });
});
