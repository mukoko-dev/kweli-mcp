import type {
  AuthRequest,
  OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { normaliseAuthkitDomain } from "@kweli-mcp/workos-m2m";
import { Hono } from "hono";
import * as jose from "jose";
import { type CallbackClaims, verifyCallbackTokens } from "./callback-tokens";
import { iconSvg } from "./icon";
import { landingHtml } from "./landing";
import { KWELI_ICONS } from "./links";
import { mcpBasePath } from "./paths";
import { servePlaceIcon } from "./place-icon";
import type { Props } from "./props";
import { canonicalResource } from "./public-gate";
import {
  addApprovedClient,
  bindStateToSession,
  consumeOAuthState,
  createOAuthState,
  generateCSRFProtection,
  isClientApproved,
  OAuthError,
  renderApprovalDialog,
  renderCallbackContinue,
  validateCSRFToken,
  validateOAuthState,
} from "./workers-oauth-utils";

// --- PKCE helpers ---

function base64UrlEncode(buffer: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, "");
}

async function buildPkce(): Promise<{
  codeVerifier: string;
  codeChallenge: string;
}> {
  const codeVerifier = base64UrlEncode(
    crypto.getRandomValues(new Uint8Array(32)).buffer as ArrayBuffer,
  );
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(codeVerifier),
  );
  const codeChallenge = base64UrlEncode(hash);
  return { codeVerifier, codeChallenge };
}

/** The registered WorkOS redirect URI for whatever mount point we're serving. */
function callbackUrl(env: Env, requestUrl: string): string {
  return new URL(`${mcpBasePath(env)}/callback`, requestUrl).href;
}

async function startWorkOSFlow(
  env: Env,
  stateToken: string,
  requestUrl: string,
): Promise<string> {
  const { codeVerifier, codeChallenge } = await buildPkce();
  await env.OAUTH_KV.put(`oauth:pkce:${stateToken}`, codeVerifier, {
    expirationTtl: 600,
  });

  // Mount-relative, never origin-relative: on kweli.mukoko.com the origin root
  // is the Kweli web app, whose own `/callback` belongs to a *different* WorkOS
  // client. Sending our authorization code there would hand it to the wrong
  // OAuth client — silently, since that route exists and answers 200.
  const redirectUri = callbackUrl(env, requestUrl);
  // The Connect app exposes permissions as OAuth scopes. Request the required
  // permission so WorkOS grants it (in the token's `scope` claim) only when the
  // user's org role actually holds it.
  const scopes = ["openid", "email", "profile"];
  const requiredPermission = (env.WORKOS_REQUIRED_PERMISSION || "").trim();
  if (requiredPermission) scopes.push(requiredPermission);
  const params = new URLSearchParams({
    client_id: env.WORKOS_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: "code",
    state: stateToken,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    scope: scopes.join(" "),
  });
  // Pin the flow to our org so the token is organization-scoped.
  if (env.WORKOS_ORGANIZATION_ID) {
    params.set("organization_id", env.WORKOS_ORGANIZATION_ID);
  }
  const url = new URL("/oauth2/authorize", requireAuthkitDomain(env));
  url.search = params.toString();
  return url.href;
}

// ---

type HandlerEnv = { Bindings: Env & { OAUTH_PROVIDER: OAuthHelpers } };

export type KweliAuthkitApp = Hono<HandlerEnv>;

// Routes are declared mount-relative and mounted under the base path by
// createKweliAuthkitHandler below, so `/authorize` here is served at
// `https://kweli.mukoko.com/mcp/authorize`.
export const AUTHKIT_DOMAIN_MISSING = "WORKOS_ISSUER is not configured";

/**
 * The WorkOS AuthKit issuer, from configuration only — WORKOS_ISSUER, or its
 * legacy alias WORKOS_AUTHKIT_DOMAIN (the same precedence as
 * @kweli-mcp/workos-m2m's verifier). No compiled-in default, no fallback.
 * Parsed by `normaliseAuthkitDomain` into an https origin: a bare host or an
 * https origin is accepted, any path is dropped. Unset or unusable (http,
 * another scheme, credentials, unparseable) is `null`, so the sign-in routes
 * answer 503.
 */
export function authkitDomain(env: {
  WORKOS_ISSUER?: string;
  WORKOS_AUTHKIT_DOMAIN?: string;
}): string | null {
  try {
    return normaliseAuthkitDomain(
      (env.WORKOS_ISSUER || env.WORKOS_AUTHKIT_DOMAIN)?.trim() || undefined,
    );
  } catch {
    return null;
  }
}

export function requireAuthkitDomain(env: {
  WORKOS_ISSUER?: string;
  WORKOS_AUTHKIT_DOMAIN?: string;
}): string {
  const domain = authkitDomain(env);
  if (!domain) throw new Error(AUTHKIT_DOMAIN_MISSING);
  return domain;
}

const app = new Hono<HandlerEnv>();

// The sign-in flow needs the AuthKit issuer, which comes only from
// configuration. Without it, fail closed and say which setting is missing.
for (const path of ["/authorize", "/callback"]) {
  app.use(path, async (c, next) => {
    if (!authkitDomain(c.env)) {
      return c.text(`Service Unavailable: ${AUTHKIT_DOMAIN_MISSING}`, 503);
    }
    await next();
  });
}

app.get("/", (c) => {
  return c.html(landingHtml(mcpBasePath(c.env)), 200, {
    "Cache-Control": "public, max-age=300",
  });
});

app.get("/health", (c) => {
  return c.json({ worker: "kweli-mcp", status: "ok" });
});

function serveIcon() {
  return new Response(iconSvg, {
    headers: {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Cache-Control": "public, max-age=86400",
    },
  });
}
app.get("/favicon.ico", () => serveIcon());
app.get("/icon.svg", () => serveIcon());
app.get("/icon.png", (c) => c.redirect(KWELI_ICONS[0]!.src));

// A place's own icon, for its card. Open, as the search that names it is.
app.get("/place-icon/:host", (c) =>
  servePlaceIcon(c.req.raw, c.req.param("host"), c.env, (work) =>
    c.executionCtx.waitUntil(work),
  ),
);

app.get("/authorize", async (c) => {
  const oauthReqInfo = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
  const { clientId } = oauthReqInfo;
  if (!clientId) {
    return c.text("Invalid request", 400);
  }

  if (
    await isClientApproved(c.req.raw, clientId, c.env.COOKIE_ENCRYPTION_KEY)
  ) {
    const { stateToken } = await createOAuthState(oauthReqInfo, c.env.OAUTH_KV);
    const { setCookie: sessionBindingCookie } =
      await bindStateToSession(stateToken);
    const location = await startWorkOSFlow(c.env, stateToken, c.req.url);
    return new Response(null, {
      status: 302,
      headers: { "Set-Cookie": sessionBindingCookie, location },
    });
  }

  const { token: csrfToken, setCookie } = generateCSRFProtection();

  return renderApprovalDialog(c.req.raw, {
    client: await c.env.OAUTH_PROVIDER.lookupClient(clientId),
    csrfToken,
    server: {
      description:
        "Places, organizations and their verification across Africa. You sign in with your Mukoko account.",
      logo: new URL(`${mcpBasePath(c.env)}/icon.svg`, c.req.url).href,
      name: "Mukoko Kweli",
    },
    setCookie,
    state: { oauthReqInfo },
  });
});

app.post("/authorize", async (c) => {
  try {
    const formData = await c.req.raw.formData();
    validateCSRFToken(formData, c.req.raw);

    const encodedState = formData.get("state");
    if (!encodedState || typeof encodedState !== "string") {
      return c.text("Missing state in form data", 400);
    }

    let state: { oauthReqInfo?: AuthRequest };
    try {
      state = JSON.parse(atob(encodedState));
    } catch {
      return c.text("Invalid state data", 400);
    }

    if (!state.oauthReqInfo || !state.oauthReqInfo.clientId) {
      return c.text("Invalid request", 400);
    }

    const approvedClientCookie = await addApprovedClient(
      c.req.raw,
      state.oauthReqInfo.clientId,
      c.env.COOKIE_ENCRYPTION_KEY,
    );

    const { stateToken } = await createOAuthState(
      state.oauthReqInfo,
      c.env.OAUTH_KV,
    );
    const { setCookie: sessionBindingCookie } =
      await bindStateToSession(stateToken);
    const location = await startWorkOSFlow(c.env, stateToken, c.req.url);

    const headers = new Headers({ Location: location });
    headers.append("Set-Cookie", approvedClientCookie);
    headers.append("Set-Cookie", sessionBindingCookie);
    return new Response(null, { status: 302, headers });
  } catch (error: unknown) {
    console.error("POST /authorize error:", error);
    if (error instanceof OAuthError) return error.toResponse();
    const message = error instanceof Error ? error.message : String(error);
    return c.text(`Internal server error: ${message}`, 500);
  }
});

app.get("/callback", async (c) => {
  const errorParam = c.req.query("error");
  if (errorParam) {
    // WorkOS often sends a code and no description (`invalid_scope` when the
    // app is not allowed WORKOS_REQUIRED_PERMISSION), so always show the code.
    const desc = c.req.query("error_description");
    console.error("WorkOS refused the sign-in:", errorParam, desc ?? "");
    return c.text(
      `Authorization denied: ${desc ? `${desc} (${errorParam})` : errorParam}`,
      400,
    );
  }

  const state = c.req.query("state");
  if (!state) return c.text("Missing state parameter", 400);
  const code = c.req.query("code");
  if (!code) return c.text("Missing authorization code", 400);

  // Finishing the sign-in spends single-use values, and a GET can arrive
  // twice: the iPhone in-app browser drops this navigation and repeats it.
  // So the GET spends nothing and hands over to one POST.
  return renderCallbackContinue(new URL(c.req.url).pathname, { code, state });
});

/** Shown when a sign-in can only be started again, never repaired. */
export const SIGN_IN_EXPIRED =
  "This sign-in has expired or was already used. Go back to Claude and connect Mukoko Kweli again.";

app.post("/callback", async (c) => {
  const form = await c.req.raw.formData();
  const state = form.get("state");
  const code = form.get("code");
  if (typeof state !== "string" || !state) {
    return c.text("Missing state parameter", 400);
  }
  if (typeof code !== "string" || !code) {
    return c.text("Missing authorization code", 400);
  }

  const codeVerifier = await c.env.OAUTH_KV.get(`oauth:pkce:${state}`);
  if (!codeVerifier) {
    console.error("sign-in callback: no PKCE verifier for this state");
    return c.text(SIGN_IN_EXPIRED, 400);
  }

  let oauthReqInfo: AuthRequest;
  let clearSessionCookie: string;
  try {
    const result = await validateOAuthState(c.req.raw, state, c.env.OAUTH_KV);
    oauthReqInfo = result.oauthReqInfo;
    clearSessionCookie = result.clearCookie;
  } catch (error: unknown) {
    if (error instanceof OAuthError) return error.toResponse();
    return c.text("Internal server error", 500);
  }

  if (!oauthReqInfo.clientId) {
    return c.text("Invalid OAuth request data", 400);
  }

  // Must be byte-identical to the one sent to /authorize, or WorkOS rejects
  // the exchange — hence the shared helper rather than a second literal.
  const redirectUri = callbackUrl(c.env, c.req.url);
  const tokenUrl = new URL("/oauth2/token", requireAuthkitDomain(c.env));
  const tokenRes = await fetch(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: c.env.WORKOS_CLIENT_ID,
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    }),
  });

  if (!tokenRes.ok) {
    console.error("WorkOS token exchange error:", await tokenRes.text());
    return c.text(SIGN_IN_EXPIRED, 400);
  }

  const tokens = (await tokenRes.json()) as {
    access_token: string;
    id_token?: string;
    refresh_token?: string;
  };

  const accessToken = tokens.access_token;
  const idToken = tokens.id_token ?? "";
  const refreshToken = tokens.refresh_token ?? "";

  // Verify, never just decode: signature against the AuthKit JWKS, `iss` bound
  // to the configured AuthKit issuer, the ID token's `aud` bound to our client
  // ID, and expiry. The access token's org and permissions feed the gates
  // below, so it is verified too. Any failure fails closed.
  let idClaims: CallbackClaims["id"];
  let atClaims: CallbackClaims["access"];
  try {
    const issuer = requireAuthkitDomain(c.env);
    const jwks = jose.createRemoteJWKSet(new URL("/oauth2/jwks", issuer));
    const verified = await verifyCallbackTokens(
      { idToken, accessToken },
      jwks,
      {
        issuer,
        clientId: c.env.WORKOS_CLIENT_ID,
      },
    );
    idClaims = verified.id;
    atClaims = verified.access;
  } catch (error) {
    console.error("WorkOS token verification failed:", error);
    return c.text(
      "Sign-in failed: the identity token could not be verified",
      400,
    );
  }

  const userId = typeof idClaims.sub === "string" ? idClaims.sub : "";
  if (!userId) {
    return c.text("Could not determine user identity from token", 400);
  }

  const userEmail =
    typeof idClaims.email === "string" ? idClaims.email : undefined;
  const rawGiven = idClaims.given_name;
  const rawFamily = idClaims.family_name;
  const userName =
    typeof idClaims.name === "string"
      ? idClaims.name
      : [rawGiven, rawFamily].filter((v) => typeof v === "string").join(" ") ||
        undefined;

  // The Connect app grants permissions as OAuth scopes, so the granted
  // permission lands in the space-delimited `scope` claim; also accept a
  // `permissions` array if present.
  const grantedScopes =
    typeof atClaims.scope === "string"
      ? atClaims.scope.split(" ").filter(Boolean)
      : [];
  const permissions: string[] = [
    ...(atClaims.permissions ?? []),
    ...grantedScopes,
  ];
  const organizationId = atClaims.org_id;

  const allowedOrgs = (c.env.WORKOS_ALLOWED_ORG_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (
    allowedOrgs.length > 0 &&
    (!organizationId || !allowedOrgs.includes(organizationId))
  ) {
    return c.text(
      "Your WorkOS organization is not authorized to use this MCP server.",
      403,
    );
  }

  const requiredPermission = (c.env.WORKOS_REQUIRED_PERMISSION || "").trim();
  if (requiredPermission && !permissions.includes(requiredPermission)) {
    return c.text(
      `Missing required permission "${requiredPermission}". Ask your WorkOS admin to grant it.`,
      403,
    );
  }

  const { redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
    // RFC 9207: the redirect's `iss` must equal the issuer in the metadata,
    // which index.ts publishes as the mount. The library only knows the origin,
    // and a client that sees two issuers drops the code without a word.
    request: {
      ...oauthReqInfo,
      issuer: canonicalResource(new URL(c.req.url).origin, mcpBasePath(c.env)),
    },
    userId,
    metadata: {},
    scope: permissions,
    props: {
      accessToken,
      idToken,
      refreshToken,
      permissions,
      organizationId,
      user: { id: userId, email: userEmail, name: userName },
    } satisfies Props,
  });

  await consumeOAuthState(state, c.env.OAUTH_KV);

  const headers = new Headers({ Location: redirectTo });
  if (clearSessionCookie) {
    headers.set("Set-Cookie", clearSessionCookie);
  }
  return new Response(null, { status: 302, headers });
});

/**
 * The worker's non-MCP surface (sign-in, callback, health, icons), mounted at
 * `basePath`. Built per mount point rather than exported as a fixed app so the
 * mount stays a configuration value.
 */
export function createKweliAuthkitHandler(basePath: string): KweliAuthkitApp {
  return new Hono<HandlerEnv>().route(basePath, app);
}
