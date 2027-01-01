import { describe, expect, it } from "vitest";
import {
  buildOverpassQuery,
  OVERPASS_SERVERS,
  OverpassError,
  overpassLookup,
  type OverpassDeps,
} from "../src/overpass";

const BOX = { s: -17.829, w: 31.05, n: -17.827, e: 31.052 };
const HOTEL = {
  type: "node",
  id: 1,
  lat: -17.828,
  lon: 31.051,
  tags: { name: "Hotel", tourism: "hotel" },
};

const found = () => Response.json({ elements: [HOTEL] });
const fails = (status: number, body = "") => new Response(body, { status });

/** A fetch that gives each answer in turn and keeps the requests. */
function answers(...queue: Response[]) {
  const requests: RequestInit[] = [];
  const asked: string[] = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    asked.push(String(input));
    requests.push(init ?? {});
    const next = queue.shift();
    if (!next) throw new Error("more requests than the test allows");
    return next;
  }) as typeof fetch;
  return { asked, requests, fetchImpl };
}

const lookup = (fetchImpl: typeof fetch, deps: OverpassDeps = {}) =>
  overpassLookup(
    { servers: ["https://one.test", "https://two.test"], fetchImpl, ...deps },
    BOX,
    "all",
  );

const failureOf = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(OverpassError);
  return error as OverpassError;
};

describe("overpassLookup", () => {
  it("returns the features and declares the run time it was given", async () => {
    const { requests, fetchImpl } = answers(found());
    expect(await lookup(fetchImpl, { queryTimeoutSeconds: 20 })).toEqual([
      HOTEL,
    ]);
    const body = decodeURIComponent(String(requests[0]!.body));
    expect(body).toContain("[timeout:20]");
    expect(buildOverpassQuery(BOX, "all")).toContain("[timeout:60]");
  });

  it.each([429, 504, 521])(
    "asks the next server after a %i",
    async (status) => {
      const { asked, fetchImpl } = answers(fails(status), found());
      expect(await lookup(fetchImpl)).toHaveLength(1);
      expect(asked).toEqual(["https://one.test", "https://two.test"]);
    },
  );

  it("asks each server once and reports every failure", async () => {
    const { asked, fetchImpl } = answers(
      fails(403, "<html><p>Not\n allowed</p></html>"),
      fails(504),
    );
    const failures: string[] = [];
    const error = await failureOf(
      lookup(fetchImpl, {
        onFailure: (server, e) =>
          failures.push(`${server} ${(e as Error).message}`),
      }),
    );
    expect(error).toMatchObject({ failure: "busy", status: 504 });
    expect(asked).toHaveLength(2);
    expect(failures).toEqual([
      "https://one.test Overpass 403 (refused): Not allowed",
      "https://two.test Overpass 504 (busy): ",
    ]);
  });

  it("asks the servers Fundi imports from, never overpass-api.de", async () => {
    const { asked, fetchImpl } = answers(fails(504), fails(504));
    await failureOf(overpassLookup({ fetchImpl }, BOX, "all"));
    expect(asked).toEqual([...OVERPASS_SERVERS]);
    expect(asked.join()).not.toContain("overpass-api.de");
  });

  it("fails on a query cut short instead of reporting an empty area", async () => {
    const { asked, fetchImpl } = answers(
      Response.json({
        elements: [],
        remark: 'runtime error: Query timed out in "query" at line 3',
      }),
    );
    const error = await failureOf(lookup(fetchImpl));
    expect(error.failure).toBe("query-limit");
    expect(asked).toHaveLength(1);
  });

  it("passes a client-side timeout through unchanged", async () => {
    const timeout = new DOMException("too slow", "TimeoutError");
    const fetchImpl = (async () => {
      throw timeout;
    }) as typeof fetch;
    await expect(lookup(fetchImpl)).rejects.toBe(timeout);
  });
});
