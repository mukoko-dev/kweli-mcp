/**
 * A place's own icon for its card: the one on its record, or else the favicon
 * of the website the record lists.
 *
 * The favicon never costs a search anything. A row only carries an address on
 * this worker (`<base>/place-icon/<host>`), and the card asks for it after it
 * is drawn. The worker fetches it from the site once, then keeps the answer at
 * the edge, "no icon" included. Going through here also means the site never
 * sees who is looking, and the card's CSP need not admit the whole web.
 *
 * The sites belong to other people, so nothing about them is trusted:
 * - The host comes signed. This worker only fetches hosts it put in a row
 *   itself, so it is not an open proxy.
 * - Only public host names on the default ports, checked again on every
 *   redirect. Never an IP address, an internal name or our own hosts.
 * - Bounded in time, redirects and bytes.
 * - What comes back must be PNG, JPEG, GIF, WebP or ICO by its first bytes,
 *   whatever it claims to be. SVG is refused: it can carry script, and this
 *   answers on Kweli's own origin.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { KWELI_SITE } from "./links";
import { mcpBasePath } from "./paths";

const TIMEOUT_MS = 6_000;
const MAX_HOPS = 4;
const MAX_HTML_BYTES = 256 * 1024;
const MAX_ICON_BYTES = 200 * 1024;
const MAX_CANDIDATES = 3;
const FOUND_SECONDS = 7 * 24 * 3600;
const MISSING_SECONDS = 24 * 3600;

type IconEnv = Pick<Env, "MCP_BASE_PATH" | "COOKIE_ENCRYPTION_KEY"> & {
  PUBLIC_RATE_LIMITER?: Env["PUBLIC_RATE_LIMITER"];
};

const HOST =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,10}[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const INTERNAL =
  /(?:^|\.)(?:local|localhost|internal|intranet|lan|home|corp|arpa|onion|test|example|invalid)$/;
// Fetching our own hosts from here could loop back into this worker.
const OURS = /(?:^|\.)(?:mukoko\.com|nyuchi\.com|nyuchi\.dev|workers\.dev)$/;

/** The public host of a web address, or null when it is not one to fetch. */
export function publicHost(address: string): string | null {
  let url: URL;
  try {
    url = new URL(address.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.port || url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  if (host.length > 253 || !HOST.test(host)) return null;
  return INTERNAL.test(host) || OURS.test(host) ? null : host;
}

function sign(secret: string, host: string): string {
  return createHmac("sha256", secret)
    .update(`kweli:place-icon:v1:${host}`)
    .digest("base64url")
    .slice(0, 22);
}

/** Where a card finds the favicon of a place's website. */
export function websiteIconUrl(env: IconEnv, website: string): string | null {
  const host = env.COOKIE_ENCRYPTION_KEY ? publicHost(website) : null;
  if (!host) return null;
  const tag = sign(env.COOKIE_ENCRYPTION_KEY, host);
  return `${KWELI_SITE}${mcpBasePath(env)}/place-icon/${host}?s=${tag}`;
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** GET, following redirects by hand so that every host is checked. */
async function get(
  start: string,
  accept: string,
  signal: AbortSignal,
  fetchImpl: Fetch,
): Promise<{ response: Response; url: string } | null> {
  let url = start;
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    if (!publicHost(url)) return null;
    const response = await fetchImpl(url, {
      redirect: "manual",
      signal,
      headers: { accept, "user-agent": `KweliPlaceIcon/1.0 (+${KWELI_SITE})` },
    });
    const to = response.headers.get("location");
    if (response.status < 300 || response.status > 399 || !to)
      return response.ok ? { response, url } : null;
    await response.body?.cancel();
    url = new URL(to, url).href;
  }
  return null;
}

/** At most `max` bytes of a body, and whether there was more. */
async function read(response: Response, max: number) {
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let more = false;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > max) {
      chunks.push(value.subarray(0, max - size));
      size = max;
      more = true;
      await reader.cancel();
      break;
    }
    chunks.push(value);
    size += value.length;
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return { bytes, more };
}

/** The image type its first bytes say it is, or null. */
export function imageType(bytes: Uint8Array): string | null {
  const starts = (at: number, ...want: number[]) =>
    want.every((b, i) => bytes[at + i] === b);
  if (starts(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))
    return "image/png";
  if (starts(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0, 0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (starts(0, 0x52, 0x49, 0x46, 0x46) && starts(8, 0x57, 0x45, 0x42, 0x50))
    return "image/webp";
  if (starts(0, 0, 0, 1, 0)) return "image/x-icon";
  return null;
}

function attribute(tag: string, name: string): string {
  const m = new RegExp(
    `\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`,
    "i",
  ).exec(tag);
  return (m?.[1] ?? m?.[2] ?? m?.[3] ?? "").replace(/&amp;/gi, "&").trim();
}

/** The icons a page names, best first for a small square, as absolute URLs. */
export function iconLinks(html: string, pageUrl: string): string[] {
  const found: { url: string; rank: number }[] = [];
  for (const [tag] of html.matchAll(/<link\s[^>]{1,2000}>/gi)) {
    const rel = attribute(tag, "rel").toLowerCase().split(/\s+/);
    const touch = rel.some((r) => r.startsWith("apple-touch-icon"));
    const href = attribute(tag, "href");
    if (!href || (!touch && !rel.includes("icon"))) continue;
    if (/svg/i.test(attribute(tag, "type")) || /\.svg(?:$|[?#])/i.test(href))
      continue;
    const size =
      Number.parseInt(attribute(tag, "sizes"), 10) || (touch ? 180 : 32);
    // Drawn at 22px on screens of up to 3x: the smallest that is still sharp.
    const rank = size >= 64 ? size : 10_000 - size;
    try {
      found.push({ url: new URL(href, pageUrl).href, rank });
    } catch {
      // Not an address.
    }
  }
  found.sort((a, b) => a.rank - b.rank);
  return [...new Set(found.map((f) => f.url))];
}

/** A site's icon, or null when it has none that can be used. */
export async function fetchSiteIcon(
  host: string,
  fetchImpl: Fetch = (url, init) => fetch(url, init),
): Promise<{ bytes: Uint8Array; type: string } | null> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const attempt = (url: string, accept: string) =>
    get(url, accept, signal, fetchImpl).catch(() => null);

  let page = await attempt(`https://${host}/`, "text/html");
  if (!page && !signal.aborted)
    page = await attempt(`http://${host}/`, "text/html");
  if (signal.aborted) return null;

  const base = page?.url ?? `https://${host}/`;
  let named: string[] = [];
  if (page) {
    const html = await read(page.response, MAX_HTML_BYTES).catch(() => null);
    if (html) named = iconLinks(new TextDecoder().decode(html.bytes), base);
  }
  const candidates = [
    ...named.slice(0, MAX_CANDIDATES),
    new URL("/favicon.ico", base).href,
  ];
  for (const url of new Set(candidates)) {
    const icon = await attempt(url, "image/*");
    if (!icon) continue;
    const got = await read(icon.response, MAX_ICON_BYTES).catch(() => null);
    const type = got && !got.more ? imageType(got.bytes) : null;
    if (got && type) return { bytes: got.bytes, type };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Serving
// ---------------------------------------------------------------------------

function answer(icon: { bytes: Uint8Array; type: string } | null): Response {
  const headers = {
    "cache-control": `public, max-age=${icon ? FOUND_SECONDS : MISSING_SECONDS}`,
    "content-security-policy": "default-src 'none'; sandbox",
    "cross-origin-resource-policy": "cross-origin",
    "x-content-type-options": "nosniff",
  };
  return icon
    ? new Response(icon.bytes, {
        headers: { ...headers, "content-type": icon.type },
      })
    : new Response(null, { status: 404, headers });
}

/** GET `<base>/place-icon/<host>?s=<tag>`. */
export async function servePlaceIcon(
  request: Request,
  host: string,
  env: IconEnv,
  waitUntil: (work: Promise<unknown>) => void,
  fetchImpl?: Fetch,
): Promise<Response> {
  const url = new URL(request.url);
  const given = Buffer.from(url.searchParams.get("s") ?? "");
  const wanted = Buffer.from(
    env.COOKIE_ENCRYPTION_KEY ? sign(env.COOKIE_ENCRYPTION_KEY, host) : "",
  );
  if (
    !wanted.length ||
    given.length !== wanted.length ||
    !timingSafeEqual(given, wanted) ||
    publicHost(`https://${host}/`) !== host
  )
    return new Response(null, {
      status: 404,
      headers: { "cache-control": "no-store" },
    });

  // Node, where the tests run, has no edge cache.
  const cache = (globalThis as { caches?: { default?: Cache } }).caches
    ?.default;
  const key = `${url.origin}${url.pathname}`;
  const kept = await cache?.match(key);
  if (kept) return kept;

  if (env.PUBLIC_RATE_LIMITER) {
    const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
    const { success } = await env.PUBLIC_RATE_LIMITER.limit({
      key: `icon:${ip}`,
    });
    if (!success)
      return new Response(null, {
        status: 429,
        headers: { "retry-after": "60", "cache-control": "no-store" },
      });
  }

  const response = answer(
    await fetchSiteIcon(host, fetchImpl).catch(() => null),
  );
  if (cache) waitUntil(cache.put(key, response.clone()));
  return response;
}
