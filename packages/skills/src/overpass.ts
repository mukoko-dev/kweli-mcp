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

/** Run time a query declares when the caller names none, in seconds. */
const DEFAULT_QUERY_TIMEOUT_S = 60;
/** Overpass is out of slots or capacity for the moment; asking again can work. */
const BUSY_STATUSES = new Set([429, 502, 503, 504]);
/** Overpass has turned this client away; asking again only makes it worse. */
const REFUSED_STATUSES = new Set([401, 403, 406]);
const MAX_RETRY_WAIT_MS = 5_000;
const DEFAULT_RETRY_WAIT_MS = 2_000;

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

/** How long to wait before the one retry: what the server asks for, bounded. */
function retryWaitMs(res: Response): number {
  const header = res.headers.get("retry-after");
  const seconds = header === null ? NaN : Number(header);
  if (!Number.isFinite(seconds) || seconds < 0) return DEFAULT_RETRY_WAIT_MS;
  return Math.min(seconds * 1000, MAX_RETRY_WAIT_MS);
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
  endpoint: string;
  fetchImpl?: typeof fetch;
  /**
   * The run time the query declares. Overpass admits a query by what it
   * declares, so ask for no more than the caller will wait.
   */
  queryTimeoutSeconds?: number;
}

export async function overpassLookup(
  deps: OverpassDeps,
  bbox: Bbox,
  categories: string[] | "all",
): Promise<OsmFeature[]> {
  const query = buildOverpassQuery(bbox, categories, deps.queryTimeoutSeconds);
  const doFetch = deps.fetchImpl ?? fetch;
  const ask = () =>
    doFetch(deps.endpoint, {
      method: "POST",
      headers: {
        accept: "application/json, */*;q=0.1",
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": USER_AGENT,
      },
      body: `data=${encodeURIComponent(query)}`,
    });

  let res = await ask();
  if (BUSY_STATUSES.has(res.status)) {
    const wait = retryWaitMs(res);
    await res.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, wait));
    res = await ask();
  }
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
  const out: OsmFeature[] = [];
  for (const el of data.elements ?? []) {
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
