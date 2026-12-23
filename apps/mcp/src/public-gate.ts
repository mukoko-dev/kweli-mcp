// Split by tool (owner decision 2026-10-07): the graph reads stay open under
// Mukoko's open-data policy, and sign-in is asked for only when a caller
// reaches for a tool that changes something or reads internal state.
//
// One endpoint, two doors. A request with no Authorization header is served
// anonymously, except that calling a gated tool answers HTTP 401 with an RFC
// 9728 `resource_metadata` pointer — the MCP step-up signal: the client runs
// the OAuth flow against this worker and retries with a token, which then
// goes through @cloudflare/workers-oauth-provider as before. tools/list is
// the same for both, so people can see what signing in unlocks.
//
// The open set is an ALLOWLIST: a tool added later is gated until someone
// decides it is public.

import { KWELI_HELP, KWELI_PRIVACY, KWELI_TERMS } from "./links";

/** Tools anyone may call without signing in. */
export const PUBLIC_TOOLS: ReadonlySet<string> = new Set([
  "kweli_search_places",
  "kweli_get_place",
  "kweli_get_organization",
  "kweli_get_verification",
  "kweli_get_open_stats",
  "kweli_compute_pluscode",
]);

/**
 * Names this server answers to but does not list: the unprefixed names the
 * anonymous Next.js MCP (mukoko-dev/kweli app/mcp/route.ts) and earlier builds
 * of this worker registered, plus that MCP's deprecated venue aliases. Kept
 * callable so existing clients survive the rename to `kweli_*` and the
 * cutover. `rewriteLegacyToolNames` applies them on both the anonymous and
 * the signed-in path.
 */
export const LEGACY_ALIASES: Readonly<Record<string, string>> = {
  search_venues: "kweli_search_places",
  get_venue: "kweli_get_place",
  search_places: "kweli_search_places",
  get_place: "kweli_get_place",
  get_organization: "kweli_get_organization",
  get_verification: "kweli_get_verification",
  get_open_stats: "kweli_get_open_stats",
  compute_pluscode: "kweli_compute_pluscode",
  seed_region: "kweli_seed_region",
  seed_admin_bulk: "kweli_seed_admin_bulk",
  request_place: "kweli_request_place",
  task_status: "kweli_get_task_status",
  task_records: "kweli_get_task_records",
  list_recent_places: "kweli_list_recent_places",
  overpass_lookup: "kweli_overpass_lookup",
  resolve_hierarchy: "kweli_resolve_hierarchy",
  list_geo_areas: "kweli_list_geo_areas",
};

type JsonRpcMessage = {
  method?: unknown;
  params?: { name?: unknown } & Record<string, unknown>;
} & Record<string, unknown>;

export type GateDecision =
  | { kind: "anonymous"; body?: string }
  | { kind: "sign_in"; tool: string };

function isMessage(v: unknown): v is JsonRpcMessage {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Decide what an unauthenticated POST body may do. `body` in the result is
 * the (possibly alias-rewritten) body to forward; `undefined` means forward
 * the original unchanged. A body that is not JSON is forwarded as is: the MCP
 * transport answers it with its own parse error.
 */
export function decideAnonymous(raw: string): GateDecision {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: "anonymous" };
  }
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  let rewritten = false;
  for (const m of messages) {
    if (!isMessage(m) || m.method !== "tools/call" || !m.params) continue;
    const name = m.params.name;
    if (typeof name !== "string") continue;
    const target = LEGACY_ALIASES[name];
    if (target) {
      m.params.name = target;
      rewritten = true;
    }
    const effective = target ?? name;
    if (!PUBLIC_TOOLS.has(effective))
      return { kind: "sign_in", tool: effective };
  }
  return rewritten
    ? { kind: "anonymous", body: JSON.stringify(parsed) }
    : { kind: "anonymous" };
}

/**
 * Rewrite legacy tool names in a JSON-RPC body to their `kweli_*` names.
 * Returns the body to forward, or `undefined` when nothing changed (so the
 * original request can be forwarded untouched). A body that is not JSON is
 * left for the MCP transport to reject.
 */
export function rewriteLegacyToolNames(raw: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  let rewritten = false;
  for (const m of messages) {
    if (!isMessage(m) || m.method !== "tools/call" || !m.params) continue;
    const name = m.params.name;
    if (typeof name !== "string") continue;
    const target = LEGACY_ALIASES[name];
    if (target) {
      m.params.name = target;
      rewritten = true;
    }
  }
  return rewritten ? JSON.stringify(parsed) : undefined;
}

/**
 * The URL MCP clients connect to, and the audience every access token is
 * bound to. `@cloudflare/workers-oauth-provider` 1.x requires this as
 * `resourceMetadata.resource`. 0.x advertised the same value on the protected
 * resource document below, so existing grants already carry it.
 */
export function canonicalResource(origin: string, basePath: string): string {
  return `${origin}${basePath}`;
}

/** Where this worker's RFC 9728 protected-resource metadata lives. */
export function resourceMetadataUrl(origin: string, basePath: string): string {
  return `${origin}/.well-known/oauth-protected-resource${basePath}`;
}

/** The 401 that tells an MCP client to sign in and retry. */
export function signInRequired(
  origin: string,
  basePath: string,
  tool: string,
): Response {
  return new Response(
    JSON.stringify({
      error: "invalid_token",
      error_description: `Sign in to Mukoko to use ${tool}.`,
    }),
    {
      status: 401,
      headers: {
        "content-type": "application/json",
        "www-authenticate": `Bearer realm="OAuth", resource_metadata="${resourceMetadataUrl(origin, basePath)}", error="invalid_token", error_description="Sign in to Mukoko to use ${tool}."`,
      },
    },
  );
}

/**
 * RFC 9728 protected-resource metadata for the MCP endpoint. The issuer is
 * the MOUNT (`https://kweli.mukoko.com/mcp`), not the origin: the origin's
 * own `/.well-known/oauth-authorization-server` belongs to the Kweli web app
 * and points at WorkOS, which would hand clients a token this worker rejects.
 */
export function protectedResourceMetadata(
  origin: string,
  basePath: string,
): Response {
  const resource = canonicalResource(origin, basePath);
  return Response.json(
    {
      resource,
      // The mount, not the origin. The origin-root authorization server
      // belongs to the Kweli web app and points at WorkOS.
      authorization_servers: [resource],
      bearer_methods_supported: ["header"],
      resource_name: "Mukoko Kweli",
      resource_documentation: KWELI_HELP,
      resource_policy_uri: KWELI_PRIVACY,
      resource_tos_uri: KWELI_TERMS,
    },
    {
      headers: {
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=3600",
      },
    },
  );
}

/**
 * Discovery paths for the authorization-server metadata of an issuer with a
 * path (`/mcp`): RFC 8414 path insertion, the OIDC variants MCP clients also
 * try, and the path-appended form.
 */
export function isAuthServerMetadataPath(
  pathname: string,
  basePath: string,
): boolean {
  return [
    `/.well-known/oauth-authorization-server${basePath}`,
    `/.well-known/openid-configuration${basePath}`,
    `${basePath}/.well-known/oauth-authorization-server`,
    `${basePath}/.well-known/openid-configuration`,
  ].includes(pathname);
}

/**
 * Give the provider's metadata the mount as its issuer (see above), and the
 * help, privacy and terms pages RFC 8414 has names for.
 */
export function withMountIssuer(
  metadata: Record<string, unknown>,
  origin: string,
  basePath: string,
) {
  return {
    ...metadata,
    issuer: `${origin}${basePath}`,
    service_documentation: KWELI_HELP,
    op_policy_uri: KWELI_PRIVACY,
    op_tos_uri: KWELI_TERMS,
  };
}
