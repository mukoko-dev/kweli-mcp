// Skill: overpass_lookup (§4.2). Query OSM/Overpass for features in a tile by
// category. Reuses the proven query style (node+way, `out tags center`). The
// agent dedupes on OSM id across tiles; within a result set we keep the richest
// element (most tags) so the duplicate "Rhino Safari Camp" bug never returns.

import type { Bbox } from "@kweli-mcp/shared";
import type { OsmFeature } from "./classify";

interface CategoryFilter {
  key: string;
  regex: string; // OSM value regex, or ".*" for "any value"
}

const CATEGORY_FILTERS: Record<string, CategoryFilter[]> = {
  accommodation: [
    {
      key: "tourism",
      regex:
        "hotel|guest_house|hostel|motel|chalet|apartment|camp_site|caravan_site",
    },
  ],
  food: [
    { key: "amenity", regex: "restaurant|cafe|fast_food|pub|bar|biergarten" },
  ],
  shop: [{ key: "shop", regex: ".+" }],
  attraction: [
    {
      key: "tourism",
      regex:
        "attraction|viewpoint|museum|artwork|gallery|zoo|theme_park|aquarium",
    },
  ],
  natural: [
    {
      key: "natural",
      regex: "peak|volcano|beach|water|waterfall|spring|ridge",
    },
    { key: "waterway", regex: "waterfall|river" },
  ],
  park: [
    { key: "leisure", regex: "park|nature_reserve" },
    { key: "boundary", regex: "national_park|protected_area" },
  ],
  civic: [
    {
      key: "amenity",
      regex:
        "place_of_worship|school|university|townhall|hospital|clinic|bank|pharmacy|marketplace",
    },
  ],
};

export const ALL_CATEGORIES = Object.keys(CATEGORY_FILTERS);

const USER_AGENT = "Mukoko-Platform/1.0 (hello@nyuchi.com)";

/**
 * The public servers a lookup asks, in order: the ones Fundi Places imports
 * from (nyuchi/fundi, workers/places/src/skills/overpass.ts). Both take any
 * project. The first holds Africa only: asked about another continent it
 * answers with nothing, not with an error. overpass-api.de is not one of them.
 * It refuses connections from Cloudflare's Workers (HTTP 521) and is meant for
 * people who edit the map.
 */
export const OVERPASS_SERVERS = [
  "https://ovp.dresel.systems/api-af/interpreter",
  "https://overpass.private.coffee/api/interpreter",
] as const;

/** Run time a query declares when the caller names none, in seconds. */
const DEFAULT_QUERY_TIMEOUT_S = 60;
/** The server is out of slots or capacity for the moment. */
const BUSY_STATUSES = new Set([429, 502, 503, 504]);
/** The server has turned this client away. */
const REFUSED_STATUSES = new Set([401, 403, 406]);

export type OverpassFailure = "busy" | "refused" | "query-limit" | "other";

/** Why Overpass gave no answer. The message is for logs, not for people. */
export class OverpassError extends Error {
  override name = "OverpassError";
  readonly failure: OverpassFailure;
  readonly status: number;

  constructor(failure: OverpassFailure, status: number, detail: string) {
    super(`Overpass ${status} (${failure}): ${detail}`);
    this.failure = failure;
    this.status = status;
  }
}

/** The start of an Overpass error page as one line of plain text. */
function errorDetail(body: string): string {
  return body
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

function resolveFilters(categories: string[] | "all"): CategoryFilter[] {
  const keys = categories === "all" ? ALL_CATEGORIES : categories;
  const filters: CategoryFilter[] = [];
  for (const key of keys) {
    const f = CATEGORY_FILTERS[key];
    if (f) filters.push(...f);
  }
  // Unknown categories collapse to nothing; default to the full taxonomy so a
  // task never silently no-ops on a typo.
  return filters.length
    ? filters
    : ALL_CATEGORIES.flatMap((k) => CATEGORY_FILTERS[k]);
}

export function buildOverpassQuery(
  bbox: Bbox,
  categories: string[] | "all",
  timeoutSeconds = DEFAULT_QUERY_TIMEOUT_S,
): string {
  const { s, w, n, e } = bbox;
  const box = `${s},${w},${n},${e}`;
  const lines: string[] = [];
  for (const f of resolveFilters(categories)) {
    const sel =
      f.regex === ".+" ? `["${f.key}"]` : `["${f.key}"~"^(${f.regex})$"]`;
    lines.push(`  node${sel}(${box});`);
    lines.push(`  way${sel}(${box});`);
  }
  return `[out:json][timeout:${timeoutSeconds}];\n(\n${lines.join("\n")}\n);\nout tags center;`;
}

interface OverpassElement {
  type: "node" | "way" | "relation";
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
}

export interface OverpassDeps {
  /** Asked in this order until one answers, each of them once. */
  servers?: readonly string[];
  fetchImpl?: typeof fetch;
  /**
   * The run time the query declares. Overpass admits a query by what it
   * declares, so ask for no more than the caller will wait.
   */
  queryTimeoutSeconds?: number;
  /** Told of every server that gave no answer, also when a later one does. */
  onFailure?: (server: string, error: unknown) => void;
}

async function askServer(
  server: string,
  query: string,
  doFetch: typeof fetch,
): Promise<OverpassElement[]> {
  const res = await doFetch(server, {
    method: "POST",
    headers: {
      accept: "application/json, */*;q=0.1",
      "content-type": "application/x-www-form-urlencoded",
      "user-agent": USER_AGENT,
    },
    body: `data=${encodeURIComponent(query)}`,
  });
  if (!res.ok) {
    const failure = BUSY_STATUSES.has(res.status)
      ? "busy"
      : REFUSED_STATUSES.has(res.status)
        ? "refused"
        : "other";
    throw new OverpassError(failure, res.status, errorDetail(await res.text()));
  }
  const data = (await res.json()) as {
    elements?: OverpassElement[];
    remark?: string;
  };
  // A query that runs out of time or memory still answers 200, with a remark
  // and an empty or partial list. Passing that on would read as "nothing here".
  if (data.remark?.includes("runtime error")) {
    throw new OverpassError(
      "query-limit",
      res.status,
      errorDetail(data.remark),
    );
  }
  return data.elements ?? [];
}

/**
 * Ask each server once until one answers. A server that is busy or refuses is
 * never asked again in the same lookup: the servers are shared and run by
 * volunteers, they count requests by address, and asking again during a block
 * makes the block longer, for Fundi's imports too.
 */
async function ask(
  { servers = OVERPASS_SERVERS, fetchImpl = fetch, onFailure }: OverpassDeps,
  query: string,
): Promise<OverpassElement[]> {
  let last: unknown = new OverpassError("other", 0, "no server to ask");
  for (const server of servers) {
    try {
      return await askServer(server, query, fetchImpl);
    } catch (error) {
      onFailure?.(server, error);
      last = error;
      // Another server would run out of time on the same query.
      if (error instanceof OverpassError && error.failure === "query-limit")
        break;
    }
  }
  throw last;
}

export async function overpassLookup(
  deps: OverpassDeps,
  bbox: Bbox,
  categories: string[] | "all",
): Promise<OsmFeature[]> {
  const query = buildOverpassQuery(bbox, categories, deps.queryTimeoutSeconds);
  const out: OsmFeature[] = [];
  for (const el of await ask(deps, query)) {
    const lat = el.lat ?? el.center?.lat;
    const lon = el.lon ?? el.center?.lon;
    if (lat === undefined || lon === undefined) continue;
    if (!el.tags || Object.keys(el.tags).length === 0) continue;
    out.push({ type: el.type, id: el.id, lat, lon, tags: el.tags });
  }
  return out;
}

// Stable OSM identity across node/way/relation namespaces — the dedupe key.
export function osmKey(feature: Pick<OsmFeature, "type" | "id">): string {
  return `${feature.type}/${feature.id}`;
}
