// The whole sign-in, as an MCP client and a browser walk it: register,
// consent, WorkOS (stubbed), callback, token, then a gated tool called with
// that token through the real Worker entrypoint.

import {
  Client,
  StreamableHTTPClientTransport,
  validateAuthorizationResponseIssuer,
} from "@modelcontextprotocol/client";
import * as jose from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SIGN_IN_EXPIRED } from "../src/authkit-handler";
import worker from "../src/index";

const BASE = "https://kweli.mukoko.com/mcp";
const REDIRECT = "https://client.example.test/callback";
const WORKOS = "https://accounts.example.test";
const VERIFIER = "v".repeat(64);

const CTX = {
  waitUntil: () => undefined,
  passThroughOnException: () => undefined,
} as unknown as ExecutionContext;

/** Workers KV in memory: the calls the OAuth library and the handler make. */
function memoryKv() {
  const data = new Map<string, string>();
  return {
    data,
    get: async (key: string, opts?: string | { type?: string }) => {
      const value = data.get(key) ?? null;
      const type = typeof opts === "string" ? opts : opts?.type;
      return value !== null && type === "json" ? JSON.parse(value) : value;
    },
    put: async (key: string, value: string) => void data.set(key, value),
    delete: async (key: string) => void data.delete(key),
    list: async ({ prefix = "" }: { prefix?: string } = {}) => ({
      keys: [...data.keys()]
        .filter((name) => name.startsWith(prefix))
        .map((name) => ({ name })),
      list_complete: true,
    }),
  };
}

let kv: ReturnType<typeof memoryKv>;
let env: Env;
let exchanges: number;

const send = (url: string, init?: RequestInit) =>
  worker.fetch(new Request(url, { redirect: "manual", ...init }), env, CTX);

const form = (fields: Record<string, string>, cookie = ""): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded", cookie },
  body: new URLSearchParams(fields).toString(),
});

/** `name=value` of every cookie a response sets, as a Cookie header. */
const cookies = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");

const hidden = (html: string, name: string) =>
  new RegExp(`name="${name}" value="([^"]*)"`).exec(html)![1]!;

beforeEach(async () => {
  kv = memoryKv();
  exchanges = 0;
  env = {
    OAUTH_KV: kv,
    DB: {
      prepare: () => ({ bind: () => ({ first: async () => null }) }),
    },
    TELEMETRY_D1_DISABLED: "true",
    COOKIE_ENCRYPTION_KEY: "test-cookie-key",
    WORKOS_CLIENT_ID: "client_test",
    WORKOS_ISSUER: WORKOS,
    WORKOS_REQUIRED_PERMISSION: "mongodb:access",
  } as unknown as Env;

  const { publicKey, privateKey } = await jose.generateKeyPair("RS256");
  const jwk = { ...(await jose.exportJWK(publicKey)), kid: "k1", alg: "RS256" };
  const sign = (claims: jose.JWTPayload) =>
    new jose.SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(WORKOS)
      .setSubject("user_01")
      .setAudience("client_test")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${WORKOS}/oauth2/jwks`) return Response.json({ keys: [jwk] });
    if (url === `${WORKOS}/oauth2/token`) {
      // A WorkOS code is good for one exchange.
      if (exchanges++ > 0) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return Response.json({
        id_token: await sign({}),
        access_token: await sign({ scope: "openid mongodb:access" }),
        refresh_token: "workos-refresh",
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Register a client and consent, up to the redirect to WorkOS. */
async function consent() {
  const registered = (await (
    await send(`${BASE}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "sign-in test",
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: "none",
      }),
    })
  ).json()) as { client_id: string };

  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(VERIFIER),
  );
  const query = new URLSearchParams({
    response_type: "code",
    client_id: registered.client_id,
    redirect_uri: REDIRECT,
    code_challenge: jose.base64url.encode(new Uint8Array(digest)),
    code_challenge_method: "S256",
    state: "client-state",
    resource: BASE,
  });
  const page = await send(`${BASE}/authorize?${query}`);
  const html = await page.text();
  const toWorkos = await send(
    `${BASE}/authorize`,
    form(
      { state: hidden(html, "state"), csrf_token: hidden(html, "csrf_token") },
      cookies(page),
    ),
  );
  expect(toWorkos.status).toBe(302);
  const state = new URL(toWorkos.headers.get("location")!).searchParams.get(
    "state",
  )!;
  return { clientId: registered.client_id, state, cookie: cookies(toWorkos) };
}

const finish = (state: string, cookie: string) =>
  send(`${BASE}/callback`, form({ code: "workos-code", state }, cookie));

const issuer = async () =>
  (
    (await (
      await send(
        "https://kweli.mukoko.com/.well-known/oauth-authorization-server/mcp",
      )
    ).json()) as { issuer: string }
  ).issuer;

describe("signing in to the Kweli MCP", () => {
  it("returns the code under the issuer the metadata names", async () => {
    const { state, cookie } = await consent();
    const done = await finish(state, cookie);
    expect(done.status).toBe(302);
    const back = new URL(done.headers.get("location")!);
    expect(back.origin + back.pathname).toBe(REDIRECT);
    expect(back.searchParams.get("state")).toBe("client-state");
    // The check the official client makes before it redeems the code.
    const expectedIssuer = await issuer();
    expect(() =>
      validateAuthorizationResponseIssuer({
        iss: back.searchParams.get("iss") ?? undefined,
        expectedIssuer,
        issParameterSupported: true,
      }),
    ).not.toThrow();
  });

  it("survives a browser that loads the callback twice", async () => {
    const { state, cookie } = await consent();
    const url = `${BASE}/callback?code=workos-code&state=${state}`;
    for (let load = 0; load < 2; load++) {
      const page = await send(url, { headers: { cookie } });
      expect(page.status).toBe(200);
      expect(page.headers.get("cache-control")).toBe("no-store");
      const html = await page.text();
      expect(hidden(html, "code")).toBe("workos-code");
      expect(hidden(html, "state")).toBe(state);
    }
    expect(exchanges).toBe(0);
    expect((await finish(state, cookie)).status).toBe(302);
    expect(exchanges).toBe(1);
  });

  it("escapes what the callback page echoes", async () => {
    const page = await send(
      `${BASE}/callback?state=s&code=${encodeURIComponent('"><script>x')}`,
    );
    expect(await page.text()).not.toContain("<script>x");
  });

  it("spends a sign-in once, and only for the browser that began it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { state, cookie } = await consent();

    expect((await finish(state, "")).status).toBe(400);
    expect(exchanges).toBe(0);

    expect((await finish(state, cookie)).status).toBe(302);
    const left = [...kv.data.keys()];
    expect(left.filter((k) => /^oauth:(state|pkce):/.test(k))).toEqual([]);

    const again = await finish(state, cookie);
    expect(again.status).toBe(400);
    expect(await again.text()).toBe(SIGN_IN_EXPIRED);
    expect(exchanges).toBe(1);
  });

  it("gives a token that opens a gated tool, and refreshes it", async () => {
    const { clientId, state, cookie } = await consent();
    const back = new URL(
      (await finish(state, cookie)).headers.get("location")!,
    );
    const granted = await send(
      `${BASE}/token`,
      form({
        grant_type: "authorization_code",
        client_id: clientId,
        code: back.searchParams.get("code")!,
        code_verifier: VERIFIER,
        redirect_uri: REDIRECT,
        resource: BASE,
      }),
    );
    expect(granted.status).toBe(200);
    const first = (await granted.json()) as Record<string, string>;

    const refreshed = await send(
      `${BASE}/token`,
      form({
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: first.refresh_token!,
      }),
    );
    expect(refreshed.status).toBe(200);
    const second = (await refreshed.json()) as Record<string, string>;

    for (const token of [first.access_token, second.access_token]) {
      const client = new Client({ name: "sign-in-test", version: "0.0.0" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(BASE), {
          requestInit: { headers: { authorization: `Bearer ${token}` } },
          fetch: (input, init) =>
            worker.fetch(new Request(input, init), env, CTX),
        }),
      );
      const result = await client.callTool({
        name: "kweli_get_task_status",
        arguments: { taskId: "nope" },
      });
      // The tool's own answer, so the call got past the gate.
      expect(JSON.stringify(result.content)).toContain("no task with id");
      await client.close();
    }
  });
});

describe("a client that listens for changes", () => {
  it("is answered at once, because this server never announces any", async () => {
    const res = await send(BASE, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "subscriptions/listen",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "subscriptions/listen",
        params: {
          notifications: { toolsListChanged: true, resourcesListChanged: true },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    const body = await res.text();
    expect(res.status, body).toBe(200);
    expect(body).toContain("notifications/subscriptions/acknowledged");
  }, 5_000);
});
