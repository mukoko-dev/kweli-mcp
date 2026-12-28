import { describe, expect, it } from "vitest";
import {
  buildOverpassQuery,
  OverpassError,
  overpassLookup,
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
const fails = (status: number, body = "") =>
  new Response(body, { status, headers: { "retry-after": "0" } });

/** A fetch that gives each answer in turn and keeps the requests. */
function answers(...queue: Response[]) {
  const requests: RequestInit[] = [];
  const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
    requests.push(init ?? {});
    const next = queue.shift();
    if (!next) throw new Error("more requests than the test allows");
    return next;
  }) as typeof fetch;
  return { requests, fetchImpl };
}

const lookup = (fetchImpl: typeof fetch, queryTimeoutSeconds?: number) =>
  overpassLookup(
    { endpoint: "https://overpass.test", fetchImpl, queryTimeoutSeconds },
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
    expect(await lookup(fetchImpl, 20)).toEqual([HOTEL]);
    const body = decodeURIComponent(String(requests[0]!.body));
    expect(body).toContain("[timeout:20]");
    expect(buildOverpassQuery(BOX, "all")).toContain("[timeout:60]");
  });

  it.each([429, 504])("asks once more after a %i", async (status) => {
    const { requests, fetchImpl } = answers(fails(status), found());
    expect(await lookup(fetchImpl)).toHaveLength(1);
    expect(requests).toHaveLength(2);
  });

  it("gives up after one retry", async () => {
    const { requests, fetchImpl } = answers(fails(504), fails(504));
    const error = await failureOf(lookup(fetchImpl));
    expect(error).toMatchObject({ failure: "busy", status: 504 });
    expect(requests).toHaveLength(2);
  });

  it.each([403, 406])("never retries a %i refusal", async (status) => {
    const { requests, fetchImpl } = answers(
      fails(status, "<html><p>Not\n Acceptable</p></html>"),
    );
    const error = await failureOf(lookup(fetchImpl));
    expect(error.failure).toBe("refused");
    expect(error.message).toBe(`Overpass ${status} (refused): Not Acceptable`);
    expect(requests).toHaveLength(1);
  });

  it("fails on a query cut short instead of reporting an empty area", async () => {
    const { fetchImpl } = answers(
      Response.json({
        elements: [],
        remark: 'runtime error: Query timed out in "query" at line 3',
      }),
    );
    const error = await failureOf(lookup(fetchImpl));
    expect(error.failure).toBe("query-limit");
  });

  it("passes a client-side timeout through unchanged", async () => {
    const timeout = new DOMException("too slow", "TimeoutError");
    const fetchImpl = (async () => {
      throw timeout;
    }) as typeof fetch;
    await expect(lookup(fetchImpl)).rejects.toBe(timeout);
  });
});
