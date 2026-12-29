// Kweli MCP worker entrypoint.
//   • <base> — the MCP endpoint (mcp-handler.ts: the official SDK v2's
//     stateless Streamable HTTP handler over server.ts): every Kweli function — graph reads, verification,
//     and place generation — in one place. `<base>` is the worker's mount
//     point, `/mcp` by default (see paths.ts): the deployed endpoint is
//     `https://kweli.mukoko.com/mcp`.
//
// Generation tools (seed_region, seed_admin_bulk, request_place) don't touch
// the queue/ledger/Mongo directly — they call Fundi Places' PlacesService RPC
// entrypoint over a service binding (nyuchi/fundi). There is no raw HTTP
// passthrough here for that; apps use the servers API.

import OAuthProvider, {
  getOAuthApi,
  type OAuthProviderOptions,
} from "@cloudflare/workers-oauth-provider";
import {
  createKweliAuthkitHandler,
  type KweliAuthkitApp,
} from "./authkit-handler";
import { kweliMcpHandler } from "./mcp-handler";
import { mcpBasePath } from "./paths";
import {
  canonicalResource,
  decideAnonymous,
  isAuthServerMetadataPath,
  protectedResourceMetadata,
  signInRequired,
  withMountIssuer,
} from "./public-gate";

// The mount point and the request origin are known only at fetch time, so the
// provider is built on first request and cached per isolate. The cache key is
// the canonical resource (origin + base path): 1.x binds every token to that
// URL, and a different host or a changed mount must not reuse a stale one.
type Mount = {
  options: OAuthProviderOptions<Env>;
  provider: OAuthProvider<Env>;
  defaultHandler: KweliAuthkitApp;
};

const cachedMounts = new Map<string, Mount>();

function mountFor(origin: string, basePath: string): Mount {
  const resource = canonicalResource(origin, basePath);
  const cached = cachedMounts.get(resource);
  if (cached) return cached;

  const defaultHandler = createKweliAuthkitHandler(basePath);
  const options: OAuthProviderOptions<Env> = {
    apiRoute: basePath,
    apiHandler: kweliMcpHandler as never,
    defaultHandler: defaultHandler as never,
    authorizeEndpoint: `${basePath}/authorize`,
    tokenEndpoint: `${basePath}/token`,
    clientRegistrationEndpoint: `${basePath}/register`,
    // 1.x requires this. It is the URL clients already connect to, and the
    // audience 0.x stored on existing grants. The authorization server is the
    // mount, not the origin: the origin-root metadata belongs to the Kweli
    // web app. PKCE is S256 only.
    resourceMetadata: {
      resource,
      authorization_servers: [resource],
      bearer_methods_supported: ["header"],
      resource_name: "Mukoko Kweli",
    },
  };

  const mount: Mount = {
    options,
    provider: new OAuthProvider(options),
    defaultHandler,
  };
  cachedMounts.set(resource, mount);
  return mount;
}

const worker = {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const basePath = mcpBasePath(env);
    const { origin, pathname } = new URL(request.url);
    const { options, provider, defaultHandler } = mountFor(origin, basePath);

    // Discovery for MCP clients, served under paths the zone routes send here
    // (wrangler.jsonc). The origin-root documents belong to the Kweli web app.
    if (
      pathname === `/.well-known/oauth-protected-resource${basePath}` ||
      pathname === `${basePath}/.well-known/oauth-protected-resource`
    ) {
      return protectedResourceMetadata(origin, basePath);
    }
    if (isAuthServerMetadataPath(pathname, basePath)) {
      const res = await provider.fetch(
        new Request(`${origin}/.well-known/oauth-authorization-server`),
        env,
        ctx,
      );
      if (!res.ok) return res;
      const metadata = (await res.json()) as Record<string, unknown>;
      return Response.json(withMountIssuer(metadata, origin, basePath), {
        headers: {
          "access-control-allow-origin": "*",
          "cache-control": "public, max-age=3600",
        },
      });
    }

    // `apiRoute` is matched by PREFIX inside the provider, and with the MCP
    // endpoint mounted at `<base>` every sibling path shares that prefix — so
    // `<base>/authorize`, `<base>/callback` and `<base>/health` would all be
    // swallowed by the token-gated MCP handler and answered 401 instead of
    // reaching the sign-in UI. The provider checks the token and registration
    // endpoints by exact match *before* the prefix match, so those two are
    // safe; everything else belongs to the default handler and is dispatched
    // here, before the provider can claim it.
    // The MCP endpoint IS the mount point, so a person opening
    // https://kweli.mukoko.com/mcp in a browser would otherwise get a bare 401
    // from the token gate. MCP clients never ask for HTML — Streamable HTTP
    // sends `application/json` / `text/event-stream` — so an explicit
    // `text/html` preference is a safe signal to serve the landing page
    // instead. Anything else on this path is treated as a real MCP request.
    const wantsHtmlLanding =
      pathname === basePath &&
      request.method === "GET" &&
      (request.headers.get("accept") || "").includes("text/html");

    const belongsToProvider =
      !wantsHtmlLanding &&
      (pathname === basePath ||
        pathname === options.tokenEndpoint ||
        pathname === options.clientRegistrationEndpoint);

    // The open door (split by tool, see public-gate.ts): no token, so the
    // graph reads are served anonymously and a gated tool answers 401.
    if (
      pathname === basePath &&
      !wantsHtmlLanding &&
      request.method !== "OPTIONS" &&
      !request.headers.get("authorization")
    ) {
      const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
      if (env.PUBLIC_RATE_LIMITER) {
        const { success } = await env.PUBLIC_RATE_LIMITER.limit({ key: ip });
        if (!success) {
          return Response.json(
            {
              error: "rate_limited",
              error_description: "Too many requests; slow down.",
            },
            { status: 429, headers: { "retry-after": "60" } },
          );
        }
      }
      let forward = request;
      if (request.method === "POST") {
        const raw = await request.text();
        const decision = decideAnonymous(raw);
        if (decision.kind === "sign_in") {
          return signInRequired(origin, basePath, decision.tool);
        }
        forward = new Request(request, { body: decision.body ?? raw });
      }
      return kweliMcpHandler.fetch(forward, env, ctx);
    }

    if (!belongsToProvider) {
      // The provider injects this binding on its own default-handler path;
      // dispatching ourselves means supplying it ourselves.
      if (!env.OAUTH_PROVIDER) env.OAUTH_PROVIDER = getOAuthApi(options, env);
      return defaultHandler.fetch(request, env, ctx);
    }

    return provider.fetch(request, env, ctx);
  },
};

export default {
  /**
   * Every answer names the version that gave it, so the check before a release
   * knows that it asked the new one (.github/workflows/release.yml).
   */
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const answer = await worker.fetch(request, env, ctx);
    if (!env.CF_VERSION_METADATA) return answer;
    const named = new Response(answer.body, answer);
    named.headers.set("x-worker-version", env.CF_VERSION_METADATA.id);
    return named;
  },
};
