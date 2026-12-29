// Hand-maintained ambient Env — regenerate reference bindings from
// wrangler.jsonc with `wrangler types` once this app is first deployed (that
// command needs a live Cloudflare account/session this sandbox doesn't have).
// Keep this in sync with wrangler.jsonc's bindings by hand until then.

import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export {};

declare global {
  /** The PlacesService methods this worker calls (nyuchi/fundi workers/places/src/service.ts). */
  interface FundiPlaces {
    seedRegion(input: unknown): Promise<{ taskId: string; deduped: boolean }>;
    seedBulk(
      intent: unknown,
    ): Promise<{ tasksCreated: number; deduped: number; taskIds: string[] }>;
    createPlace(input: unknown): Promise<{
      placeId: string;
      entityId: string | null;
      created: boolean;
      matched: "kweli" | "osm" | "none";
    }>;
  }

  interface Env {
    // Extra browser Origin hostnames allowed on the MCP endpoint
    // (comma-separated). The request's own host and kweli.mukoko.com always are.
    MCP_ALLOWED_ORIGINS?: string;
    /** Which deployed version this is; answers carry its id (index.ts). */
    CF_VERSION_METADATA?: WorkerVersionMetadata;
    DB: D1Database;
    OAUTH_KV: KVNamespace;
    // Per-IP limit on the anonymous door (public-gate.ts); skipped if unbound.
    PUBLIC_RATE_LIMITER?: {
      limit(options: { key: string }): Promise<{ success: boolean }>;
    };
    // Injected by @cloudflare/workers-oauth-provider at fetch time — not a
    // wrangler binding. It is the HELPERS surface (parseAuthRequest,
    // completeAuthorization, …), not the provider itself.
    OAUTH_PROVIDER: OAuthHelpers;

    /**
     * The graph's connection string, from the account Secrets Store
     * (wrangler.jsonc). Read it through `graphUri` (graph-uri.ts).
     */
    MUKOKO_MONGODB_RW_URI?: { get(): Promise<string> };
    /** Local development only (.dev.vars); a deployment uses the binding above. */
    MONGODB_URI?: string;
    COOKIE_ENCRYPTION_KEY: string;

    // Mount point (see paths.ts). Defaults to `/mcp`, which is where the
    // consumer endpoint lives: https://kweli.mukoko.com/mcp
    MCP_BASE_PATH?: string;

    // Interactive OAuth (Authorization Code + PKCE) — browser/MCP-client login.
    /** Preferred name (see the estate-wide standard). */
    WORKOS_ISSUER?: string;
    /** Legacy alias for WORKOS_ISSUER; still honoured. */
    WORKOS_AUTHKIT_DOMAIN: string;
    WORKOS_CLIENT_ID: string;
    WORKOS_ORGANIZATION_ID?: string;
    WORKOS_ALLOWED_ORG_IDS?: string;
    WORKOS_REQUIRED_PERMISSION?: string;

    // Fundi Places (worker fundi-ingestion), entrypoint PlacesService. The
    // binding is the capability: no token, no database credentials here.
    FUNDI_PLACES?: FundiPlaces;

    // Telemetry (optional). The D1 `DB` binding above doubles as the
    // `agent_events` sink; OTLP export activates when an endpoint is set.
    OTLP_ENDPOINT?: string;
    OTLP_HEADERS?: string;
    TELEMETRY_D1_DISABLED?: string;
  }
}
