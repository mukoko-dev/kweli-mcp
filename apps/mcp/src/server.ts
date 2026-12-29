/**
 * The Kweli MCP server, built on the official MCP TypeScript SDK v2
 * (`@modelcontextprotocol/server`). `createKweliServer` returns a fresh
 * `McpServer` with every tool and resource registered; `mcp-handler.ts`
 * calls it once per HTTP request (stateless Streamable HTTP), so nothing is
 * shared between requests.
 *
 * It holds every Kweli function in one place: the public graph reads
 * (kweli_search_places, kweli_get_place, kweli_get_organization,
 * kweli_get_verification, kweli_get_open_stats, kweli_compute_pluscode),
 * ingestion inspection, and place generation (kweli_seed_region,
 * kweli_seed_admin_bulk, kweli_request_place).
 *
 * Generation tools do NOT touch the queue/ledger/Mongo directly. They call
 * Fundi Places (nyuchi/fundi, worker fundi-ingestion) through its
 * `PlacesService` RPC entrypoint over a service binding: inside the account,
 * no token, and Fundi stays the only writer of places.
 *
 * Tool names carry the `kweli_` prefix so they cannot collide with another
 * server's `search_places` in a multi-server client. The unprefixed names the
 * Next.js MCP and earlier builds used stay callable through
 * `LEGACY_TOOL_ALIASES` (public-gate.ts); they are not listed.
 */

import { McpServer } from "@modelcontextprotocol/server";
import { EJSON } from "bson";
import type { MongoClient } from "mongodb";
import * as z from "zod/v4";
import {
  BUNDU_COMMONS_ID,
  COLLECTION,
  DB,
  tierSpec,
  verifyEntityUrl,
  verifyPlaceUrl,
} from "@kweli-mcp/mongo";
import {
  bulkIntentSchema,
  categoriesSchema,
  encodePlusCode,
  getTaskStatus,
  regionSchema,
  sourceSchema,
} from "@kweli-mcp/shared";
import {
  OverpassError,
  overpassLookup,
  resolveHierarchy,
  type OverpassFailure,
} from "@kweli-mcp/skills";
import type { Tracer } from "@kweli-mcp/telemetry";
import { KWELI_HELP, KWELI_ICONS, KWELI_SITE } from "./links";
import { websiteIconUrl } from "./place-icon";
import {
  cardMayLoad,
  PLACES_APP_CSP,
  PLACES_APP_HTML,
  PLACES_APP_MIME,
  PLACES_APP_URI,
} from "./places-app";
import {
  cityFilter,
  directionsUrl,
  placeContexts,
  type PlaceContext,
  type PlaceRef,
} from "./place-context";
import {
  placeLinks,
  type LinkedPlaceRef,
  type PlaceLinks,
} from "./place-links";

export const SERVER_NAME = "kweli";
export const SERVER_VERSION = "1.1.0";

/** Responses stay under this many characters by returning fewer items. */
export const CHARACTER_LIMIT = 25_000;
/** Upper bound on every Mongo operation (a slow read fails, it never hangs). */
export const MONGO_MAX_TIME_MS = 10_000;
/** Upcoming events shown per place: a few on a search row, more on one place. */
const EVENTS_PER_ROW = 3;
const EVENTS_PER_PLACE = 10;
/** Upper bound on each outbound HTTP call (Overpass, Nominatim, agents, WorkOS). */
export const UPSTREAM_TIMEOUT_MS = 25_000;

const OVERPASS_ENDPOINT = "https://overpass-api.de/api/interpreter";
/** Run time a lookup declares to Overpass: under UPSTREAM_TIMEOUT_MS. */
const OVERPASS_QUERY_TIMEOUT_S = 20;
/** What to tell the caller for each way Overpass can fail. */
const OVERPASS_FAILURES: Record<OverpassFailure, string> = {
  busy: "OpenStreetMap's lookup server is busy. Try again in a few minutes.",
  refused:
    "OpenStreetMap's lookup server is turning Kweli away. Trying again won't help; use kweli_search_places for places Kweli already has.",
  "query-limit":
    "the area is too large for one lookup. Try a smaller box or fewer categories.",
  other:
    "OpenStreetMap's lookup server could not answer, and the reason was logged. Try again shortly.",
};
const NOMINATIM_ENDPOINT = "https://nominatim.openstreetmap.org";

/** What the server needs from its host; injected so tests can stub it. */
export interface KweliDeps {
  env: Env;
  /** A Mongo client for this request; throws a ConfigError when unconfigured. */
  mongo(): Promise<MongoClient>;
  tracer: Tracer;
}

/** A failure whose message is already safe and actionable for the model. */
export class ToolError extends Error {
  override name = "ToolError";
}

/** The deployment is missing configuration a tool needs. */
export class ConfigError extends ToolError {}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

type TextBlock = { type: "text"; text: string };

/** BSON (Date, Double, ObjectId) → plain JSON, so it fits structuredContent. */
function toPlainJson<T>(value: T): T {
  return JSON.parse(
    EJSON.stringify(value, undefined, undefined, { relaxed: true }),
  ) as T;
}

/** A successful JSON result: the text block is exactly the structured content. */
function jsonResult<T extends Record<string, unknown>>(value: T) {
  const structuredContent = toPlainJson(value);
  return {
    content: [
      { type: "text", text: JSON.stringify(structuredContent) } as TextBlock,
    ],
    structuredContent,
  };
}

/** A tool error the model can act on. Never carries an internal message. */
function toolError(message: string) {
  return {
    content: [{ type: "text", text: message } as TextBlock],
    isError: true,
  };
}

/**
 * Turn any thrown value into an actionable tool error. A ToolError's message
 * is passed through; anything else is logged (with the tool name) and
 * replaced with generic, safe text.
 */
function failure(tool: string, error: unknown) {
  if (error instanceof ToolError) return toolError(error.message);
  if (error instanceof Error && error.name === "TimeoutError") {
    return toolError(
      `${tool}: an upstream service did not answer within ${UPSTREAM_TIMEOUT_MS / 1000}s. Try again shortly, or narrow the request.`,
    );
  }
  if (
    error instanceof Error &&
    /MaxTimeMSExpired|operation exceeded time limit/i.test(error.message)
  ) {
    return toolError(
      `${tool}: the query took longer than ${MONGO_MAX_TIME_MS / 1000}s and was stopped. Narrow it (a more specific query or a city) and try again.`,
    );
  }
  console.error(`[kweli-mcp] ${tool} failed:`, error);
  return toolError(
    `${tool}: an internal error occurred and was logged. Try again shortly.`,
  );
}

/** Wrap a handler so every throw becomes an isError result. */
function guarded<A, R>(tool: string, fn: (args: A) => Promise<R>) {
  return async (args: A) => {
    try {
      return await fn(args);
    } catch (error) {
      return failure(tool, error);
    }
  };
}

/**
 * Page `items` and shrink the page until its JSON fits CHARACTER_LIMIT.
 * `next_offset` always points at the first item left out.
 */
function page<T>(
  items: T[],
  offset: number,
  total: number | null,
  hasMoreBeyond: boolean,
  extra: Record<string, unknown> = {},
) {
  let shown = items;
  const build = (rows: T[]) => {
    const nextOffset = offset + rows.length;
    const hasMore = rows.length < items.length || hasMoreBeyond;
    return {
      ...extra,
      total,
      count: rows.length,
      offset,
      items: rows,
      has_more: hasMore,
      ...(hasMore ? { next_offset: nextOffset } : {}),
      ...(rows.length < items.length ? { truncated: true } : {}),
    };
  };
  let body = build(shown);
  while (
    shown.length > 1 &&
    JSON.stringify(toPlainJson(body)).length > CHARACTER_LIMIT
  ) {
    shown = shown.slice(0, Math.ceil(shown.length / 2));
    body = build(shown);
  }
  return body;
}

// ---------------------------------------------------------------------------
// Shared schemas
// ---------------------------------------------------------------------------

const READ = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;
const READ_EXTERNAL = { ...READ, openWorldHint: true } as const;
// Enqueue real ingestion work on the agents, which query OSM/Overpass,
// Nominatim and AI services: writes (not destructive), external, and a repeat
// enqueues a second task (not idempotent).
const ENQUEUE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;

const idSchema = (what: string) => z.string().min(1).max(200).describe(what);
const latSchema = z
  .number()
  .min(-90)
  .max(90)
  .describe("Latitude in decimal degrees (WGS 84), e.g. -17.8292.");
const lngSchema = z
  .number()
  .min(-180)
  .max(180)
  .describe("Longitude in decimal degrees (WGS 84), e.g. 31.0522.");
const limitSchema = (max: number, dflt: number) =>
  z
    .number()
    .int()
    .min(1)
    .max(max)
    .default(dflt)
    .describe(`Maximum items to return (1-${max}, default ${dflt}).`);
const offsetSchema = z
  .number()
  .int()
  .min(0)
  .max(10_000)
  .default(0)
  .describe(
    "Items to skip, for pagination: pass the previous page's next_offset.",
  );

const pageOutput = (item: z.ZodType) => ({
  total: z
    .number()
    .int()
    .nullable()
    .describe(
      "Total matches, or null when it is not counted (geo and text searches).",
    ),
  count: z.number().int(),
  offset: z.number().int(),
  items: z.array(item),
  has_more: z.boolean(),
  next_offset: z.number().int().optional(),
  truncated: z.boolean().optional(),
});

const verificationSchema = z.object({
  tier: z.number().int().describe("0 unverified … 4 licensed."),
  label: z.string(),
  tierName: z.string().describe("The tier in words, e.g. 'Contact verified'."),
  mineral: z.string().nullable(),
});

const placeContextSchema = {
  area: z
    .string()
    .nullable()
    .describe("The town, district or province the place is in."),
  areaDistanceKm: z
    .number()
    .int()
    .nullable()
    .describe("Kilometres from the centre of `area`, when it is not close by."),
  country: z.string().nullable(),
  category: z
    .string()
    .nullable()
    .describe("Kweli's category, e.g. 'Hotels & Stays'."),
};

const placeLinksSchema = {
  organization: z
    .object({
      id: z.string().describe("For kweli_get_organization."),
      name: z.string(),
      tier: z.number().int(),
      tierName: z.string(),
    })
    .optional()
    .describe(
      "The organization on record for this place. When it only repeats the place's name, it was " +
        "made together with the place, so who runs the place is not known yet. Absent when none is linked.",
    ),
  unclaimed: z
    .literal(true)
    .optional()
    .describe(
      "Nobody who runs this place has claimed it on Kweli yet. Absent when somebody has, or when that isn't known.",
    ),
  events: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        start: z
          .string()
          .describe(
            "ISO 8601 in UTC, or only the date while the time isn't confirmed.",
          ),
        end: z.string(),
        timeConfirmed: z.boolean(),
        timezone: z.string().nullable(),
        status: z
          .string()
          .optional()
          .describe("Only when plans changed, e.g. 'EventPostponed'."),
        organizer: z
          .object({ id: z.string().optional(), name: z.string() })
          .optional(),
        url: z.string().describe("The event's page on Mukoko Events."),
      }),
    )
    .optional()
    .describe(
      "Upcoming Mukoko Events linked to this place, soonest first. Absent when none is linked, " +
        "which does not mean that nothing is on there.",
    ),
};

const placeRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string().nullable(),
  city: z.string().nullable(),
  ...placeContextSchema,
  rating: z.unknown().nullable(),
  tier: z.number().int(),
  tierLabel: z.string(),
  tierName: z.string().describe("The tier in words, e.g. 'Contact verified'."),
  lat: z.number().nullable(),
  lng: z.number().nullable(),
  image: z.string().nullable(),
  icon: z
    .string()
    .optional()
    .describe("The place's own icon or its website's, for the places card."),
  phone: z.string().optional(),
  website: z.string().optional(),
  ...placeLinksSchema,
  url: z.string(),
});

const looseDoc = z.record(z.string(), z.unknown());

const taskOutput = z.object({
  agent: z.string(),
  status: z.number().int().describe("HTTP status the agent answered with."),
  result: z
    .unknown()
    .describe("The agent's response body (task id and state)."),
});

// ---------------------------------------------------------------------------
// Mongo shapes and helpers
// ---------------------------------------------------------------------------

const PLACE_PROJECTION = {
  _id: 1,
  name: 1,
  slug: 1,
  placeType: 1,
  geo: 1,
  plusCode: 1,
  what3words: 1,
  "content.description": 1,
  ownerEntityId: 1,
  "sourceProvenance.legacyId": 1,
  "bundu.verificationTier": 1,
  createdAt: 1,
} as const;

const ENTITY_PROJECTION = {
  _id: 1,
  name: 1,
  slug: 1,
  schemaOrgType: 1,
  primaryPlaceId: 1,
  "bundu.verificationTier": 1,
  "sourceProvenance.legacyId": 1,
} as const;

interface Hideable {
  isActive?: boolean | null;
  status?: string | null;
}

/**
 * A record Kweli has taken down, such as a private home that came in with the
 * map import. By id or slug it reads as missing, as it does on Kweli itself.
 * The flag alone decides: a record that never had one is shown.
 */
const isHidden = (doc: Hideable): boolean =>
  doc.isActive === false || doc.status === "archived";

/** The same rule as `isHidden`, for a list. */
const SHOWN = {
  isActive: { $ne: false },
  status: { $ne: "archived" },
} as const;

interface PlaceDoc extends PlaceRef, LinkedPlaceRef, Hideable {
  name: string;
  placeType?: string[];
  description?: string;
  /** Where Fundi's ingestion writes the description. */
  content?: { description?: string };
  address?: {
    street?: string;
    houseNumber?: string;
    city?: string;
    region?: string;
  };
  geo?: { type: "Point"; coordinates: [number, number] };
  plusCode?: string;
  telephone?: string;
  /** schema.org's word for the address the place itself publishes. */
  email?: string;
  url?: string;
  discovery?: { aggregateRating?: { value: number; count: number } };
  bundu?: {
    verificationTier?: number;
    trustSignals?: { ubuntuScore?: number };
  };
  media?: { coverImage?: string; image?: string[]; logo?: string };
}

interface EntityDoc extends Hideable {
  _id: string;
  name: string;
  legalName?: string;
  slug?: string;
  entityType?: string;
  schemaOrgType?: string;
  bundu?: {
    verificationTier?: number;
    trustSignals?: { ubuntuScore?: number };
  };
}

/**
 * A place's or organization's own tier. A place never shows its owner's here:
 * thousands of places share one owner record, and a check of the owner is not
 * a check of the place.
 */
function tierOf(doc: { bundu?: { verificationTier?: number } }): number {
  return Number(doc.bundu?.verificationTier) || 0;
}

function verificationOf(doc: { bundu?: { verificationTier?: number } }) {
  const tier = tierOf(doc);
  const spec = tierSpec(tier);
  return {
    tier,
    label: spec.label,
    tierName: spec.name,
    mineral: spec.mineral,
  };
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The record's own icon where the card may load it, else its website's. */
function iconOf(doc: PlaceDoc, env: Env): string | null {
  const logo = doc.media?.logo;
  if (logo && cardMayLoad(logo)) return logo;
  return doc.url ? websiteIconUrl(env, doc.url) : null;
}

function placeRow(
  doc: PlaceDoc,
  context: PlaceContext,
  links: PlaceLinks,
  env: Env,
) {
  const icon = iconOf(doc, env);
  const tier = tierOf(doc);
  const { url, ...where } = context;
  return {
    id: String(doc._id),
    name: doc.name,
    type: Array.isArray(doc.placeType) ? (doc.placeType[0] ?? null) : null,
    city: doc.address?.city ?? null,
    ...where,
    rating: doc.discovery?.aggregateRating ?? null,
    tier,
    tierLabel: tierSpec(tier).label,
    tierName: tierSpec(tier).name,
    lat: doc.geo?.coordinates?.[1] ?? null,
    lng: doc.geo?.coordinates?.[0] ?? null,
    image: doc.media?.coverImage ?? doc.media?.image?.[0] ?? null,
    ...(icon ? { icon } : {}),
    ...(doc.telephone ? { phone: doc.telephone } : {}),
    ...(doc.url ? { website: doc.url } : {}),
    ...links,
    url,
  };
}

/** fetch with this server's timeout, for the skills' injectable fetchImpl. */
const timedFetch: typeof fetch = (input, init) =>
  fetch(input, { ...init, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });

// ---------------------------------------------------------------------------
// The server
// ---------------------------------------------------------------------------

export function createKweliServer(deps: KweliDeps): McpServer {
  const { env, tracer } = deps;
  const maxTimeMS = MONGO_MAX_TIME_MS;

  const server = new McpServer(
    {
      name: SERVER_NAME,
      title: "Mukoko Kweli — Trust Platform for Africa and Emerging Markets",
      version: SERVER_VERSION,
      description:
        "Places (every entity type), the organizations that operate them, the trust ladder that " +
        "travels with both, and place generation (bulk region seeding and single-named-place " +
        "requests).",
      websiteUrl: KWELI_SITE,
      icons: KWELI_ICONS,
    },
    {
      // One server per request, so nothing can ever announce a changed list.
      // Said out loud because the SDK otherwise advertises that it can, and
      // clients then hold a `subscriptions/listen` stream open for nothing.
      capabilities: {
        tools: { listChanged: false },
        resources: { listChanged: false },
      },
      instructions:
        "Kweli is Mukoko's trust graph for Africa: places, the organizations that operate them, and " +
        "their verification tier (0 unverified … 4 licensed). Start with kweli_search_places, then " +
        "kweli_get_place / kweli_get_organization / kweli_get_verification for one record. The graph " +
        "reads and kweli_compute_pluscode are open; every other tool needs sign-in. Generation tools " +
        "(kweli_seed_region, kweli_seed_admin_bulk, kweli_request_place) enqueue real ingestion work: " +
        "use them only when a place is genuinely missing, then follow the returned task id with " +
        "kweli_get_task_status and kweli_get_task_records. For help, or to report a wrong or missing " +
        `place, people can use ${KWELI_HELP}.`,
    },
  );

  async function mongo(): Promise<MongoClient> {
    return deps.mongo();
  }

  /**
   * Call one Fundi Places RPC method. A thrown error is Fundi rejecting the
   * input (bad region, outside the boundary, place not found) or failing; its
   * message is about the arguments, so the model can fix them.
   */
  async function callFundi(
    method: string,
    status: number,
    call: (fundi: FundiPlaces) => Promise<unknown>,
  ) {
    if (!env.FUNDI_PLACES) {
      throw new ConfigError(
        "Fundi Places is not configured on this deployment (no FUNDI_PLACES binding), so generation is unavailable. Ask an operator.",
      );
    }
    try {
      const result = await call(env.FUNDI_PLACES);
      return { agent: `fundi-places.${method}`, status, result };
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      throw new ToolError(
        `Fundi Places could not ${method}: ${reason.slice(0, 300)}. Check the arguments and try again.`,
      );
    }
  }

  // ---- generation: forwarded to Fundi Places ----

  server.registerTool(
    "kweli_seed_region",
    {
      title: "Seed a region with places",
      description:
        "Enqueue a seed of OSM places for one region on Fundi Places. Use when a search for an " +
        "area comes back empty and the area should exist in the graph (a search-miss or an app " +
        "empty-state). Returns at once with the agent's task id; ingestion runs asynchronously, so " +
        "follow it with kweli_get_task_status and kweli_get_task_records. Not for one named place: " +
        "use kweli_request_place.",
      inputSchema: z.object({
        region: regionSchema.describe(
          "The area: {kind:'point_radius', center:[lng,lat], radiusMeters}, {kind:'bbox', bbox:[s,w,n,e]}, or {kind:'admin', adminPlaceId}.",
        ),
        categories: categoriesSchema.optional(),
        source: sourceSchema.describe(
          "Why this seed was asked for, e.g. {kind:'ops_mcp'}.",
        ),
      }),
      outputSchema: taskOutput,
      annotations: ENQUEUE,
    },
    guarded("kweli_seed_region", async ({ region, categories, source }) =>
      jsonResult(
        await callFundi("seedRegion", 202, (fundi) =>
          fundi.seedRegion({ region, categories: categories ?? "all", source }),
        ),
      ),
    ),
  );

  server.registerTool(
    "kweli_seed_admin_bulk",
    {
      title: "Bulk seed many regions",
      description:
        "Fan one bulk intent (e.g. every African capital at a 20 km radius, or every settlement in a " +
        "country) out into many atomic region seeds on Fundi Places. Heavy: use only for planned " +
        "coverage work, not to fill a single gap (use kweli_seed_region for that). Returns the agent's " +
        "response with the task ids.",
      inputSchema: z.object({ intent: bulkIntentSchema }),
      outputSchema: taskOutput,
      annotations: ENQUEUE,
    },
    guarded("kweli_seed_admin_bulk", async ({ intent }) =>
      jsonResult(
        await callFundi("seedBulk", 202, (fundi) => fundi.seedBulk(intent)),
      ),
    ),
  );

  server.registerTool(
    "kweli_request_place",
    {
      title: "Request one named place",
      description:
        "Create exactly one named place now on Fundi Places, e.g. \"my company's office at this " +
        'address". If Kweli already has a place by that name within 150 m, that place is returned ' +
        "instead (created: false). Give coordinates when you have them; otherwise an address. " +
        "Returns the placeId.",
      inputSchema: z.object({
        name: z
          .string()
          .min(1)
          .max(200)
          .describe("The place's name, e.g. 'Mbare Musika'."),
        lat: latSchema.optional(),
        lng: lngSchema.optional(),
        address: z
          .string()
          .max(300)
          .optional()
          .describe("Street address, used when lat/lng are unknown."),
      }),
      outputSchema: taskOutput,
      annotations: ENQUEUE,
    },
    guarded("kweli_request_place", async ({ name, lat, lng, address }) =>
      jsonResult(
        await callFundi("createPlace", 200, (fundi) =>
          fundi.createPlace({ name, lat, lng, address, surface: "kweli-mcp" }),
        ),
      ),
    ),
  );

  // ---- ingestion inspection ----

  server.registerTool(
    "kweli_get_task_status",
    {
      title: "Get an ingestion task's status",
      description:
        "Look up one ingestion task in the ledger by the task id a generation tool returned: its status, " +
        "counts (places and entities created, skipped) and timing. Use kweli_get_task_records for the " +
        "places it actually built.",
      inputSchema: z.object({
        taskId: idSchema("Task id returned by a generation tool."),
      }),
      outputSchema: z.object({ task: looseDoc }),
      annotations: READ,
    },
    guarded("kweli_get_task_status", async ({ taskId }) => {
      const row = await getTaskStatus(env, taskId);
      if (!row) {
        throw new ToolError(
          `kweli_get_task_status: no task with id '${taskId}'. Check the id a generation tool returned.`,
        );
      }
      return jsonResult({ task: row as unknown as Record<string, unknown> });
    }),
  );

  server.registerTool(
    "kweli_get_task_records",
    {
      title: "List what an ingestion task built",
      description:
        "List exactly the places (and their linked unverified organizations) one task created, by the " +
        "ids the task logged. Deterministic per task, unlike recency, so concurrent tasks never " +
        "interfere. Paginated over the task's places.",
      inputSchema: z.object({
        taskId: idSchema("Task id returned by a generation tool."),
        limit: limitSchema(50, 20),
        offset: offsetSchema,
      }),
      outputSchema: z.object({
        taskId: z.string(),
        status: z.string(),
        summary: looseDoc,
        ...pageOutput(looseDoc),
        entities: z.array(looseDoc),
      }),
      annotations: READ,
    },
    guarded("kweli_get_task_records", async ({ taskId, limit, offset }) => {
      const row = await getTaskStatus(env, taskId);
      if (!row) {
        throw new ToolError(
          `kweli_get_task_records: no task with id '${taskId}'. Check the id a generation tool returned.`,
        );
      }
      const records = row.records.slice(offset, offset + limit);
      const placeIds = records.map((r) => r.placeId);
      const entityIds = records
        .map((r) => r.entityId)
        .filter((id): id is string => Boolean(id));
      const client = await mongo();
      const places = placeIds.length
        ? await client
            .db(DB.places)
            .collection(COLLECTION.places)
            .find(
              { _id: { $in: placeIds as never } },
              { projection: PLACE_PROJECTION, maxTimeMS },
            )
            .toArray()
        : [];
      const entities = entityIds.length
        ? await client
            .db(DB.entity)
            .collection(COLLECTION.entities)
            .find(
              { _id: { $in: entityIds as never } },
              { projection: ENTITY_PROJECTION, maxTimeMS },
            )
            .toArray()
        : [];
      return jsonResult({
        taskId,
        status: String(row.status),
        summary: {
          placesCreated: row.placesCreated,
          entitiesCreated: row.entitiesCreated,
          skipped: row.skipped,
          logged: row.records.length,
        },
        ...page(
          places as Record<string, unknown>[],
          offset,
          row.records.length,
          offset + limit < row.records.length,
        ),
        entities: entities as Record<string, unknown>[],
      });
    }),
  );

  server.registerTool(
    "kweli_list_recent_places",
    {
      title: "List places Fundi created",
      description:
        "List the tier-0 places the Fundi ingestion created from OSM, newest first, or nearest first " +
        "when `near` is given, each with its linked unverified organization. Use to review fresh " +
        "ingestion; use kweli_search_places to find a place by name.",
      inputSchema: z.object({
        limit: limitSchema(50, 10),
        offset: offsetSchema,
        near: z
          .tuple([lngSchema, latSchema])
          .optional()
          .describe("[lng, lat]: return the places nearest this point."),
        radiusMeters: z
          .number()
          .positive()
          .max(50_000)
          .optional()
          .describe("With `near`: search radius in metres (default 5000)."),
      }),
      outputSchema: z.object(pageOutput(looseDoc)),
      annotations: READ,
    },
    guarded(
      "kweli_list_recent_places",
      async ({ limit, offset, near, radiusMeters }) => {
        const client = await mongo();
        const places = client.db(DB.places).collection(COLLECTION.places);
        const filter: Record<string, unknown> = {
          ...SHOWN,
          "sourceProvenance.dataOrigin": "osm",
        };
        if (near) {
          filter.geo = {
            $near: {
              $geometry: { type: "Point", coordinates: near },
              $maxDistance: radiusMeters ?? 5000,
            },
          };
        }
        const docs = await places
          .find(filter, {
            projection: PLACE_PROJECTION,
            skip: offset,
            limit: limit + 1,
            maxTimeMS,
            ...(near ? {} : { sort: { createdAt: -1 } }),
          })
          .toArray();
        const hasMore = docs.length > limit;
        const placeDocs = docs.slice(0, limit);
        const ownerIds = [
          ...new Set(
            placeDocs
              .map((p) => p.ownerEntityId as string)
              .filter((id) => id && id !== BUNDU_COMMONS_ID),
          ),
        ];
        const entityById = new Map<string, unknown>();
        if (ownerIds.length) {
          const entities = await client
            .db(DB.entity)
            .collection(COLLECTION.entities)
            .find(
              { _id: { $in: ownerIds as never } },
              { projection: ENTITY_PROJECTION, maxTimeMS },
            )
            .toArray();
          for (const e of entities) entityById.set(String(e._id), e);
        }
        const rows = placeDocs.map((p) => ({
          ...p,
          entity: entityById.get(p.ownerEntityId as string) ?? null,
        }));
        return jsonResult(
          page(rows as Record<string, unknown>[], offset, null, hasMore),
        );
      },
    ),
  );

  server.registerTool(
    "kweli_compute_pluscode",
    {
      title: "Compute a Plus Code",
      description:
        "Compute the Open Location Code (Plus Code) for a latitude/longitude, locally, with no API call. " +
        "Use when you need a shareable address for a point, e.g. a place without a street address.",
      inputSchema: z.object({
        lat: latSchema,
        lng: lngSchema,
        codeLength: z
          .number()
          .int()
          .min(2)
          .max(15)
          .default(10)
          .describe(
            "Code length: 10 (default) is about a 14 m square; 11 is about 3 m.",
          ),
      }),
      outputSchema: z.object({
        plusCode: z.string(),
        lat: z.number(),
        lng: z.number(),
        codeLength: z.number().int(),
      }),
      annotations: READ,
    },
    guarded("kweli_compute_pluscode", async ({ lat, lng, codeLength }) =>
      jsonResult({
        plusCode: encodePlusCode(lat, lng, codeLength),
        lat,
        lng,
        codeLength,
      }),
    ),
  );

  server.registerTool(
    "kweli_overpass_lookup",
    {
      title: "Look up OSM features in a box",
      description:
        "Query OpenStreetMap (Overpass) for features in a bounding box, by category. Read-only: it " +
        "writes nothing to the graph. Use to preview what a kweli_seed_region would find. Keep boxes " +
        "small (a neighbourhood): large boxes time out. Paginated.",
      inputSchema: z.object({
        bbox: z
          .tuple([latSchema, lngSchema, latSchema, lngSchema])
          .describe("[south, west, north, east] in decimal degrees."),
        categories: categoriesSchema.optional(),
        limit: limitSchema(100, 50),
        offset: offsetSchema,
      }),
      outputSchema: z.object(pageOutput(looseDoc)),
      annotations: READ_EXTERNAL,
    },
    guarded(
      "kweli_overpass_lookup",
      async ({ bbox, categories, limit, offset }) => {
        const [s, w, n, e] = bbox;
        if (s >= n || w >= e) {
          throw new ToolError(
            "kweli_overpass_lookup: bbox must be [south, west, north, east] with south < north and west < east.",
          );
        }
        let features;
        try {
          features = await overpassLookup(
            {
              endpoint: OVERPASS_ENDPOINT,
              fetchImpl: timedFetch,
              queryTimeoutSeconds: OVERPASS_QUERY_TIMEOUT_S,
            },
            { s, w, n, e },
            categories ?? "all",
          );
        } catch (error) {
          if (error instanceof Error && error.name === "TimeoutError") {
            console.error(
              `[kweli-mcp] kweli_overpass_lookup: no answer from Overpass within ${UPSTREAM_TIMEOUT_MS / 1000}s`,
            );
          }
          if (!(error instanceof OverpassError)) throw error;
          console.error(`[kweli-mcp] kweli_overpass_lookup: ${error.message}`);
          throw new ToolError(
            `kweli_overpass_lookup: ${OVERPASS_FAILURES[error.failure]}`,
          );
        }
        const rows = features.slice(offset, offset + limit);
        return jsonResult(
          page(
            rows as unknown as Record<string, unknown>[],
            offset,
            features.length,
            offset + limit < features.length,
          ),
        );
      },
    ),
  );

  server.registerTool(
    "kweli_resolve_hierarchy",
    {
      title: "Preview a point's place hierarchy",
      description:
        "Reverse-geocode a point with Nominatim and match it against the seeded administrative areas " +
        "(placesGeo), to preview which country, province and containing place a place there would be " +
        "assigned. Read-only.",
      inputSchema: z.object({ lat: latSchema, lng: lngSchema }),
      outputSchema: z.object({
        countryId: z.string().nullable(),
        countryCode: z.string().nullable(),
        provinceId: z.string().nullable(),
        containedInPlaceId: z.string().nullable(),
        countryName: z.string().nullable(),
        provinceName: z.string().nullable(),
        cityName: z.string().nullable(),
      }),
      annotations: READ_EXTERNAL,
    },
    guarded("kweli_resolve_hierarchy", async ({ lat, lng }) => {
      const client = await mongo();
      const result = await resolveHierarchy(
        { endpoint: NOMINATIM_ENDPOINT, fetchImpl: timedFetch },
        client.db(DB.places),
        lat,
        lng,
      );
      return jsonResult({ ...result });
    }),
  );

  const GEO_TYPES = [
    "continent",
    "country",
    "province",
    "city",
    "town",
    "village",
    "district",
    "region",
  ] as const;

  server.registerTool(
    "kweli_list_geo_areas",
    {
      title: "List seeded administrative areas",
      description:
        "List the administrative areas seeded in placesGeo, by type (continent, country, province, city, " +
        "town, village, district, region), optionally under one parent. Omit geoType for a count per type. " +
        "Use to find an adminPlaceId for kweli_seed_region, or a country id for a bulk seed. Sorted by name; paginated.",
      inputSchema: z.object({
        geoType: z
          .enum(GEO_TYPES)
          .optional()
          .describe(
            "Admin level to list. Omit to get counts across all types.",
          ),
        parentPlaceId: idSchema(
          "Only the children of this placesGeo id.",
        ).optional(),
        limit: limitSchema(100, 20),
        offset: offsetSchema,
      }),
      outputSchema: z.object({
        summary: z
          .array(
            z.object({
              geoType: z.string().nullable(),
              count: z.number().int(),
            }),
          )
          .optional(),
        total: z.number().int().nullable().optional(),
        count: z.number().int().optional(),
        offset: z.number().int().optional(),
        items: z.array(looseDoc).optional(),
        has_more: z.boolean().optional(),
        next_offset: z.number().int().optional(),
        truncated: z.boolean().optional(),
      }),
      annotations: READ,
    },
    guarded(
      "kweli_list_geo_areas",
      async ({ geoType, parentPlaceId, limit, offset }) => {
        const client = await mongo();
        const col = client.db(DB.places).collection(COLLECTION.placesGeo);
        if (!geoType) {
          const counts = await col
            .aggregate(
              [
                { $group: { _id: "$geoType", count: { $sum: 1 } } },
                { $sort: { count: -1 } },
              ],
              { maxTimeMS },
            )
            .toArray();
          return jsonResult({
            summary: counts.map((c) => ({
              geoType: (c._id as string | null) ?? null,
              count: Number(c.count),
            })),
          });
        }
        const filter: Record<string, unknown> = { geoType };
        if (parentPlaceId) filter.parentPlaceId = parentPlaceId;
        const [total, docs] = await Promise.all([
          col.countDocuments(filter, { maxTimeMS }),
          col
            .find(filter, {
              projection: {
                _id: 1,
                name: 1,
                geoType: 1,
                isoCode: 1,
                parentPlaceId: 1,
                population: 1,
              },
              sort: { name: 1 },
              skip: offset,
              limit,
              maxTimeMS,
            })
            .toArray(),
        ]);
        return jsonResult(
          page(
            docs as Record<string, unknown>[],
            offset,
            total,
            offset + docs.length < total,
          ),
        );
      },
    ),
  );

  // ---- public graph reads ----

  // The places map MCP App view: hosts that support MCP Apps render
  // kweli_search_places results with it (see ./places-app.ts).
  const uiMeta = { ui: { csp: PLACES_APP_CSP, prefersBorder: false } };
  server.registerResource(
    "places-map",
    PLACES_APP_URI,
    {
      title: "Kweli places map",
      description:
        "Map of kweli_search_places results with place cards; selecting one opens its Kweli profile card.",
      mimeType: PLACES_APP_MIME,
      _meta: uiMeta,
    },
    async () => ({
      contents: [
        {
          uri: PLACES_APP_URI,
          mimeType: PLACES_APP_MIME,
          text: PLACES_APP_HTML,
          _meta: uiMeta,
        },
      ],
    }),
  );

  server.registerTool(
    "kweli_search_places",
    {
      title: "Search places",
      description:
        "Search the Mukoko knowledge graph for places (businesses, parks, schools, NGOs, media, " +
        "government offices, landmarks: every entity type) by name and/or city. Returns compact rows: " +
        "id, name, type, category, area, country, rating, verification tier, coordinates, the linked " +
        "organization and next events where there are any, and a Kweli link. Use first; " +
        "then kweli_get_place for one record's full detail. Name matching is a case-insensitive " +
        "substring. City matches from the start: the city in the place's address or, when it has none, " +
        "the town, district or province it is in. Paginated.",
      inputSchema: z.object({
        query: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe("Part of the place's name, e.g. 'Musika'."),
        city: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe("City the place is in, e.g. 'Harare'."),
        limit: limitSchema(20, 10),
        offset: offsetSchema,
      }),
      outputSchema: z.object({
        query: z.string().nullable(),
        city: z.string().nullable(),
        ...pageOutput(placeRowSchema),
        places: z
          .array(placeRowSchema)
          .describe("Same rows as items (read by the places map view)."),
      }),
      annotations: READ,
      _meta: { ui: { resourceUri: PLACES_APP_URI } },
    },
    guarded("kweli_search_places", async ({ query, city, limit, offset }) => {
      const client = await mongo();
      const filter: Record<string, unknown> = { ...SHOWN };
      if (query) filter.name = { $regex: escapeRegex(query), $options: "i" };
      if (city)
        Object.assign(
          filter,
          await cityFilter(
            client,
            { $regex: `^${escapeRegex(city)}`, $options: "i" },
            maxTimeMS,
          ),
        );
      const docs = await client
        .db(DB.places)
        .collection<PlaceDoc>(COLLECTION.places)
        .find(filter, { skip: offset, limit: limit + 1, maxTimeMS })
        .toArray();
      const hasMore = docs.length > limit;
      const shown = docs.slice(0, limit);
      const [contexts, links] = await Promise.all([
        placeContexts(client, shown, maxTimeMS),
        placeLinks(client, shown, EVENTS_PER_ROW, maxTimeMS),
      ]);
      const rows = shown.map((doc, i) =>
        placeRow(doc, contexts[i]!, links[i]!, env),
      );
      const body = page(rows, offset, null, hasMore, {
        query: query ?? null,
        city: city ?? null,
      });
      return jsonResult({ ...body, places: body.items });
    }),
  );

  server.registerTool(
    "kweli_get_place",
    {
      title: "Get a place",
      description:
        "Fetch one place by its id or slug: name, type, category, description, address, area, country, " +
        "coordinates, Plus Code, directions link, phone, email and website when present, rating, verification " +
        "tier, the organization on record for it, the Mukoko Events coming up there, and the Kweli " +
        "verification link. Use after kweli_search_places.",
      inputSchema: z.object({
        id: idSchema("The place's id or slug, from kweli_search_places."),
      }),
      outputSchema: z.object({
        id: z.string(),
        name: z.string(),
        type: z.array(z.string()).nullable(),
        description: z.string().nullable(),
        address: looseDoc.nullable(),
        ...placeContextSchema,
        plusCode: z.string().nullable(),
        directionsUrl: z.string().nullable(),
        geo: z.object({ lat: z.number(), lng: z.number() }).nullable(),
        phone: z.string().optional(),
        email: z
          .string()
          .optional()
          .describe("The address the place itself publishes."),
        website: z.string().optional(),
        rating: z.unknown().nullable(),
        verification: verificationSchema,
        ...placeLinksSchema,
        verifyUrl: z.string(),
        url: z.string(),
      }),
      annotations: READ,
    },
    guarded("kweli_get_place", async ({ id }) => {
      const client = await mongo();
      const col = client.db(DB.places).collection<PlaceDoc>(COLLECTION.places);
      const doc =
        (await col.findOne({ _id: id }, { maxTimeMS })) ??
        (await col.findOne({ slug: id }, { maxTimeMS }));
      if (!doc || isHidden(doc)) {
        throw new ToolError(
          `kweli_get_place: no place with id or slug '${id}'. Find it with kweli_search_places first.`,
        );
      }
      const [[context], [links]] = await Promise.all([
        placeContexts(client, [doc], maxTimeMS),
        placeLinks(client, [doc], EVENTS_PER_PLACE, maxTimeMS),
      ]);
      const { url, ...where } = context!;
      const geo = doc.geo?.coordinates
        ? { lat: doc.geo.coordinates[1], lng: doc.geo.coordinates[0] }
        : null;
      return jsonResult({
        id: String(doc._id),
        name: doc.name,
        type: doc.placeType ?? null,
        description: doc.description ?? doc.content?.description ?? null,
        address: (doc.address as Record<string, unknown> | undefined) ?? null,
        ...where,
        plusCode: doc.plusCode ?? null,
        directionsUrl: geo ? directionsUrl(geo.lat, geo.lng) : null,
        geo,
        ...(doc.telephone ? { phone: doc.telephone } : {}),
        ...(doc.email ? { email: doc.email } : {}),
        ...(doc.url ? { website: doc.url } : {}),
        rating: doc.discovery?.aggregateRating ?? null,
        verification: verificationOf(doc),
        ...links!,
        verifyUrl: verifyPlaceUrl(String(doc._id)),
        url,
      });
    }),
  );

  server.registerTool(
    "kweli_get_organization",
    {
      title: "Get an organization",
      description:
        "Fetch the public trust profile of an organization (the entity that operates places) by id or " +
        "slug: name, legal name, entity type, verification tier, Ubuntu trust score, and how many active " +
        "places it operates.",
      inputSchema: z.object({ id: idSchema("The organization's id or slug.") }),
      outputSchema: z.object({
        id: z.string(),
        name: z.string(),
        legalName: z.string().nullable(),
        slug: z.string().nullable(),
        entityType: z.string().nullable(),
        schemaOrgType: z.string().nullable(),
        placeCount: z.number().int(),
        verification: verificationSchema,
        ubuntuScore: z.number().nullable(),
        verifyUrl: z.string(),
      }),
      annotations: READ,
    },
    guarded("kweli_get_organization", async ({ id }) => {
      const client = await mongo();
      const entities = client
        .db(DB.entity)
        .collection<EntityDoc>(COLLECTION.entities);
      const doc =
        (await entities.findOne({ _id: id }, { maxTimeMS })) ??
        (await entities.findOne({ slug: id }, { maxTimeMS }));
      if (!doc || isHidden(doc)) {
        throw new ToolError(
          `kweli_get_organization: no organization with id or slug '${id}'. A place's owner id is in kweli_get_place's result.`,
        );
      }
      const placeCount = await client
        .db(DB.places)
        .collection(COLLECTION.places)
        .countDocuments(
          { ownerEntityId: doc._id, isActive: { $ne: false } },
          { maxTimeMS },
        );
      return jsonResult({
        id: String(doc._id),
        name: doc.name,
        legalName: doc.legalName ?? null,
        slug: doc.slug ?? null,
        entityType: doc.entityType ?? null,
        schemaOrgType: doc.schemaOrgType ?? null,
        placeCount,
        verification: verificationOf(doc),
        ubuntuScore: doc.bundu?.trustSignals?.ubuntuScore ?? null,
        verifyUrl: verifyEntityUrl(String(doc._id)),
      });
    }),
  );

  server.registerTool(
    "kweli_get_verification",
    {
      title: "Get verification status",
      description:
        "Return the verification tier of a place OR an organization on the 5-tier Mukoko ladder " +
        "(0 unverified, 1 community/Terracotta, 2 otp/Cobalt 'Contact Verified', 3 government/Gold, " +
        "4 licensed/Tanzanite), plus the Kweli verification link. Pass exactly one of placeId or entityId.",
      inputSchema: z.object({
        placeId: idSchema("A place id.").optional(),
        entityId: idSchema("An organization id.").optional(),
      }),
      outputSchema: z.object({
        kind: z.enum(["place", "organization"]),
        id: z.string(),
        name: z.string(),
        tier: z.number().int(),
        label: z.string(),
        tierName: z.string(),
        mineral: z.string().nullable(),
        verified: z.boolean(),
        verifyUrl: z.string(),
      }),
      annotations: READ,
    },
    guarded("kweli_get_verification", async ({ placeId, entityId }) => {
      if (Boolean(placeId) === Boolean(entityId)) {
        throw new ToolError(
          "kweli_get_verification: pass exactly one of placeId or entityId.",
        );
      }
      const client = await mongo();
      if (entityId) {
        const doc = await client
          .db(DB.entity)
          .collection<EntityDoc>(COLLECTION.entities)
          .findOne({ _id: entityId }, { maxTimeMS });
        if (!doc || isHidden(doc)) {
          throw new ToolError(
            `kweli_get_verification: no organization with id '${entityId}'.`,
          );
        }
        const v = verificationOf(doc);
        return jsonResult({
          kind: "organization" as const,
          id: String(doc._id),
          name: doc.name,
          ...v,
          verified: v.tier > 0,
          verifyUrl: verifyEntityUrl(String(doc._id)),
        });
      }
      const doc = await client
        .db(DB.places)
        .collection<PlaceDoc>(COLLECTION.places)
        .findOne({ _id: placeId! }, { maxTimeMS });
      if (!doc || isHidden(doc)) {
        throw new ToolError(
          `kweli_get_verification: no place with id '${placeId}'. Find it with kweli_search_places first.`,
        );
      }
      const v = verificationOf(doc);
      return jsonResult({
        kind: "place" as const,
        id: String(doc._id),
        name: doc.name,
        ...v,
        verified: v.tier > 0,
        verifyUrl: verifyPlaceUrl(String(doc._id)),
      });
    }),
  );

  server.registerTool(
    "kweli_get_open_stats",
    {
      title: "Get open graph statistics",
      description:
        "Open aggregates over the whole graph: total active places, the top 20 countries and top 10 " +
        "cities by place count, and place and organization counts per verification tier.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        totalPlaces: z.number().int(),
        byCountry: z.array(
          z.object({
            countryId: z.string().nullable(),
            count: z.number().int(),
          }),
        ),
        topCities: z.array(
          z.object({ city: z.string().nullable(), count: z.number().int() }),
        ),
        placesByTier: z.array(
          z.object({ tier: z.number().int(), count: z.number().int() }),
        ),
        organizationsByTier: z.array(
          z.object({ tier: z.number().int(), count: z.number().int() }),
        ),
      }),
      annotations: READ,
    },
    guarded("kweli_get_open_stats", async () => {
      const client = await mongo();
      const places = client.db(DB.places).collection(COLLECTION.places);
      const entities = client.db(DB.entity).collection(COLLECTION.entities);
      const active = { $match: { isActive: { $ne: false } } };
      const byTier = [
        {
          $group: {
            _id: { $ifNull: ["$bundu.verificationTier", 0] },
            count: { $sum: 1 },
          },
        },
        { $sort: { _id: 1 } },
      ];
      const [total, byCountry, topCities, placeTiers, orgTiers] =
        await Promise.all([
          places.countDocuments({ isActive: { $ne: false } }, { maxTimeMS }),
          places
            .aggregate(
              [
                active,
                { $group: { _id: "$hierarchy.countryId", count: { $sum: 1 } } },
                { $sort: { count: -1 } },
                { $limit: 20 },
              ],
              { maxTimeMS },
            )
            .toArray(),
          places
            .aggregate(
              [
                active,
                { $group: { _id: "$address.city", count: { $sum: 1 } } },
                { $sort: { count: -1 } },
                { $limit: 10 },
              ],
              { maxTimeMS },
            )
            .toArray(),
          places.aggregate(byTier, { maxTimeMS }).toArray(),
          entities.aggregate(byTier, { maxTimeMS }).toArray(),
        ]);
      const tiers = (rows: { _id: unknown; count: unknown }[]) =>
        rows.map((r) => ({ tier: Number(r._id) || 0, count: Number(r.count) }));
      return jsonResult({
        totalPlaces: total,
        byCountry: byCountry.map((r) => ({
          countryId: (r._id as string | null) ?? null,
          count: Number(r.count),
        })),
        topCities: topCities.map((r) => ({
          city: (r._id as string | null) ?? null,
          count: Number(r.count),
        })),
        placesByTier: tiers(placeTiers as never),
        organizationsByTier: tiers(orgTiers as never),
      });
    }),
  );

  return server;
}
