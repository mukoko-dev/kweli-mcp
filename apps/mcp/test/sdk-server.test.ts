// SDK-level tests for the Kweli MCP (server.ts + mcp-handler.ts).
//
// A real MCP SDK `Client` talks to the real handler over the SDK's own
// Streamable HTTP client transport, whose `fetch` is routed into the
// handler, so these tests see what any MCP client sees: tools/list, typed
// results with structuredContent, pagination and isError results. Mongo is a
// small in-memory fake injected through `createKweliMcpHandler({ mongo })`;
// the D1 ledger is a stub.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { MongoClient } from "mongodb";
import worker from "../src/index";
import { createKweliMcpHandler } from "../src/mcp-handler";
import { CHARACTER_LIMIT } from "../src/server";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

type Doc = Record<string, unknown>;

function matches(doc: Doc, filter: Doc): boolean {
  for (const [key, cond] of Object.entries(filter)) {
    if (key === "$or") {
      if (!(cond as Doc[]).some((f) => matches(doc, f))) return false;
      continue;
    }
    // As in MongoDB, a missing field equals null.
    const value =
      key
        .split(".")
        .reduce<unknown>((v, k) => (v as Doc | undefined)?.[k], doc) ?? null;
    if (cond && typeof cond === "object" && !Array.isArray(cond)) {
      const c = cond as Doc;
      if ("$in" in c && !(c.$in as unknown[]).includes(value)) return false;
      if ("$nin" in c && (c.$nin as unknown[]).includes(value)) return false;
      if ("$ne" in c && value === c.$ne) return false;
      if (
        "$regex" in c &&
        !new RegExp(String(c.$regex), String(c.$options ?? "")).test(
          String(value ?? ""),
        )
      )
        return false;
      if ("$near" in c) continue;
    } else if (value !== cond) return false;
  }
  return true;
}

function fakeMongo(data: Record<string, Record<string, Doc[]>>): MongoClient {
  return {
    db: (dbName: string) => ({
      collection: (name: string) => {
        const rows = () => data[dbName]?.[name] ?? [];
        return {
          find: (
            filter: Doc,
            opts: { skip?: number; limit?: number; sort?: Doc } = {},
          ) => ({
            toArray: async () => {
              let out = rows().filter((d) => matches(d, filter));
              if (opts.sort && "name" in opts.sort)
                out = [...out].sort((a, b) =>
                  String(a.name).localeCompare(String(b.name)),
                );
              const skip = opts.skip ?? 0;
              return out.slice(
                skip,
                opts.limit ? skip + opts.limit : undefined,
              );
            },
          }),
          findOne: async (filter: Doc) =>
            rows().find((d) => matches(d, filter)) ?? null,
          countDocuments: async (filter: Doc) =>
            rows().filter((d) => matches(d, filter)).length,
          // The shapes the server asks for: a count per group, of what a $match lets through.
          aggregate: (stages: Doc[]) => ({
            toArray: async () => {
              const { $match = {} } = stages.find((s) => "$match" in s) ?? {};
              const { _id } = stages.find((s) => "$group" in s)!.$group as Doc;
              const read = (doc: Doc, expr: unknown): unknown =>
                typeof expr === "string"
                  ? expr
                      .slice(1)
                      .split(".")
                      .reduce<unknown>(
                        (v, k) => (v as Doc | undefined)?.[k],
                        doc,
                      )
                  : "$ifNull" in (expr as Doc)
                    ? (read(doc, ((expr as Doc).$ifNull as unknown[])[0]) ??
                      ((expr as Doc).$ifNull as unknown[])[1])
                    : Object.fromEntries(
                        Object.entries(expr as Doc).map(([k, e]) => [
                          k,
                          read(doc, e),
                        ]),
                      );
              const groups = new Map<string, { _id: unknown; count: number }>();
              for (const doc of rows()) {
                if (!matches(doc, $match as Doc)) continue;
                const id = read(doc, _id);
                const key = JSON.stringify(id);
                const seen = groups.get(key) ?? { _id: id, count: 0 };
                seen.count++;
                groups.set(key, seen);
              }
              return [...groups.values()];
            },
          }),
        };
      },
    }),
  } as unknown as MongoClient;
}

const PLACES = Array.from({ length: 25 }, (_, i) => ({
  _id: `place-${String(i).padStart(2, "0")}`,
  name: `Musika Market ${i}`,
  slug: `musika-${i}`,
  placeType: ["Market"],
  address: { city: i % 2 ? "Harare" : "Bulawayo" },
  geo: { type: "Point", coordinates: [31.05, -17.83] },
  bundu: { verificationTier: i % 5 },
  ownerEntityId: "org-1",
  primaryCategoryId: "markets",
  hierarchy: { countryId: "zw" },
  content: { description: `Market number ${i}` },
  plusCode: "5GJH52C9+2C",
  isActive: true,
}));

const DATA = {
  places: {
    places: PLACES,
    placesGeo: [
      { _id: "zw", name: "Zimbabwe", geoType: "country", isoCode: "ZW" },
      { _id: "ke", name: "Kenya", geoType: "country", isoCode: "KE" },
      { _id: "ng", name: "Nigeria", geoType: "country", isoCode: "NG" },
    ],
    categories: [{ _id: "markets", name: "Markets", categorySlug: "markets" }],
  },
  entity: {
    entities: [
      {
        _id: "org-1",
        name: "Musika Traders",
        slug: "musika-traders",
        bundu: { verificationTier: 3 },
      },
    ],
  },
};

const D1_STUB = {
  prepare: () => ({
    bind: (taskId: string) => ({
      first: async () =>
        taskId === "task-1"
          ? {
              task_id: "task-1",
              status: "complete",
              places_created: 2,
              entities_created: 1,
              skipped: 0,
              notes: null,
              records: JSON.stringify([
                { placeId: "place-00", entityId: "org-1" },
                { placeId: "place-01" },
              ]),
              error: null,
              created_at: "2026-10-01T00:00:00Z",
              started_at: null,
              finished_at: null,
            }
          : null,
    }),
  }),
};

const ENV = { DB: D1_STUB, TELEMETRY_D1_DISABLED: "true" } as unknown as Env;
const CTX = {
  waitUntil: () => undefined,
  passThroughOnException: () => undefined,
} as unknown as ExecutionContext;
const handler = createKweliMcpHandler({ mongo: async () => fakeMongo(DATA) });

let client: Client | undefined;

async function connect(
  fetchImpl: (r: Request) => Promise<Response> = (r) =>
    handler.fetch(r, ENV, CTX),
): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(
    new URL("https://kweli.mukoko.com/mcp"),
    {
      fetch: (input, init) => fetchImpl(new Request(input, init)),
    },
  );
  client = new Client({ name: "kweli-sdk-test", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

afterEach(async () => {
  await client?.close();
  client = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const text = (r: { content: unknown }) =>
  (r.content as { text: string }[])[0]!.text;

// ---------------------------------------------------------------------------

describe("Kweli MCP through the SDK client", () => {
  it("says who it is: name, site, Kweli's own icon as PNG, and where to get help", async () => {
    const c = await connect();
    const info = c.getServerVersion()!;
    expect(info).toMatchObject({
      name: "kweli",
      websiteUrl: "https://kweli.mukoko.com",
    });
    expect(info.title).toContain("Mukoko Kweli");
    expect(info.description).toBeTruthy();
    expect(info.icons![0]).toEqual({
      src: "https://kweli.mukoko.com/icons/kweli-icon-192.png",
      mimeType: "image/png",
      sizes: ["192x192"],
    });
    expect(c.getInstructions()).toContain("https://kweli.mukoko.com/en/help");
  });

  it("lists 15 kweli_-prefixed tools, each with a title, all four annotations and an outputSchema", async () => {
    const { tools } = await (await connect()).listTools();
    expect(tools).toHaveLength(15);
    for (const tool of tools) {
      expect(tool.name, tool.name).toMatch(/^kweli_[a-z_]+$/);
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.description!.length, tool.name).toBeGreaterThan(60);
      expect(tool.outputSchema, tool.name).toBeDefined();
      for (const hint of [
        "readOnlyHint",
        "destructiveHint",
        "idempotentHint",
        "openWorldHint",
      ] as const) {
        expect(typeof tool.annotations?.[hint], `${tool.name}.${hint}`).toBe(
          "boolean",
        );
      }
    }
    const seed = tools.find((t) => t.name === "kweli_seed_region")!;
    expect(seed.annotations).toMatchObject({
      readOnlyHint: false,
      openWorldHint: true,
      idempotentHint: false,
    });
  });

  it("never exposes a caller-controlled upstream endpoint", async () => {
    const { tools } = await (await connect()).listTools();
    for (const name of ["kweli_overpass_lookup", "kweli_resolve_hierarchy"]) {
      const props =
        tools.find((t) => t.name === name)!.inputSchema.properties ?? {};
      expect(Object.keys(props), name).not.toContain("endpoint");
    }
  });

  it("logs what each Overpass server answered and tells the caller when it is turned away", async () => {
    const c = await connect();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("Not Acceptable", { status: 406 })),
    );
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const result = await c.callTool({
      name: "kweli_overpass_lookup",
      arguments: { bbox: [-17.829, 31.05, -17.827, 31.052] },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("turning Kweli away");
    expect(text(result)).not.toContain("406");
    for (const host of ["ovp.dresel.systems", "overpass.private.coffee"]) {
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining(
          `${host}: Overpass 406 (refused): Not Acceptable`,
        ),
      );
    }
  });

  it("logs an Overpass lookup that gets no answer in time", async () => {
    const c = await connect();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new DOMException("too slow", "TimeoutError");
      }),
    );
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const result = await c.callTool({
      name: "kweli_overpass_lookup",
      arguments: { bbox: [-17.829, 31.05, -17.827, 31.052] },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("did not answer within 25s");
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("ovp.dresel.systems: too slow"),
    );
  });

  it("paginates kweli_search_places with has_more / next_offset and matching structuredContent", async () => {
    const c = await connect();
    const first = await c.callTool({
      name: "kweli_search_places",
      arguments: { query: "Musika", limit: 10 },
    });
    expect(first.isError).toBeFalsy();
    const s = first.structuredContent as {
      items: { id: string }[];
      has_more: boolean;
      next_offset: number;
    };
    expect(s.items).toHaveLength(10);
    expect(s.has_more).toBe(true);
    expect(s.next_offset).toBe(10);
    expect(JSON.parse(text(first))).toEqual(first.structuredContent);

    const last = await c.callTool({
      name: "kweli_search_places",
      arguments: { query: "Musika", limit: 10, offset: 20 },
    });
    const l = last.structuredContent as {
      items: unknown[];
      has_more: boolean;
      next_offset?: number;
    };
    expect(l.items).toHaveLength(5);
    expect(l.has_more).toBe(false);
    expect(l.next_offset).toBeUndefined();
  });

  it("finds a place with no city by the town, district or province it is in", async () => {
    const at = (_id: string, more: Doc) => ({ _id, name: _id, ...more });
    const h = createKweliMcpHandler({
      mongo: async () =>
        fakeMongo({
          places: {
            places: [
              at("own-city", { address: { city: "Harare" } }),
              at("in-town", { hierarchy: { containedInPlaceId: "hre" } }),
              at("empty-city", {
                address: { city: "" },
                hierarchy: { containedInPlaceId: "hre" },
              }),
              at("in-province", { hierarchy: { provinceId: "hre-prov" } }),
              // Each of these shows another area, so "Harare" is not where it is.
              at("other-city", {
                address: { city: "Ruwa" },
                hierarchy: { containedInPlaceId: "hre" },
              }),
              at("other-town", {
                hierarchy: {
                  containedInPlaceId: "chi",
                  provinceId: "hre-prov",
                },
              }),
              at("nowhere", {}),
            ],
            placesGeo: [
              { _id: "hre", name: "Harare", geoType: "city" },
              { _id: "hre-prov", name: "Harare", geoType: "province" },
              { _id: "chi", name: "Chitungwiza", geoType: "city" },
            ],
          },
        }),
    });
    const c = await connect((r) => h.fetch(r, ENV, CTX));
    const search = async (args: Doc) =>
      (
        (await c.callTool({ name: "kweli_search_places", arguments: args }))
          .structuredContent as { items: { id: string; area: string }[] }
      ).items;
    const found = await search({ city: "harare" });
    expect(found.map((p) => p.id)).toEqual([
      "own-city",
      "in-town",
      "empty-city",
      "in-province",
    ]);
    expect(new Set(found.map((p) => p.area))).toEqual(new Set(["Harare"]));
    expect(await search({ city: "Harare", query: "TOWN" })).toHaveLength(1);
    expect(await search({ city: "Atlantis" })).toEqual([]);
  });

  it("sends each place's area, category, own tier in words and a working link", async () => {
    const c = await connect();
    const found = await c.callTool({
      name: "kweli_search_places",
      arguments: { query: "Musika", limit: 5 },
    });
    const { places } = found.structuredContent as {
      places: Record<string, unknown>[];
    };
    expect(places[1]).toMatchObject({
      area: "Harare",
      country: "Zimbabwe",
      category: "Markets",
      tier: 1,
      tierName: "Community verified",
      url: "https://kweli.mukoko.com/en/zw/other/markets/musika-1",
    });
    // The owner, org-1, is tier 3; its places keep their own tiers.
    expect(places.map((p) => p.tierName)).toEqual([
      "Unverified",
      "Community verified",
      "Contact verified",
      "Government verified",
      "Licensed professional",
    ]);
    const one = await c.callTool({
      name: "kweli_get_place",
      arguments: { id: "musika-1" },
    });
    expect(one.structuredContent).toMatchObject({
      area: "Harare",
      category: "Markets",
      description: "Market number 1",
      plusCode: "5GJH52C9+2C",
      directionsUrl:
        "https://www.google.com/maps/dir/?api=1&destination=-17.83,31.05",
      verification: { tier: 1, tierName: "Community verified" },
      organization: {
        id: "org-1",
        name: "Musika Traders",
        tierName: "Government verified",
      },
    });
    expect(places[1]).toHaveProperty("organization.name", "Musika Traders");
    // No event is linked to it, so it says nothing about events.
    expect(places[1]).not.toHaveProperty("events");
  });

  it("names each place's own icon, or its website's, in a row", async () => {
    const at = (_id: string, more: Doc) => ({ _id, name: _id, ...more });
    const h = createKweliMcpHandler({
      mongo: async () =>
        fakeMongo({
          places: {
            places: [
              at("logo", {
                url: "https://bronte.co.zw",
                media: { logo: "https://cdn.brandfetch.io/bronte.png" },
              }),
              at("site", { url: "http://www.bronte.co.zw/rooms" }),
              // The card may not load this logo, and has no site to ask.
              at("elsewhere", { media: { logo: "https://evil.org/x.svg" } }),
              at("inside", { url: "http://10.0.0.1/" }),
              at("neither", {}),
            ],
          },
        }),
    });
    const env = { ...ENV, COOKIE_ENCRYPTION_KEY: "test-key" } as Env;
    const c = await connect((r) => h.fetch(r, env, CTX));
    const found = await c.callTool({
      name: "kweli_search_places",
      arguments: { limit: 10 },
    });
    const { items } = found.structuredContent as {
      items: { id: string; icon?: string }[];
    };
    const icons = Object.fromEntries(items.map((p) => [p.id, p.icon]));
    expect(icons).toEqual({
      logo: "https://cdn.brandfetch.io/bronte.png",
      site: expect.stringMatching(
        /^https:\/\/kweli\.mukoko\.com\/mcp\/place-icon\/www\.bronte\.co\.zw\?s=/,
      ),
      elsewhere: undefined,
      inside: undefined,
      neither: undefined,
    });
  });

  it("gets a place, an organization and a verification tier", async () => {
    const c = await connect();
    const place = await c.callTool({
      name: "kweli_get_place",
      arguments: { id: "musika-3" },
    });
    expect(place.structuredContent).toMatchObject({
      id: "place-03",
      verification: { tier: 3, label: "government" },
    });
    const org = await c.callTool({
      name: "kweli_get_organization",
      arguments: { id: "org-1" },
    });
    expect(org.structuredContent).toMatchObject({
      name: "Musika Traders",
      placeCount: 25,
      verification: { mineral: "Gold" },
    });
    const v = await c.callTool({
      name: "kweli_get_verification",
      arguments: { placeId: "place-01" },
    });
    expect(v.structuredContent).toMatchObject({
      kind: "place",
      name: "Musika Market 1",
      tier: 1,
      label: "community",
      tierName: "Community verified",
      verified: true,
    });
  });

  it("returns not-found and bad arguments as actionable isError results", async () => {
    const c = await connect();
    const missing = await c.callTool({
      name: "kweli_get_place",
      arguments: { id: "nope" },
    });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toContain("kweli_search_places");
    const both = await c.callTool({
      name: "kweli_get_verification",
      arguments: { placeId: "a", entityId: "b" },
    });
    expect(both.isError).toBe(true);
    expect(text(both)).toContain("exactly one");
    const outOfRange = await c.callTool({
      name: "kweli_compute_pluscode",
      arguments: { lat: 120, lng: 0 },
    });
    expect(outOfRange.isError).toBe(true);
  });

  it("reads a hidden place, and the organization named after it, as missing", async () => {
    const home = {
      ...PLACES[0],
      _id: "home-1",
      name: "A private home",
      slug: "a-private-home",
      ownerEntityId: "org-home",
      sourceProvenance: { dataOrigin: "osm" },
      isActive: false,
    };
    const shown = { ...home, _id: "shop-1", name: "Corner shop", slug: "s" };
    const h = createKweliMcpHandler({
      mongo: async () =>
        fakeMongo({
          places: {
            ...DATA.places,
            places: [home, { ...shown, isActive: true }],
          },
          entity: {
            entities: [{ _id: "org-home", name: "A home", isActive: false }],
          },
        }),
    });
    const c = await connect((r) => h.fetch(r, ENV, CTX));
    for (const [name, args] of [
      ["kweli_get_place", { id: "home-1" }],
      ["kweli_get_place", { id: "a-private-home" }],
      ["kweli_get_verification", { placeId: "home-1" }],
      ["kweli_get_verification", { entityId: "org-home" }],
      ["kweli_get_organization", { id: "org-home" }],
    ] as const) {
      const r = await c.callTool({ name, arguments: args });
      expect(r.isError, name).toBe(true);
      expect(text(r)).not.toContain("A private home");
    }
    for (const name of ["kweli_search_places", "kweli_list_recent_places"]) {
      const r = await c.callTool({ name, arguments: {} });
      expect(r.isError, name).toBeFalsy();
      expect(text(r), name).toContain("Corner shop");
      expect(text(r), name).not.toContain("A private home");
    }
  });

  it("computes a Plus Code", async () => {
    const r = await (
      await connect()
    ).callTool({
      name: "kweli_compute_pluscode",
      arguments: { lat: -17.8292, lng: 31.0522 },
    });
    expect((r.structuredContent as { plusCode: string }).plusCode).toMatch(
      /^[23456789CFGHJMPQRVWX]{8}\+[23456789CFGHJMPQRVWX]{2}$/,
    );
  });

  it("lists geo areas with a total, and counts per type without a geoType", async () => {
    const c = await connect();
    const page = await c.callTool({
      name: "kweli_list_geo_areas",
      arguments: { geoType: "country", limit: 2 },
    });
    expect(page.structuredContent).toMatchObject({
      total: 3,
      count: 2,
      has_more: true,
      next_offset: 2,
    });
    const summary = await c.callTool({
      name: "kweli_list_geo_areas",
      arguments: {},
    });
    expect(
      (summary.structuredContent as { summary: unknown[] }).summary.length,
    ).toBeGreaterThan(0);
  });

  it("reads a task and what it built from the ledger", async () => {
    const c = await connect();
    const status = await c.callTool({
      name: "kweli_get_task_status",
      arguments: { taskId: "task-1" },
    });
    expect(status.structuredContent).toMatchObject({
      task: { taskId: "task-1", status: "complete" },
    });
    const records = await c.callTool({
      name: "kweli_get_task_records",
      arguments: { taskId: "task-1" },
    });
    expect(records.structuredContent).toMatchObject({
      taskId: "task-1",
      total: 2,
      count: 2,
      has_more: false,
    });
    const missing = await c.callTool({
      name: "kweli_get_task_status",
      arguments: { taskId: "task-x" },
    });
    expect(missing.isError).toBe(true);
  });

  it("answers a legacy, unprefixed tool name", async () => {
    const r = await (
      await connect()
    ).callTool({ name: "get_place", arguments: { id: "place-02" } });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ id: "place-02" });
  });

  it("explains a missing agent configuration instead of leaking internals", async () => {
    const r = await (
      await connect()
    ).callTool({
      name: "kweli_request_place",
      arguments: { name: "Office", lat: -17.8, lng: 31.0 },
    });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("not configured");
  });

  it("hands generation to Fundi Places over the service binding", async () => {
    const calls: Array<[string, unknown]> = [];
    const fundi = {
      seedRegion: async (input: unknown) => {
        calls.push(["seedRegion", input]);
        return { taskId: "t-1", deduped: false };
      },
      seedBulk: async (intent: unknown) => {
        calls.push(["seedBulk", intent]);
        return { tasksCreated: 2, deduped: 0, taskIds: ["t-2", "t-3"] };
      },
      createPlace: async (input: unknown) => {
        calls.push(["createPlace", input]);
        return {
          placeId: "p-1",
          entityId: null,
          created: true,
          matched: "none",
        };
      },
    };
    const env = { ...ENV, FUNDI_PLACES: fundi } as unknown as Env;
    const c = await connect((r) => handler.fetch(r, env, CTX));

    const place = await c.callTool({
      name: "kweli_request_place",
      arguments: { name: "Office", lat: -17.8, lng: 31.0 },
    });
    expect(place.isError).toBeFalsy();
    expect(place.structuredContent).toMatchObject({
      agent: "fundi-places.createPlace",
      result: { placeId: "p-1", created: true },
    });

    const bulk = await c.callTool({
      name: "kweli_seed_admin_bulk",
      arguments: { intent: { intent: "african_capitals" } },
    });
    expect(bulk.isError).toBeFalsy();
    expect(bulk.structuredContent).toMatchObject({
      result: { tasksCreated: 2 },
    });

    expect(calls[0]).toEqual([
      "createPlace",
      { name: "Office", lat: -17.8, lng: 31.0, surface: "kweli-mcp" },
    ]);
    // The bulk intent goes to Fundi as-is, not wrapped in another object.
    expect(calls[1][0]).toBe("seedBulk");
    expect(calls[1][1]).toMatchObject({ intent: "african_capitals" });
  });

  it("returns Fundi's rejection as a tool error the model can act on", async () => {
    const fundi = {
      createPlace: async () => {
        throw new Error("no place found for that address");
      },
    };
    const env = { ...ENV, FUNDI_PLACES: fundi } as unknown as Env;
    const r = await (
      await connect((req) => handler.fetch(req, env, CTX))
    ).callTool({
      name: "kweli_request_place",
      arguments: { name: "Office", address: "1 Nowhere Rd" },
    });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("no place found for that address");
  });

  it("keeps every result under CHARACTER_LIMIT", async () => {
    const r = await (
      await connect()
    ).callTool({ name: "kweli_search_places", arguments: { limit: 20 } });
    expect(text(r).length).toBeLessThanOrEqual(CHARACTER_LIMIT);
  });
});

describe("the MCP endpoint over HTTP", () => {
  it("refuses a foreign browser Origin with 403 and admits none / its own host", async () => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const req = (origin?: string) =>
      new Request("https://kweli.mukoko.com/mcp", {
        method: "POST",
        headers: origin ? { ...headers, origin } : headers,
        body,
      });
    expect(
      (await handler.fetch(req("https://evil.example"), ENV, CTX)).status,
    ).toBe(403);
    expect(
      (await handler.fetch(req("https://kweli.mukoko.com"), ENV, CTX)).status,
    ).toBe(200);
    expect((await handler.fetch(req(), ENV, CTX)).status).toBe(200);
  });

  it("answers GET with 405 (stateless: no standalone stream)", async () => {
    const res = await handler.fetch(
      new Request("https://kweli.mukoko.com/mcp", {
        headers: { accept: "text/event-stream" },
      }),
      ENV,
      CTX,
    );
    expect(res.status).toBe(405);
  });

  it("serves tools/list anonymously through the Worker, and 401s a gated tool with resource_metadata", async () => {
    const env = { ...ENV, OAUTH_KV: {} } as unknown as Env;
    const c = await connect((r) => worker.fetch(r, env, CTX));
    const { tools } = await c.listTools();
    expect(tools.length).toBe(15);
    const pc = await c.callTool({
      name: "kweli_compute_pluscode",
      arguments: { lat: 0, lng: 0 },
    });
    expect(pc.isError).toBeFalsy();

    const res = await worker.fetch(
      new Request("https://kweli.mukoko.com/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: { name: "kweli_seed_region", arguments: {} },
        }),
      }),
      env,
      CTX,
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(
      'resource_metadata="https://kweli.mukoko.com/.well-known/oauth-protected-resource/mcp"',
    );
  });

  it("publishes the mount as the resource and the authorization server", async () => {
    const env = { ...ENV, OAUTH_KV: {} } as unknown as Env;
    const resource = await worker.fetch(
      new Request(
        "https://kweli.mukoko.com/.well-known/oauth-protected-resource/mcp",
      ),
      env,
      CTX,
    );
    expect(resource.status).toBe(200);
    await expect(resource.json()).resolves.toMatchObject({
      resource: "https://kweli.mukoko.com/mcp",
      authorization_servers: ["https://kweli.mukoko.com/mcp"],
      bearer_methods_supported: ["header"],
      resource_name: "Mukoko Kweli",
    });

    const authServer = await worker.fetch(
      new Request(
        "https://kweli.mukoko.com/.well-known/oauth-authorization-server/mcp",
      ),
      env,
      CTX,
    );
    expect(authServer.status).toBe(200);
    const metadata = (await authServer.json()) as Record<string, unknown>;
    expect(metadata.issuer).toBe("https://kweli.mukoko.com/mcp");
    expect(metadata.authorization_endpoint).toBe(
      "https://kweli.mukoko.com/mcp/authorize",
    );
    expect(metadata.token_endpoint).toBe("https://kweli.mukoko.com/mcp/token");
    expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);
  });

  it("draws Kweli in numbers from the tool that names its card", async () => {
    const c = await connect();
    const { tools } = await c.listTools();
    const tool = tools.find((t) => t.name === "kweli_get_open_stats")!;
    const { resourceUri } = tool._meta!.ui as { resourceUri: string };
    const { contents } = await c.readResource({ uri: resourceUri });
    expect(contents[0]).toMatchObject({
      uri: resourceUri,
      mimeType: "text/html;profile=mcp-app",
    });
    const r = await c.callTool({ name: tool.name, arguments: {} });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({
      totalPlaces: 25,
      totalOrganizations: 1,
      totalCountries: 1,
      byCountry: [{ countryId: "zw", country: "Zimbabwe", count: 25 }],
      topCities: [
        { city: "Bulawayo", count: 13 },
        { city: "Harare", count: 12 },
      ],
      placesWithoutCity: 0,
    });
  });

  it("says plainly when the graph is not connected on a deployment", async () => {
    const env = { ...ENV, OAUTH_KV: {} } as unknown as Env;
    const c = await connect((r) => worker.fetch(r, env, CTX));
    const r = await c.callTool({ name: "kweli_get_open_stats", arguments: {} });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("not connected on this deployment");
    expect(text(r)).not.toContain("MONGODB_URI");
  });
});
