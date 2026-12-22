/**
 * Where the graph reads get their MongoDB connection string.
 *
 * A stopgap: the target is for this worker and the Kweli web app to share the
 * same Kweli Workers over service bindings, with no database connection here.
 * Until those exist, a deployment reads the account's Secrets Store secret and
 * local development reads `MONGODB_URI` from .dev.vars. This file and
 * `KweliDeps.mongo` are the only places that know.
 */

import { ConfigError } from "./server";

const NOT_CONNECTED =
  "The Kweli graph is not connected on this deployment yet, so this read cannot run. Try again later, or use https://kweli.mukoko.com.";

export type GraphUriEnv = Pick<Env, "MUKOKO_MONGODB_RW_URI" | "MONGODB_URI">;

export async function graphUri(env: GraphUriEnv): Promise<string> {
  let uri = env.MONGODB_URI;
  if (env.MUKOKO_MONGODB_RW_URI) {
    try {
      uri = await env.MUKOKO_MONGODB_RW_URI.get();
    } catch (error) {
      // The store's own error names the secret, never its value.
      console.error("[kweli-mcp] could not read the graph secret:", error);
      throw new ConfigError(NOT_CONNECTED);
    }
  }
  if (!uri) throw new ConfigError(NOT_CONNECTED);
  return uri;
}
