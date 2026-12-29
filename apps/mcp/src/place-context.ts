/**
 * What a place document points at but does not spell out: the area, province
 * and country it is in (`places.placesGeo`) and its category
 * (`places.categories`). Most place documents hold only the ids, so without
 * this a search row says neither where a place is nor what it is.
 *
 * The lookups are by `_id`, two small reads side by side. Areas and
 * categories hardly ever change, so each isolate keeps what it has read for
 * an hour. If they fail, the caller still answers, without the names.
 */

import type { MongoClient } from "mongodb";
import { COLLECTION, DB } from "@kweli-mcp/mongo";

const KWELI_URL = "https://kweli.mukoko.com";
const CACHE_TTL_MS = 60 * 60 * 1000;
/** Farther than this, a town is not where the place is; name the province instead. */
export const MAX_TOWN_KM = 50;
/** Nearer than this, the distance to the town's centre says nothing useful. */
export const NEAR_CENTRE_KM = 5;
const TOWN_TYPES = new Set(["city", "town", "village"]);

type Point = { coordinates?: number[] | null } | null;

interface GeoDoc {
  _id: string;
  name?: string;
  slug?: string;
  geoType?: string;
  isoCode?: string | null;
  geo?: Point;
}

interface CategoryDoc {
  _id: string;
  name?: string;
  categorySlug?: string;
}

/** The parts of a place document this module reads. */
export interface PlaceRef {
  _id: string;
  slug?: string;
  address?: { city?: string | null } | null;
  geo?: Point;
  primaryCategoryId?: string | null;
  hierarchy?: {
    countryId?: string | null;
    provinceId?: string | null;
    containedInPlaceId?: string | null;
  } | null;
}

export interface PlaceContext {
  /** The town, district or province the place is in. */
  area: string | null;
  /** Kilometres from the town's centre, when that tells places apart. */
  areaDistanceKm: number | null;
  country: string | null;
  category: string | null;
  /** The place's page on Kweli. */
  url: string;
}

/** What every read of an area asks for, so the cache holds whole answers. */
const GEO_FIELDS = {
  name: 1,
  slug: 1,
  geoType: 1,
  isoCode: 1,
  geo: 1,
} as const;

type Cached = { doc: GeoDoc | CategoryDoc | null; until: number };
const cache = new Map<string, Cached>();

/** Test seam: forget every cached area and category. */
export function clearPlaceContextCache(): void {
  cache.clear();
}

async function byId<T extends GeoDoc | CategoryDoc>(
  client: MongoClient,
  collection: string,
  ids: Iterable<string | null | undefined>,
  projection: Record<string, 1>,
  maxTimeMS: number,
): Promise<Map<string, T>> {
  const now = Date.now();
  const found = new Map<string, T>();
  const missing: string[] = [];
  for (const id of new Set(ids)) {
    if (!id) continue;
    const hit = cache.get(`${collection}/${id}`);
    if (!hit || hit.until < now) missing.push(id);
    else if (hit.doc) found.set(id, hit.doc as T);
  }
  if (missing.length === 0) return found;
  const docs = (await client
    .db(DB.places)
    .collection<{ _id: string }>(collection)
    .find({ _id: { $in: missing } }, { projection, maxTimeMS })
    .toArray()) as unknown as T[];
  for (const doc of docs) found.set(String(doc._id), doc);
  for (const id of missing)
    cache.set(`${collection}/${id}`, {
      doc: found.get(id) ?? null,
      until: now + CACHE_TTL_MS,
    });
  return found;
}

/** Great-circle distance in kilometres, or null when a point is missing. */
function distanceKm(a: Point | undefined, b: Point | undefined) {
  const [aLng, aLat] = a?.coordinates ?? [];
  const [bLng, bLat] = b?.coordinates ?? [];
  if (aLng == null || aLat == null || bLng == null || bLat == null) return null;
  const rad = Math.PI / 180;
  const h =
    Math.sin(((bLat - aLat) * rad) / 2) ** 2 +
    Math.cos(aLat * rad) *
      Math.cos(bLat * rad) *
      Math.sin(((bLng - aLng) * rad) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

function areaOf(
  place: PlaceRef,
  contained: GeoDoc | undefined,
  province: GeoDoc | undefined,
): Pick<PlaceContext, "area" | "areaDistanceKm"> {
  const city = place.address?.city?.trim();
  if (city) return { area: city, areaDistanceKm: null };
  if (contained?.name && contained.geoType !== "country") {
    if (!TOWN_TYPES.has(contained.geoType ?? ""))
      return { area: contained.name, areaDistanceKm: null };
    const km = distanceKm(place.geo, contained.geo);
    if (km == null || km < NEAR_CENTRE_KM)
      return { area: contained.name, areaDistanceKm: null };
    if (km <= MAX_TOWN_KM)
      return { area: contained.name, areaDistanceKm: Math.round(km) };
  }
  return { area: province?.name ?? null, areaDistanceKm: null };
}

/**
 * The filter for "in this city": the places whose own address names it, and
 * the places that name no city but are filed under a town, district or
 * province of that name, the area {@link areaOf} shows for them. Most places
 * have no city of their own (24,196 of 28,712 on 2026-12-23).
 *
 * A place more than MAX_TOWN_KM from its town is still found by that town,
 * although areaOf then names the province instead, or nothing without one (8
 * places on that date).
 *
 * One small read finds the areas. If it fails, the search still runs on the
 * address alone.
 */
export async function cityFilter(
  client: MongoClient,
  name: { $regex: string; $options: string },
  maxTimeMS: number,
): Promise<Record<string, unknown>> {
  const named = { "address.city": name };
  let areas: GeoDoc[] = [];
  try {
    areas = await client
      .db(DB.places)
      .collection<GeoDoc>(COLLECTION.placesGeo)
      .find(
        { name, geoType: { $nin: ["continent", "country"] } },
        { projection: { geoType: 1 }, maxTimeMS },
      )
      .toArray();
  } catch (error) {
    console.error("[kweli-mcp] city lookup failed:", error);
  }
  if (areas.length === 0) return named;
  const noCity = { "address.city": { $in: [null, ""] } };
  const provinces = areas.filter((a) => a.geoType === "province");
  return {
    $or: [
      named,
      {
        ...noCity,
        "hierarchy.containedInPlaceId": { $in: areas.map((a) => a._id) },
      },
      {
        ...noCity,
        "hierarchy.containedInPlaceId": null,
        "hierarchy.provinceId": { $in: provinces.map((a) => a._id) },
      },
    ],
  };
}

/**
 * The place's canonical page: `/en/{country}/{province}/{category}/{slug}`,
 * the rules of `lib/urls.ts` in mukoko-dev/kweli (`other` and `places` stand
 * in for a missing province and category). Without a country or slug it is
 * the resolver route, which needs its locale: `/bars/<id>` alone is a 404.
 */
function placeUrl(
  place: PlaceRef,
  country: GeoDoc | undefined,
  province: GeoDoc | undefined,
  category: CategoryDoc | undefined,
): string {
  const seg = encodeURIComponent;
  if (!country?.isoCode || !place.slug)
    return `${KWELI_URL}/en/bars/${seg(String(place._id))}`;
  return [
    `${KWELI_URL}/en`,
    seg(country.isoCode.toLowerCase()),
    seg(province?.slug || "other"),
    seg(category?.categorySlug || "places"),
    seg(place.slug),
  ].join("/");
}

/** The names of these countries, by id. Never throws: a name it can't read is left out. */
export async function countryNames(
  client: MongoClient,
  ids: string[],
  maxTimeMS: number,
): Promise<Map<string, string>> {
  try {
    const docs = await byId<GeoDoc>(
      client,
      COLLECTION.placesGeo,
      ids,
      GEO_FIELDS,
      maxTimeMS,
    );
    return new Map(
      [...docs].flatMap(([id, doc]) => (doc.name ? [[id, doc.name]] : [])),
    );
  } catch (error) {
    console.error("[kweli-mcp] country lookup failed:", error);
    return new Map();
  }
}

/** One context per place, in the same order. Never throws. */
export async function placeContexts(
  client: MongoClient,
  places: PlaceRef[],
  maxTimeMS: number,
): Promise<PlaceContext[]> {
  let geo = new Map<string, GeoDoc>();
  let categories = new Map<string, CategoryDoc>();
  try {
    [geo, categories] = await Promise.all([
      byId<GeoDoc>(
        client,
        COLLECTION.placesGeo,
        places.flatMap((p) => [
          p.hierarchy?.containedInPlaceId,
          p.hierarchy?.provinceId,
          p.hierarchy?.countryId,
        ]),
        GEO_FIELDS,
        maxTimeMS,
      ),
      byId<CategoryDoc>(
        client,
        COLLECTION.categories,
        places.map((p) => p.primaryCategoryId),
        { name: 1, categorySlug: 1 },
        maxTimeMS,
      ),
    ]);
  } catch (error) {
    console.error("[kweli-mcp] area and category lookup failed:", error);
  }
  return places.map((place) => {
    const at = (id?: string | null) => (id ? geo.get(id) : undefined);
    const country = at(place.hierarchy?.countryId);
    const province = at(place.hierarchy?.provinceId);
    const category = place.primaryCategoryId
      ? categories.get(place.primaryCategoryId)
      : undefined;
    return {
      ...areaOf(place, at(place.hierarchy?.containedInPlaceId), province),
      country: country?.name ?? null,
      category: category?.name ?? null,
      url: placeUrl(place, country, province, category),
    };
  });
}

/**
 * The maps apps a person can take a place to. Nyuchi Maps draws maps but has
 * no routing yet, so directions leave for one of these. Each is the web link
 * the app documents: it opens the app where it is installed and the app's site
 * elsewhere, and needs no key. A link in the app's own scheme (`waze://`) would
 * do nothing without the app.
 *
 * `{at}` stands for `lat,lng` and `{name}` for the place's encoded name.
 */
export const MAPS_APPS = [
  {
    // https://developers.google.com/maps/documentation/urls/get-started
    name: "Google Maps",
    url: "https://www.google.com/maps/dir/?api=1&destination={at}",
  },
  {
    // https://developer.apple.com/documentation/mapkit/unified-map-urls
    name: "Apple Maps",
    url: "https://maps.apple.com/directions?destination={at}",
  },
  {
    // https://developers.google.com/waze/deeplinks
    name: "Waze",
    url: "https://waze.com/ul?ll={at}&navigate=yes&utm_source=kweli",
  },
  {
    // https://github.com/mapsme/api-android/wiki/Deeplinks: a pin to route to.
    // Its route link wants a start as well, which the card doesn't know.
    name: "Maps.me",
    url: "https://dlink.maps.me/map?v=1&ll={at}&n={name}",
  },
] as const;

/** Google Maps, as `kweli_get_place` has always given it. */
export function directionsUrl(lat: number, lng: number): string {
  return MAPS_APPS[0].url.replace("{at}", `${lat},${lng}`);
}
