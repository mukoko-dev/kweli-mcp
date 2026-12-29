/**
 * What is linked to a place: the organisation on record for it
 * (`places.ownerEntityId` → `entity.entities`), whether anybody has claimed it
 * (`entity.representativeClaims`) and the events coming up there
 * (`events.placeId` → `places._id`).
 *
 * Both are matched by record id and never by name: many venues share a name,
 * and an event shown at the wrong one sends people to the wrong place. A
 * place with nothing linked says nothing.
 *
 * Read-only. If a lookup fails, the caller still answers, without it.
 */

import type { MongoClient } from "mongodb";
import { BUNDU_COMMONS_ID, COLLECTION, DB, tierSpec } from "@kweli-mcp/mongo";

const EVENTS_URL = "https://events.mukoko.com/events";
/** The account that hosts Mukoko's own listings until the organiser claims them. */
const LISTINGS_ENTITY_ID = "7c1e4b52-3d0a-4f86-9b67-2ea85d1f90c4";
/** Upper bound on the events read for one page of places. */
const MAX_EVENTS_READ = 200;

/** The parts of a place document this module reads. */
export interface LinkedPlaceRef {
  _id: string;
  ownerEntityId?: string;
  sourceProvenance?: { importedFrom?: string | null } | null;
}

interface EntityDoc {
  _id: string;
  name?: string;
  entityType?: string;
  isActive?: boolean;
  isPrivateByDefault?: boolean;
  primaryPlaceId?: string | null;
  bundu?: { verificationTier?: number } | null;
  sourceProvenance?: { mirroredFrom?: string | null } | null;
}

interface EventDoc {
  _id: string;
  name: string;
  placeId?: string | null;
  startDate: Date;
  endDate: Date;
  eventStatus?: string;
  organizerEntityId?: string | null;
  primaryHostEntityId?: string | null;
  hostEntityIds?: string[] | null;
  location?: { timezone?: string | null } | null;
  mukoko?: {
    timeTba?: boolean;
    claim?: { status?: string; organiserName?: string | null } | null;
  } | null;
}

export interface LinkedOrganization {
  id: string;
  name: string;
  tier: number;
  tierName: string;
}

export interface LinkedEvent {
  id: string;
  name: string;
  /** ISO 8601 in UTC, or the date alone while the time isn't confirmed. */
  start: string;
  end: string;
  timeConfirmed: boolean;
  timezone: string | null;
  /** schema.org's word for a change of plan, e.g. 'EventPostponed'. */
  status?: string;
  organizer?: { id?: string; name: string };
  url: string;
}

export interface PlaceLinks {
  organization?: LinkedOrganization;
  /** Only when it is known that nobody has claimed the place. */
  unclaimed?: true;
  events?: LinkedEvent[];
}

/** An organisation people may see: not a person, a family or a closed record. */
function isPublic(entity: EntityDoc | undefined): entity is EntityDoc {
  return Boolean(
    entity?.name &&
    entity.isActive !== false &&
    !entity.isPrivateByDefault &&
    entity.entityType !== "family",
  );
}

async function entitiesById(
  client: MongoClient,
  ids: Iterable<string | null | undefined>,
  maxTimeMS: number,
): Promise<Map<string, EntityDoc>> {
  const wanted = [...new Set(ids)].filter((id): id is string => Boolean(id));
  if (wanted.length === 0) return new Map();
  const docs = await client
    .db(DB.entity)
    .collection<EntityDoc>(COLLECTION.entities)
    .find(
      { _id: { $in: wanted } },
      {
        projection: {
          name: 1,
          entityType: 1,
          isActive: 1,
          isPrivateByDefault: 1,
          primaryPlaceId: 1,
          "bundu.verificationTier": 1,
          "sourceProvenance.mirroredFrom": 1,
        },
        maxTimeMS,
      },
    )
    .toArray();
  return new Map(docs.map((d) => [d._id, d]));
}

/**
 * The place's organisation. Bundu Commons only looks after places nobody
 * owns. And a place that arrived in an organisation's import carries that
 * organisation as its owner without being run by it (a tour company's list of
 * national parks), unless the organisation names the place as its own.
 */
function organizationOf(
  place: LinkedPlaceRef,
  entity: EntityDoc | undefined,
): LinkedOrganization | undefined {
  if (!isPublic(entity) || entity._id === BUNDU_COMMONS_ID) return undefined;
  if (
    place.sourceProvenance?.importedFrom &&
    entity.primaryPlaceId !== place._id
  )
    return undefined;
  const tier = Number(entity.bundu?.verificationTier) || 0;
  return {
    id: entity._id,
    name: entity.name!,
    tier,
    tierName: tierSpec(tier).name,
  };
}

/**
 * Whether the record shows that nobody runs this place on Kweli: the commons
 * look after it, it came in somebody else's import, or its organisation was
 * made from the same map data as the place itself.
 */
function hasNoOwner(
  place: LinkedPlaceRef,
  entity: EntityDoc | undefined,
): boolean {
  if (!place.ownerEntityId || place.ownerEntityId === BUNDU_COMMONS_ID)
    return true;
  if (!entity) return false;
  if (entity.sourceProvenance?.mirroredFrom === "osm") return true;
  return Boolean(
    place.sourceProvenance?.importedFrom && entity.primaryPlaceId !== place._id,
  );
}

/** The places with an approved claim, or null when that can't be read. */
async function claimedAmong(
  client: MongoClient,
  placeIds: string[],
  maxTimeMS: number,
): Promise<Set<string> | null> {
  try {
    const claims = await client
      .db(DB.entity)
      .collection<{ placeId: string; status: string }>(COLLECTION.claims)
      .find(
        {
          placeId: { $in: placeIds },
          status: { $in: ["approved", "active"] },
        },
        { projection: { placeId: 1 }, maxTimeMS },
      )
      .toArray();
    return new Set(claims.map((c) => c.placeId));
  } catch (error) {
    console.error("[kweli-mcp] place claims lookup failed:", error);
    return null;
  }
}

/** Published, open to everyone, not called off and not over yet. */
function upcomingAt(placeIds: string[], now: Date) {
  return {
    placeId: { $in: placeIds },
    status: { $in: ["published", "live"] },
    eventStatus: { $ne: "EventCancelled" },
    "mukoko.visibility": { $ne: "private" },
    isActive: { $ne: false },
    endDate: { $gte: now },
  };
}

const organizerIds = (event: EventDoc) =>
  [
    event.organizerEntityId,
    event.primaryHostEntityId,
    ...(event.hostEntityIds ?? []),
  ].filter((id): id is string => Boolean(id) && id !== LISTINGS_ENTITY_ID);

/**
 * Who organises an event: its first linked organisation that people may see.
 * A listing nobody has claimed yet has none, so it is the organiser's name
 * as the event's own page gives it, with no id.
 */
function organizerOf(
  event: EventDoc,
  entities: Map<string, EntityDoc>,
): LinkedEvent["organizer"] {
  for (const id of organizerIds(event)) {
    const entity = entities.get(id);
    if (isPublic(entity)) return { id, name: entity.name! };
  }
  const claim = event.mukoko?.claim;
  const name =
    claim?.status === "unclaimed" ? claim.organiserName?.trim() : null;
  return name ? { name } : undefined;
}

/** The calendar day of an instant where the event is, as YYYY-MM-DD. */
function dayAt(date: Date, timezone: string | null): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone ?? "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10); // a time zone this runtime lacks
  }
}

function linkedEvent(
  event: EventDoc,
  entities: Map<string, EntityDoc>,
): LinkedEvent {
  const timezone = event.location?.timezone ?? null;
  // While the time isn't confirmed the event stores noon as a stand-in.
  const timeConfirmed = !event.mukoko?.timeTba;
  const when = (date: Date) =>
    timeConfirmed ? date.toISOString() : dayAt(date, timezone);
  const organizer = organizerOf(event, entities);
  return {
    id: event._id,
    name: event.name,
    start: when(event.startDate),
    end: when(event.endDate),
    timeConfirmed,
    timezone,
    ...(event.eventStatus && event.eventStatus !== "EventScheduled"
      ? { status: event.eventStatus }
      : {}),
    ...(organizer ? { organizer } : {}),
    url: `${EVENTS_URL}/${encodeURIComponent(event._id)}`,
  };
}

async function eventsByPlace(
  client: MongoClient,
  placeIds: string[],
  perPlace: number,
  maxTimeMS: number,
): Promise<Map<string, LinkedEvent[]>> {
  const docs = await client
    .db(DB.events)
    .collection<EventDoc>(COLLECTION.events)
    .find(upcomingAt(placeIds, new Date()), {
      projection: {
        name: 1,
        placeId: 1,
        startDate: 1,
        endDate: 1,
        eventStatus: 1,
        organizerEntityId: 1,
        primaryHostEntityId: 1,
        hostEntityIds: 1,
        "location.timezone": 1,
        "mukoko.timeTba": 1,
        "mukoko.claim.status": 1,
        "mukoko.claim.organiserName": 1,
      },
      sort: { startDate: 1 },
      limit: MAX_EVENTS_READ,
      maxTimeMS,
    })
    .toArray();
  const byPlace = new Map<string, EventDoc[]>();
  for (const doc of docs) {
    const here = byPlace.get(doc.placeId!) ?? [];
    if (here.length < perPlace) byPlace.set(doc.placeId!, [...here, doc]);
  }
  const shown = [...byPlace.values()].flat();
  const entities = await orNothing("event organisers", () =>
    entitiesById(client, shown.flatMap(organizerIds), maxTimeMS),
  );
  return new Map(
    [...byPlace].map(([id, events]) => [
      id,
      events.map((e) => linkedEvent(e, entities)),
    ]),
  );
}

async function orNothing<V>(
  what: string,
  read: () => Promise<Map<string, V>>,
): Promise<Map<string, V>> {
  try {
    return await read();
  } catch (error) {
    console.error(`[kweli-mcp] ${what} lookup failed:`, error);
    return new Map();
  }
}

/** One set of links per place, in the same order. Never throws. */
export async function placeLinks(
  client: MongoClient,
  places: LinkedPlaceRef[],
  eventsPerPlace: number,
  maxTimeMS: number,
): Promise<PlaceLinks[]> {
  if (places.length === 0) return [];
  const [owners, claimed, events] = await Promise.all([
    orNothing("place organisation", () =>
      entitiesById(
        client,
        places
          .map((p) => p.ownerEntityId)
          .filter((id) => id !== BUNDU_COMMONS_ID),
        maxTimeMS,
      ),
    ),
    claimedAmong(
      client,
      places.map((p) => p._id),
      maxTimeMS,
    ),
    orNothing("place events", () =>
      eventsByPlace(
        client,
        places.map((p) => p._id),
        eventsPerPlace,
        maxTimeMS,
      ),
    ),
  ]);
  return places.map((place) => {
    const owner = owners.get(place.ownerEntityId ?? "");
    const organization = organizationOf(place, owner);
    const unclaimed =
      claimed !== null && !claimed.has(place._id) && hasNoOwner(place, owner);
    const here = events.get(place._id);
    return {
      ...(organization ? { organization } : {}),
      ...(unclaimed ? { unclaimed } : {}),
      ...(here ? { events: here } : {}),
    };
  });
}
