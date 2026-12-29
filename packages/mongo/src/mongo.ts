import { MongoClient, type MongoClientOptions } from "mongodb";

// Native MongoDB driver — runs on Workers under `nodejs_compat`, the same path
// the sibling mongodb-mcp worker uses in production. See README for the
// native-driver-vs-Data-API decision. Connect only inside a request/queue
// handler (never at module scope); TCP sockets are disallowed at module load.

export const DB = {
  places: "places",
  entity: "entity",
  events: "events",
  integrations: "integrations",
} as const;

export const COLLECTION = {
  places: "places",
  placesGeo: "placesGeo",
  categories: "categories",
  entities: "entities",
  claims: "representativeClaims",
  events: "events",
} as const;

// §7: Bundu Commons custodian entity — owner of natural / owner-less places.
export const BUNDU_COMMONS_ID = "0192e000-c000-7000-8000-000000000001";

export const SCHEMA_VERSION = "v3.2";

export function buildClient(uri: string): MongoClient {
  const options: MongoClientOptions = {
    appName: "fundi/cloudflare-worker",
    // One connection to each server, opened as soon as the server is known.
    // Opening one costs several round trips to the database, about 1.2 s
    // from Washington to Cape Town (2026-12-23); a read on an open one costs
    // one. With room to grow, the pool opens another for each read that finds
    // none free, and that read waits for it. So does the first read on the
    // second replica. This way a read finds a connection open or on its way,
    // or queues behind a short read.
    minPoolSize: 1,
    maxPoolSize: 1,
    serverSelectionTimeoutMS: 15_000,
    // Every caller of this client only reads. The primary is busy enough that
    // a scan needing 0.1 s of CPU waited up to 8 s there (2026-12-22), while
    // the replicas answer in under half a second.
    readPreference: "secondaryPreferred",
  };
  return new MongoClient(uri, options);
}
