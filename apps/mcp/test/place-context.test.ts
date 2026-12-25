import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MongoClient } from "mongodb";
import {
  clearPlaceContextCache,
  directionsUrl,
  MAPS_APPS,
  placeContexts,
  type PlaceRef,
} from "../src/place-context";

const point = (lng: number, lat: number) => ({ coordinates: [lng, lat] });

const DATA: Record<string, { _id: string; [key: string]: unknown }[]> = {
  placesGeo: [
    { _id: "zw", name: "Zimbabwe", geoType: "country", isoCode: "ZW" },
    {
      _id: "mw",
      name: "Mashonaland West",
      slug: "mashonaland-west-1",
      geoType: "province",
    },
    {
      _id: "chinhoyi",
      name: "Chinhoyi",
      geoType: "city",
      geo: point(30.18001, -17.35963),
    },
  ],
  categories: [{ _id: "shop", name: "Shopping", categorySlug: "shopping" }],
};

function fake(find = vi.fn()) {
  const client = {
    db: () => ({
      collection: (name: string) => ({
        find: (filter: { _id: { $in: string[] } }) => ({
          toArray: async () => {
            find(name, filter._id.$in);
            return DATA[name]!.filter((d) => filter._id.$in.includes(d._id));
          },
        }),
      }),
    }),
  } as unknown as MongoClient;
  return { client, find };
}

const musika: PlaceRef = {
  _id: "m1",
  slug: "musika-1",
  geo: point(30.2046707, -17.3709521),
  primaryCategoryId: "shop",
  hierarchy: {
    countryId: "zw",
    provinceId: null,
    containedInPlaceId: "chinhoyi",
  },
};
const at = (lng: number, lat: number, more: Partial<PlaceRef> = {}) => ({
  ...musika,
  geo: point(lng, lat),
  ...more,
});

describe("placeContexts", () => {
  beforeEach(clearPlaceContextCache);

  it("names the area, country and category a place only points at", async () => {
    const [c] = await placeContexts(fake().client, [musika], 1000);
    expect(c).toEqual({
      area: "Chinhoyi",
      areaDistanceKm: null,
      country: "Zimbabwe",
      category: "Shopping",
      url: "https://kweli.mukoko.com/en/zw/other/shopping/musika-1",
    });
  });

  it("tells two places of one name apart by their distance from town", async () => {
    const other = at(30.033157, -17.3003084);
    const [a, b] = await placeContexts(fake().client, [musika, other], 1000);
    expect(a!.areaDistanceKm).toBeNull();
    expect(b).toMatchObject({ area: "Chinhoyi", areaDistanceKm: 17 });
  });

  it("prefers the address's own city, and the province to a far-off town", async () => {
    const hierarchy = { ...musika.hierarchy, provinceId: "mw" };
    const [own, far] = await placeContexts(
      fake().client,
      [
        { ...musika, address: { city: " Hwange National Park " } },
        at(29, -16.6, { hierarchy }),
      ],
      1000,
    );
    expect(own!.area).toBe("Hwange National Park");
    expect(far).toMatchObject({
      area: "Mashonaland West",
      areaDistanceKm: null,
      url: "https://kweli.mukoko.com/en/zw/mashonaland-west-1/shopping/musika-1",
    });
  });

  it("links to the resolver, with its locale, when no page address can be built", async () => {
    const [c] = await placeContexts(fake().client, [{ _id: "x y" }], 1000);
    expect(c).toEqual({
      area: null,
      areaDistanceKm: null,
      country: null,
      category: null,
      url: "https://kweli.mukoko.com/en/bars/x%20y",
    });
  });

  it("reads each area and category once, for the whole page", async () => {
    const { client, find } = fake();
    await placeContexts(client, [musika, musika], 1000);
    expect(find).toHaveBeenCalledTimes(2);
    await placeContexts(client, [musika], 1000);
    expect(find).toHaveBeenCalledTimes(2);
  });

  it("still answers when the lookup fails", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = {
      db: () => {
        throw new Error("down");
      },
    } as unknown as MongoClient;
    const [c] = await placeContexts(broken, [musika], 1000);
    expect(c).toMatchObject({
      area: null,
      url: "https://kweli.mukoko.com/en/bars/m1",
    });
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
  });
});

it("builds a directions link", () => {
  expect(directionsUrl(-17.83, 31.05)).toBe(
    "https://www.google.com/maps/dir/?api=1&destination=-17.83,31.05",
  );
});

it("links every maps app by its own web address, never by an app scheme", () => {
  expect(MAPS_APPS.map((m) => [m.name, new URL(m.url).origin])).toEqual([
    ["Google Maps", "https://www.google.com"],
    ["Apple Maps", "https://maps.apple.com"],
    ["Waze", "https://waze.com"],
    ["Maps.me", "https://dlink.maps.me"],
  ]);
  for (const m of MAPS_APPS) expect(m.url, m.name).toContain("{at}");
});
