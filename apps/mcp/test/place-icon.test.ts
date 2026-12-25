import { describe, expect, it } from "vitest";
import {
  fetchSiteIcon,
  iconLinks,
  imageType,
  publicHost,
  servePlaceIcon,
  websiteIconUrl,
} from "../src/place-icon";
import { cardMayLoad, PLACES_APP_CSP } from "../src/places-app";

const env = {
  COOKIE_ENCRYPTION_KEY: "test-key",
  MCP_BASE_PATH: "/mcp",
} as unknown as Env;

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>';

type Answer = { status?: number; to?: string; body?: BodyInit };

/** A web of fixed answers; everything else is unreachable. */
function web(pages: Record<string, Answer>) {
  const asked: string[] = [];
  const fetchImpl = async (url: string) => {
    asked.push(url);
    const a = pages[url];
    if (!a) throw new Error("unreachable");
    return new Response(a.body ?? null, {
      status: a.status ?? 200,
      headers: a.to ? { location: a.to } : {},
    });
  };
  return { asked, fetchImpl };
}

describe("publicHost", () => {
  it("takes public web addresses only", () => {
    expect(publicHost("http://www.Bronte.co.zw/rooms?a=1")).toBe(
      "www.bronte.co.zw",
    );
    for (const bad of [
      "bronte.co.zw",
      "ftp://bronte.co.zw",
      "javascript:alert(1)",
      "http://127.0.0.1/",
      "http://2130706433/",
      "http://0x7f.1/",
      "http://[::1]/",
      "http://localhost/",
      "http://metadata.google.internal/",
      "http://printer.local/",
      "http://bronte.co.zw:8080/",
      "http://user:pass@bronte.co.zw/",
      "https://kweli.mukoko.com/mcp",
      "https://x.nyuchi.workers.dev/",
    ])
      expect(publicHost(bad), bad).toBeNull();
  });
});

describe("iconLinks", () => {
  it("prefers the smallest icon that is still sharp, and skips SVG", () => {
    const html = `<head>
      <link rel="stylesheet" href="/a.css">
      <link rel="mask-icon" href="/mask.svg">
      <link rel="icon" type="image/svg+xml" href="/icon.svg">
      <link rel="shortcut icon" href="/old.ico">
      <LINK REL='icon' SIZES='512x512' HREF='/big.png'>
      <link rel=icon sizes=96x96 href=/i.png?a=1&amp;b=2>
      <link rel="apple-touch-icon" href="//cdn.example.org/touch.png">`;
    expect(iconLinks(html, "https://bronte.co.zw/en/")).toEqual([
      "https://bronte.co.zw/i.png?a=1&b=2",
      "https://cdn.example.org/touch.png",
      "https://bronte.co.zw/big.png",
      "https://bronte.co.zw/old.ico",
    ]);
  });
});

describe("fetchSiteIcon", () => {
  it("follows the site to the icon it names", async () => {
    const { fetchImpl } = web({
      "https://bronte.co.zw/": { status: 301, to: "https://www.bronte.co.zw/" },
      "https://www.bronte.co.zw/": { body: '<link rel="icon" href="/i.png">' },
      "https://www.bronte.co.zw/i.png": { body: PNG },
    });
    const icon = await fetchSiteIcon("bronte.co.zw", fetchImpl);
    expect(icon?.type).toBe("image/png");
    expect([...icon!.bytes]).toEqual([...PNG]);
  });

  it("falls back to http and to /favicon.ico", async () => {
    const { fetchImpl } = web({
      "http://bronte.co.zw/": { body: "<p>No icon named</p>" },
      "http://bronte.co.zw/favicon.ico": { body: PNG },
    });
    expect(await fetchSiteIcon("bronte.co.zw", fetchImpl)).not.toBeNull();
  });

  it("never follows a redirect or an icon to a private address", async () => {
    const { asked, fetchImpl } = web({
      "https://bronte.co.zw/": {
        body: '<link rel="icon" href="http://169.254.169.254/latest">',
      },
      "https://bronte.co.zw/favicon.ico": {
        status: 302,
        to: "http://10.0.0.1/",
      },
    });
    expect(await fetchSiteIcon("bronte.co.zw", fetchImpl)).toBeNull();
    expect(asked).toEqual([
      "https://bronte.co.zw/",
      "https://bronte.co.zw/favicon.ico",
    ]);
  });

  it("refuses what is not a small raster image, whatever it is called", async () => {
    for (const body of [SVG, "<!doctype html>", new Uint8Array(300_000)]) {
      const { fetchImpl } = web({
        "https://bronte.co.zw/": { body: "" },
        "https://bronte.co.zw/favicon.ico": { body },
      });
      expect(await fetchSiteIcon("bronte.co.zw", fetchImpl)).toBeNull();
    }
    expect(imageType(new Uint8Array([0, 0, 1, 0, 1, 0]))).toBe("image/x-icon");
    expect(imageType(new Uint8Array())).toBeNull();
  });

  it("gives up on a site that redirects for ever", async () => {
    const loop = { status: 302, to: "https://bronte.co.zw/" };
    const { asked, fetchImpl } = web({ "https://bronte.co.zw/": loop });
    expect(await fetchSiteIcon("bronte.co.zw", fetchImpl)).toBeNull();
    expect(asked.length).toBeLessThan(12);
  });
});

describe("servePlaceIcon", () => {
  const serve = (address: string, fetchImpl = web({}).fetchImpl, e = env) => {
    const host = new URL(address).pathname.split("/").at(-1)!;
    return servePlaceIcon(new Request(address), host, e, () => {}, fetchImpl);
  };
  const address = websiteIconUrl(env, "http://bronte.co.zw/rooms")!;

  it("serves a site's icon at the address a row carries", async () => {
    expect(address).toMatch(
      /^https:\/\/kweli\.mukoko\.com\/mcp\/place-icon\/bronte\.co\.zw\?s=[\w-]{22}$/,
    );
    const { fetchImpl } = web({
      "https://bronte.co.zw/": { body: "" },
      "https://bronte.co.zw/favicon.ico": { body: PNG },
    });
    const res = await serve(address, fetchImpl);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toContain("sandbox");
    expect(res.headers.get("cache-control")).toContain("max-age=604800");
  });

  it("fetches nothing for a host it did not sign", async () => {
    const { asked, fetchImpl } = web({});
    for (const other of [
      address.replace("bronte", "evil"),
      address.replace(/\?.*/, ""),
      address.slice(0, -1),
    ])
      expect((await serve(other, fetchImpl)).status, other).toBe(404);
    expect(asked).toEqual([]);
  });

  it("remembers that a site has no icon", async () => {
    const res = await serve(address);
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toContain("max-age=86400");
  });

  it("limits how many sites one caller can have fetched", async () => {
    const { asked, fetchImpl } = web({});
    const busy = {
      ...env,
      PUBLIC_RATE_LIMITER: { limit: async () => ({ success: false }) },
    } as unknown as Env;
    expect((await serve(address, fetchImpl, busy)).status).toBe(429);
    expect(asked).toEqual([]);
  });

  it("names no icon without a key or a public website", () => {
    expect(websiteIconUrl({} as Env, "https://bronte.co.zw")).toBeNull();
    expect(websiteIconUrl(env, "http://10.0.0.1/")).toBeNull();
  });
});

describe("the card", () => {
  it("may load the icons, and only logos on hosts its CSP names", () => {
    expect(PLACES_APP_CSP.resourceDomains).toContain(
      "https://kweli.mukoko.com",
    );
    expect(cardMayLoad("https://cdn.brandfetch.io/x/logo.png")).toBe(true);
    expect(cardMayLoad("https://a.googleusercontent.com/x")).toBe(true);
    for (const no of [
      "https://bronte.co.zw/logo.png",
      "http://cdn.brandfetch.io/x",
      "https://googleusercontent.com.evil.org/x",
      "nonsense",
    ])
      expect(cardMayLoad(no), no).toBe(false);
  });
});
