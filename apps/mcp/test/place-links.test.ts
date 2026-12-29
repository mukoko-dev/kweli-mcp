import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MongoClient } from "mongodb";
import { BUNDU_COMMONS_ID } from "@kweli-mcp/mongo";
import { placeLinks, type LinkedPlaceRef } from "../src/place-links";

type Doc = Record<string, unknown>;
const LISTINGS = "7c1e4b52-3d0a-4f86-9b67-2ea85d1f90c4";
const NOW = new Date("2026-12-23T00:00:00Z");

const get = (doc: Doc, key: string) =>
  key.split(".").reduce<unknown>((v, k) => (v as Doc | undefined)?.[k], doc) ??
  null;

/** Just the operators the module uses, with MongoDB's "missing equals null". */
function matches(doc: Doc, filter: Doc): boolean {
  return Object.entries(filter).every(([key, cond]) => {
    const value = get(doc, key);
    const c = cond as { $in?: unknown[]; $ne?: unknown; $gte?: Date };
    if (c.$in && !c.$in.includes(value)) return false;
    if ("$ne" in c && value === c.$ne) return false;
    if (c.$gte && !((value as Date) >= c.$gte)) return false;
    return true;
  });
}

function fake(entities: Doc[], events: Doc[], down: string[] = []) {
  const reads: string[] = [];
  const client = {
    db: () => ({
      collection: (name: string) => ({
        find: (filter: Doc) => ({
          toArray: async () => {
            reads.push(name);
            if (down.includes(name)) throw new Error("down");
            return (name === "events" ? events : entities)
              .filter((d) => matches(d, filter))
              .sort((a, b) => Number(a.startDate) - Number(b.startDate));
          },
        }),
      }),
    }),
  } as unknown as MongoClient;
  return { client, reads };
}

const org = (_id: string, more: Doc = {}) => ({
  _id,
  name: `Org ${_id}`,
  entityType: "organization",
  isActive: true,
  ...more,
});
const event = (_id: string, more: Doc = {}) => ({
  _id,
  name: `Event ${_id}`,
  placeId: "hall",
  status: "published",
  eventStatus: "EventScheduled",
  startDate: new Date("2026-12-31T18:00:00Z"),
  endDate: new Date("2027-01-01T02:00:00Z"),
  primaryHostEntityId: "host",
  hostEntityIds: ["host"],
  location: { name: "The Hall", timezone: "Africa/Harare" },
  mukoko: { visibility: "public" },
  ...more,
});
const hall: LinkedPlaceRef = { _id: "hall", ownerEntityId: "owner" };
const linksOf = async (
  client: MongoClient,
  place: LinkedPlaceRef = hall,
  perPlace = 10,
) => (await placeLinks(client, [place], perPlace, 1000))[0]!;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("placeLinks: the organisation", () => {
  it("is the place's owner, with its own tier in words", async () => {
    const { client } = fake(
      [org("owner", { bundu: { verificationTier: 3 } })],
      [],
    );
    expect(await linksOf(client)).toEqual({
      organization: {
        id: "owner",
        name: "Org owner",
        tier: 3,
        tierName: "Government verified",
      },
    });
  });

  it("is left out when it is a custodian, private, a family, closed or missing", async () => {
    const commons = { _id: "hall", ownerEntityId: BUNDU_COMMONS_ID };
    expect(
      await linksOf(fake([org(BUNDU_COMMONS_ID)], []).client, commons),
    ).toEqual({ unclaimed: true });
    for (const more of [
      { isPrivateByDefault: true },
      { entityType: "family" },
      { isActive: false },
    ])
      expect(await linksOf(fake([org("owner", more)], []).client)).toEqual({});
    expect(await linksOf(fake([], []).client)).toEqual({});
  });

  it("is not the organisation whose import the place came in", async () => {
    const park = { ...hall, sourceProvenance: { importedFrom: "tour-seed" } };
    expect(await linksOf(fake([org("owner")], []).client, park)).toEqual({
      unclaimed: true,
    });
    const its = org("owner", { primaryPlaceId: "hall" });
    expect(await linksOf(fake([its], []).client, park)).toHaveProperty(
      "organization.id",
      "owner",
    );
  });
});

describe("placeLinks: a place nobody has claimed", () => {
  const unclaimed = async (
    client: MongoClient,
    place: LinkedPlaceRef = hall,
  ) => (await linksOf(client, place)).unclaimed;
  const standIn = org("owner", { sourceProvenance: { mirroredFrom: "osm" } });

  it("is one whose organisation came from the map with it, or that has none", async () => {
    expect(await unclaimed(fake([standIn], []).client)).toBe(true);
    expect(await unclaimed(fake([], []).client, { _id: "hall" })).toBe(true);
    expect(await unclaimed(fake([org("owner")], []).client)).toBeUndefined();
  });

  it("is not one with an approved claim, and a waiting claim changes nothing", async () => {
    const claim = (status: string) => ({ _id: "c", placeId: "hall", status });
    expect(
      await unclaimed(fake([standIn, claim("approved")], []).client),
    ).toBeUndefined();
    expect(
      await unclaimed(fake([standIn, claim("submitted")], []).client),
    ).toBe(true);
  });

  it("says nothing when the claims or the owner can't be read", async () => {
    for (const down of ["representativeClaims", "entities"])
      expect(
        await unclaimed(fake([standIn], [], [down]).client),
      ).toBeUndefined();
  });
});

describe("placeLinks: the events", () => {
  it("are matched by the place's id, never by the venue's name", async () => {
    const { client } = fake(
      [org("host")],
      [
        event("here"),
        event("elsewhere", { placeId: "other-hall" }),
        event("unlinked", { placeId: null }),
      ],
    );
    expect(await linksOf(client)).toEqual({
      events: [
        {
          id: "here",
          name: "Event here",
          start: "2026-12-31T18:00:00.000Z",
          end: "2027-01-01T02:00:00.000Z",
          timeConfirmed: true,
          timezone: "Africa/Harare",
          organizer: { id: "host", name: "Org host" },
          url: "https://events.mukoko.com/events/here",
        },
      ],
    });
  });

  it("say nothing at all when none is linked", async () => {
    const { client } = fake([], [event("unlinked", { placeId: null })]);
    expect(await linksOf(client)).toEqual({});
  });

  it("leave out drafts, private, cancelled and finished ones", async () => {
    const { client } = fake(
      [],
      [
        event("draft", { status: "draft" }),
        event("private", { mukoko: { visibility: "private" } }),
        event("cancelled", { eventStatus: "EventCancelled" }),
        event("over", { endDate: new Date("2026-12-22T00:00:00Z") }),
        event("on-now", { startDate: new Date("2026-12-20T00:00:00Z") }),
      ],
    );
    const { events } = await linksOf(client);
    expect(events!.map((e) => e.id)).toEqual(["on-now"]);
  });

  it("give only the date, where the event is, while the time isn't confirmed", async () => {
    const { client } = fake(
      [],
      [
        event("tba", {
          // Late in Accra, already the next day in Harare.
          startDate: new Date("2026-12-30T23:00:00Z"),
          eventStatus: "EventPostponed",
          mukoko: { timeTba: true },
        }),
      ],
    );
    const { events } = await linksOf(client);
    expect(events![0]).toMatchObject({
      start: "2026-12-31",
      timeConfirmed: false,
      status: "EventPostponed",
    });
  });

  it("name the real organiser of a listing, not the listings account", async () => {
    const listing = {
      primaryHostEntityId: LISTINGS,
      hostEntityIds: [LISTINGS],
      mukoko: { claim: { status: "unclaimed", organiserName: "Jazz Club" } },
    };
    const entities = [
      org(LISTINGS),
      org("club"),
      org("person", { isPrivateByDefault: true }),
    ];
    const organizer = async (more: Doc) =>
      (
        await linksOf(
          fake(entities, [event("e", { ...listing, ...more })]).client,
        )
      ).events![0]!.organizer;
    expect(await organizer({})).toEqual({ name: "Jazz Club" });
    // Once the organiser is linked, in whichever field, it is that record.
    const linked = { id: "club", name: "Org club" };
    expect(await organizer({ organizerEntityId: "club" })).toEqual(linked);
    expect(await organizer({ hostEntityIds: [LISTINGS, "club"] })).toEqual(
      linked,
    );
    expect(
      await organizer({ organizerEntityId: "person", mukoko: {} }),
    ).toBeUndefined();
  });

  it("stay within the number asked for, soonest first", async () => {
    const days = [5, 2, 9, 3].map((d) =>
      event(`d${d}`, {
        startDate: new Date(Date.UTC(2027, 0, d)),
        endDate: new Date(Date.UTC(2027, 0, d + 1)),
      }),
    );
    const { events } = await linksOf(fake([], days).client, hall, 3);
    expect(events!.map((e) => e.id)).toEqual(["d2", "d3", "d5"]);
  });
});

describe("placeLinks: when a read fails", () => {
  it("still answers with the rest", async () => {
    const { client } = fake([org("owner")], [event("e")], ["events"]);
    expect(await linksOf(client)).toHaveProperty("organization");
    const other = fake([org("owner")], [event("e")], ["entities"]);
    expect((await linksOf(other.client)).events).toHaveLength(1);
  });

  it("reads nothing for no places", async () => {
    const { client, reads } = fake([], []);
    expect(await placeLinks(client, [], 3, 1000)).toEqual([]);
    expect(reads).toEqual([]);
  });
});
