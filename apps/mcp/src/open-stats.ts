/**
 * Kweli in numbers: what `kweli_get_open_stats` counts.
 *
 * Every number is of the records a person can find on Kweli (`shown`), so a
 * hidden place or organization is in none of them. One read groups the places
 * by country, city and tier and one groups the organizations by tier; the rest
 * is adding up. `figures` and `rankings` are the same numbers in words, for
 * the card (`stats-app.ts`) and for the model.
 *
 * An answer is kept in Cloudflare's cache and counted again after six hours
 * (`keptOpenStats`). `countedAt` says when.
 */

import type { MongoClient } from "mongodb";
import { COLLECTION, DB } from "@kweli-mcp/mongo";
import { countryNames } from "./place-context";

const TOP_COUNTRIES = 20;
const TOP_CITIES = 10;
const CARD_COUNTRIES = 5;
const TIER = { $ifNull: ["$bundu.verificationTier", 0] };

interface PlaceGroup {
  _id: { country?: unknown; city?: unknown; tier?: unknown };
  count: number;
}

const add = <K>(counts: Map<K, number>, key: K, count: number) =>
  counts.set(key, (counts.get(key) ?? 0) + count);

const largest = <K>(counts: Map<K, number>, limit: number) =>
  [...counts].sort((a, b) => b[1] - a[1]).slice(0, limit);

const byTier = (counts: Map<number, number>) =>
  [...counts]
    .sort((a, b) => a[0] - b[0])
    .map(([tier, count]) => ({ tier, count }));

/** Tier 1 and up, as in `kweli_get_verification`. */
const verified = (counts: Map<number, number>) =>
  [...counts].reduce((sum, [tier, n]) => (tier > 0 ? sum + n : sum), 0);

const some = (n: number, one: string, many: string) =>
  `${n.toLocaleString("en")} ${n === 1 ? one : many}`;

export async function openStats(
  client: MongoClient,
  shown: Record<string, unknown>,
  maxTimeMS: number,
) {
  const [placeGroups, orgGroups] = await Promise.all([
    client
      .db(DB.places)
      .collection(COLLECTION.places)
      .aggregate<PlaceGroup>(
        [
          { $match: shown },
          {
            $group: {
              _id: {
                country: "$hierarchy.countryId",
                city: "$address.city",
                tier: TIER,
              },
              count: { $sum: 1 },
            },
          },
        ],
        { maxTimeMS },
      )
      .toArray(),
    client
      .db(DB.entity)
      .collection(COLLECTION.entities)
      .aggregate<{ _id: unknown; count: number }>(
        [{ $match: shown }, { $group: { _id: TIER, count: { $sum: 1 } } }],
        { maxTimeMS },
      )
      .toArray(),
  ]);

  const countries = new Map<string | null, number>();
  const placeTiers = new Map<number, number>();
  const cities = new Map<string, number>();
  // "Dar es Salaam" and "Dar es salaam" are one city, named as most write it.
  const spellings = new Map<string, Map<string, number>>();
  let totalPlaces = 0;
  let placesWithoutCity = 0;
  for (const { _id, count } of placeGroups) {
    const country = _id.country ? String(_id.country) : null;
    const city = typeof _id.city === "string" ? _id.city.trim() : "";
    totalPlaces += count;
    add(countries, country, count);
    add(placeTiers, Number(_id.tier) || 0, count);
    if (!city) {
      placesWithoutCity += count;
      continue;
    }
    // A name two countries share is two cities.
    const key = `${country}/${city.toLowerCase()}`;
    add(cities, key, count);
    if (!spellings.has(key)) spellings.set(key, new Map());
    add(spellings.get(key)!, city, count);
  }
  const orgTiers = new Map<number, number>();
  for (const { _id, count } of orgGroups)
    add(orgTiers, Number(_id) || 0, count);
  const totalOrganizations = [...orgTiers.values()].reduce((a, b) => a + b, 0);

  const top = largest(countries, TOP_COUNTRIES);
  const names = await countryNames(
    client,
    top.flatMap(([id]) => (id ? [id] : [])),
    maxTimeMS,
  );
  const byCountry = top.map(([countryId, count]) => ({
    countryId,
    country: (countryId && names.get(countryId)) || null,
    count,
  }));
  const totalCountries = [...countries.keys()].filter(Boolean).length;
  const verifiedPlaces = verified(placeTiers);
  const verifiedOrganizations = verified(orgTiers);

  return {
    countedAt: new Date().toISOString(),
    figures: [
      {
        label: "Places",
        value: totalPlaces,
        note: "People can find on Kweli now",
      },
      {
        label: "Countries",
        value: totalCountries,
        note: "With at least one place",
      },
      {
        label: "Organizations",
        value: totalOrganizations,
        note: "People can find on Kweli now",
      },
      {
        label: "Verified",
        value: verifiedPlaces + verifiedOrganizations,
        note: `${some(verifiedPlaces, "place", "places")} and ${some(verifiedOrganizations, "organization", "organizations")}`,
      },
    ],
    rankings: [
      {
        title: "Countries with the most places",
        rows: byCountry
          .flatMap(({ country, count }) =>
            country ? [{ name: country, count }] : [],
          )
          .slice(0, CARD_COUNTRIES),
      },
    ],
    totalPlaces,
    totalOrganizations,
    totalCountries,
    byCountry,
    topCities: largest(cities, TOP_CITIES).map(([key, count]) => ({
      city: largest(spellings.get(key)!, 1)[0]![0],
      count,
    })),
    placesWithoutCity,
    placesByTier: byTier(placeTiers),
    organizationsByTier: byTier(orgTiers),
  };
}

type OpenStats = Awaited<ReturnType<typeof openStats>>;

const GOOD_FOR_MS = 6 * 60 * 60 * 1000;
/** An older answer is still better than none when a new count fails. */
const KEPT_SECONDS = 24 * 60 * 60;

/**
 * The kept answer while it is good, else `count`, kept. Each Cloudflare
 * location keeps its own. A cache that fails only costs a count, and a count
 * that fails gives the last answer, with the time it was counted.
 *
 * `version` is the deployed version: another one may answer in another shape.
 */
export async function keptOpenStats(
  count: () => Promise<OpenStats>,
  version = "dev",
): Promise<OpenStats> {
  // Node, where the tests run, has no edge cache.
  const cache = (globalThis as { caches?: { default?: Cache } }).caches
    ?.default;
  if (!cache) return count();

  const key = `https://kweli.mukoko.com/mcp/kept/open-stats?v=${encodeURIComponent(version)}`;
  const kept = await cache
    .match(key)
    .then((r) => r?.json() as Promise<OpenStats> | undefined)
    .catch(() => undefined);
  if (kept && Date.now() - Date.parse(kept.countedAt) < GOOD_FOR_MS)
    return kept;

  try {
    const fresh = await count();
    // Counted, but the countries' names could not be read: try again next time.
    if (!fresh.rankings[0]!.rows.length) return fresh;
    await cache
      .put(
        key,
        Response.json(fresh, {
          headers: { "cache-control": `public, max-age=${KEPT_SECONDS}` },
        }),
      )
      .catch((e: unknown) =>
        console.error("[kweli-mcp] open stats not kept:", String(e)),
      );
    return fresh;
  } catch (error) {
    if (!kept) throw error;
    console.error("[kweli-mcp] open stats not counted:", String(error));
    return kept;
  }
}
