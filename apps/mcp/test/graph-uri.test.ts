import { buildClient } from "@kweli-mcp/mongo";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createKweliAuthkitHandler } from "../src/authkit-handler";
import { graphUri } from "../src/graph-uri";
import { ConfigError } from "../src/server";

afterEach(() => vi.restoreAllMocks());

describe("graphUri", () => {
  it("reads the Secrets Store binding, ahead of a local MONGODB_URI", async () => {
    await expect(
      graphUri({
        MUKOKO_MONGODB_RW_URI: { get: async () => "mongodb://store" },
        MONGODB_URI: "mongodb://local",
      }),
    ).resolves.toBe("mongodb://store");
  });

  it("uses MONGODB_URI in local development, where nothing is bound", async () => {
    await expect(graphUri({ MONGODB_URI: "mongodb://local" })).resolves.toBe(
      "mongodb://local",
    );
  });

  it("says the graph is not connected when there is no connection string", async () => {
    await expect(graphUri({})).rejects.toBeInstanceOf(ConfigError);
    await expect(
      graphUri({ MUKOKO_MONGODB_RW_URI: { get: async () => "" } }),
    ).rejects.toThrow(/not connected on this deployment/);
  });

  it("gives the same safe message when the store cannot be read", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = graphUri({
      MUKOKO_MONGODB_RW_URI: {
        get: async () => {
          throw new Error('Secret "MUKOKO_MONGODB_RW_URI" not found');
        },
      },
    });
    await expect(failing).rejects.toBeInstanceOf(ConfigError);
    await expect(failing).rejects.not.toThrow(/MUKOKO_MONGODB_RW_URI/);
    expect(log).toHaveBeenCalledOnce();
  });
});

describe("buildClient", () => {
  it("reads from the replicas, falling back to the primary", () => {
    const client = buildClient("mongodb://localhost:27017");
    expect(client.readPreference.mode).toBe("secondaryPreferred");
  });

  it("opens one connection per server up front and never a second", () => {
    const { minPoolSize, maxPoolSize } = buildClient(
      "mongodb://localhost:27017",
    ).options;
    expect({ minPoolSize, maxPoolSize }).toEqual({
      minPoolSize: 1,
      maxPoolSize: 1,
    });
  });
});

describe("a sign-in WorkOS refuses", () => {
  const callback = (query: string) =>
    createKweliAuthkitHandler("/mcp").fetch(
      new Request(`https://kweli.mukoko.com/mcp/callback?${query}`),
      { WORKOS_ISSUER: "https://accounts.example.com" } as unknown as Env,
    );

  it("names the error code when WorkOS sends no description", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await callback("error=invalid_scope&state=s");
    expect(res.status).toBe(400);
    expect(await res.text()).toBe("Authorization denied: invalid_scope");
  });

  it("shows the description and the code when both are sent", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await callback("error=access_denied&error_description=No");
    expect(await res.text()).toBe("Authorization denied: No (access_denied)");
  });
});
