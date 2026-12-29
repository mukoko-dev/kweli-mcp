import { expect, test } from "@playwright/test";
import { PLACES_APP_HTML } from "../src/places-app";
import { openCard, type Host } from "./host";

function place(n: number, name = `Place ${n}`) {
  return {
    id: `place-${n}`,
    name,
    type: ["LocalBusiness"],
    category: "Restaurant",
    area: "Harare",
    country: "Zimbabwe",
    tier: n % 5,
    tierName: ["Unverified", "Community", "Contact", "Identity", "Licensed"][
      n % 5
    ],
    lat: -17.82 - n / 100,
    lng: 31.05 + n / 100,
    phone: "+263 242 000 000",
    url: `https://kweli.mukoko.com/en/place/${n}`,
    events: [],
  };
}

const LONG =
  "The Very Long Name of a Community Market and Cultural Centre That Does Not Fit on One Line of a Phone";

const RESULTS = {
  empty: { query: "Zimbabwe Travel", city: null, places: [] },
  one: { query: "Musika", city: null, places: [place(1)] },
  "one, long name": { query: LONG, city: "Harare", places: [place(1, LONG)] },
  many: {
    query: null,
    city: "Harare",
    places: Array.from({ length: 20 }, (_, i) =>
      place(i, i % 3 ? `Place ${i}` : `${LONG} ${i}`),
    ),
  },
};

async function show({ bridge }: Host, result: Record<string, unknown>) {
  await bridge.sendToolInput({ arguments: { query: result.query } });
  await bridge.sendToolResult({ content: [], structuredContent: result });
}

/** Where the card sits in the iframe, and how much of the page is cut off (below 0: left empty). */
function layout(host: Host) {
  return host.card.locator("#app").evaluate((app) => {
    const page = document.body.getBoundingClientRect();
    return {
      top: app.getBoundingClientRect().top,
      cut: Math.ceil(page.bottom) - window.innerHeight,
      sideways: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
}
const WHOLE = { top: 0, cut: 0, sideways: 0 };

for (const width of [320, 390, 430, 768]) {
  test.describe(`${width}px wide`, () => {
    test.use({ viewport: { width, height: 760 } });

    for (const [name, result] of Object.entries(RESULTS)) {
      test(`shows the whole card: ${name}`, async ({ page }, info) => {
        const host = await openCard(page);
        await show(host, result);
        await expect(host.card.locator("#title")).not.toContainText("…");
        await expect.poll(() => layout(host)).toEqual(WHOLE);
        await page.screenshot({
          path: info.outputPath(`${name}.png`),
          fullPage: true,
        });
      });
    }

    test("grows and shrinks with what is opened in it", async ({ page }) => {
      const host = await openCard(page);
      await show(host, RESULTS.many);
      // Its library is out of reach here, so the map folds away first.
      await expect(host.card.locator("#app")).toHaveClass(/nomap/);
      await expect.poll(() => layout(host)).toEqual(WHOLE);
      const closed = host.heights.at(-1)!;
      await host.card.locator(".pick").first().click();
      await expect.poll(() => host.heights.at(-1)!).toBeGreaterThan(closed);
      await expect.poll(() => layout(host)).toEqual(WHOLE);
      await host.card.locator(".pick").first().click();
      await expect.poll(() => host.heights.at(-1)!).toBe(closed);
    });
  });
}

test("answers the host before it is taken away", async ({ page }) => {
  const { bridge } = await openCard(page);
  // A host waits for this answer before it moves or closes the card.
  await expect(bridge.teardownResource({}, { timeout: 2000 })).resolves.toEqual(
    {},
  );
});

test("says that it works in full screen", async ({ page }) => {
  const { bridge } = await openCard(page);
  expect(bridge.getAppCapabilities()?.availableDisplayModes).toEqual([
    "inline",
    "fullscreen",
  ]);
});

test("opens in full screen, clear of the host's own controls", async ({
  page,
}, info) => {
  const insets = { top: 56, right: 0, bottom: 34, left: 0 };
  const host = await openCard(page, {
    displayMode: "fullscreen",
    safeAreaInsets: insets,
  });
  await show(host, RESULTS.empty);
  await expect(host.card.locator(".empty")).toBeVisible();
  await expect
    .poll(() => layout(host))
    .toEqual({ top: insets.top, cut: 0, sideways: 0 });
  await page.screenshot({ path: info.outputPath("fullscreen.png") });
});

test("tells its size again when it moves, and moves back", async ({ page }) => {
  const host = await openCard(page);
  await show(host, RESULTS.empty);
  await expect.poll(() => layout(host)).toEqual(WHOLE);
  const inline = host.heights.at(-1)!;

  let told = host.heights.length;
  await host.bridge.sendHostContextChange({
    displayMode: "fullscreen",
    safeAreaInsets: { top: 56, right: 0, bottom: 34, left: 0 },
  });
  await expect.poll(() => host.heights.length).toBeGreaterThan(told);
  expect(host.heights.at(-1)).toBe(inline + 90);

  told = host.heights.length;
  await host.bridge.sendHostContextChange({ displayMode: "inline" });
  await expect.poll(() => host.heights.length).toBeGreaterThan(told);
  expect(host.heights.at(-1)).toBe(inline);
});

const SEARCH = "https://kweli.mukoko.com/en/search";
const DESKTOP = { platform: "desktop" as const };

for (const width of [320, 390]) {
  test(`on a phone, its button opens the same search on Kweli's website: ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 760 });
    // Even where the app says that it has full screen, which this host does.
    const host = await openCard(page);
    const button = host.card.locator("#larger");
    await show(host, { ...RESULTS.many, query: "pharmacy & more" });
    await expect(button).toHaveAccessibleName("See all in Kweli");
    const box = (await button.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(host.opened).toEqual([]);
    await button.tap();
    await expect
      .poll(() => host.opened)
      .toEqual([`${SEARCH}?q=pharmacy%20%26%20more%20in%20Harare`]);
    expect(host.asked).toEqual([]);
    await expect(host.card.locator("#note")).toBeHidden();
    await expect.poll(() => layout(host)).toEqual(WHOLE);
    await page.screenshot({ path: info.outputPath("button.png") });
  });
}

test("its button opens a city and a search without results, and a place's own button opens the place", async ({
  page,
}) => {
  const host = await openCard(page);
  const button = host.card.locator("#larger");
  await show(host, RESULTS.one);
  await expect(button).toBeHidden();
  await host.card
    .getByRole("link", { name: "Open in Kweli: Place 1", exact: true })
    .tap();
  await show(host, RESULTS.many);
  await button.tap();
  await show(host, RESULTS.empty);
  await button.tap();
  await expect
    .poll(() => host.opened)
    .toEqual([
      "https://kweli.mukoko.com/en/place/1",
      `${SEARCH}?q=Harare`,
      `${SEARCH}?q=Zimbabwe%20Travel`,
    ]);
});

test("a tap says what to do when the app refuses the link, or never answers", async ({
  page,
}) => {
  const host = await openCard(page);
  await show(host, RESULTS.empty);
  const note = host.card.locator("#note");
  host.bridge.onopenlink = () => Promise.resolve({ isError: true });
  await host.card.locator("#larger").tap();
  await expect(note).toContainText("open the link");
  await expect(note).toContainText(`${SEARCH}?q=Zimbabwe%20Travel`);

  let answer = () => {};
  host.bridge.onopenlink = () =>
    new Promise((resolve) => {
      answer = () => resolve({});
    });
  await host.card.locator("#larger").tap();
  await expect(note).toBeHidden();
  await expect(note).toContainText("If nothing opened");
  await expect.poll(() => layout(host)).toEqual(WHOLE);
  // The person was only asked first, and said yes.
  answer();
  await expect(note).toBeHidden();
});

test("on a computer, its button asks for full screen", async ({ page }) => {
  const host = await openCard(page, DESKTOP);
  await show(host, RESULTS.many);
  const button = host.card.locator("#larger");
  await expect(button).toHaveAccessibleName("Open full screen");
  const box = (await button.boundingBox())!;
  expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
  expect(host.asked).toEqual([]);
  await button.tap();
  await expect.poll(() => host.asked).toEqual(["fullscreen"]);
  await host.bridge.sendHostContextChange({ displayMode: "fullscreen" });
  await expect(button).toBeHidden();
  await expect(host.card.locator("#note")).toBeHidden();
  await host.bridge.sendHostContextChange({ displayMode: "inline" });
  await expect(button).toBeVisible();
  await expect.poll(() => layout(host)).toEqual(WHOLE);
  expect(host.opened).toEqual([]);
});

test("on a computer without full screen, or where it is refused or not answered, its button opens the website", async ({
  page,
}) => {
  const host = await openCard(page, {
    ...DESKTOP,
    availableDisplayModes: ["inline"],
  });
  await show(host, RESULTS.empty);
  const button = host.card.locator("#larger");
  await expect(button).toHaveText("Open in Kweli");
  await button.tap();
  await expect.poll(() => host.opened).toHaveLength(1);

  await host.bridge.sendHostContextChange({
    availableDisplayModes: ["inline", "fullscreen"],
  });
  await expect(button).toHaveAccessibleName("Open full screen");
  host.bridge.onrequestdisplaymode = () => Promise.resolve({ mode: "inline" });
  await button.tap();
  await expect.poll(() => host.opened).toHaveLength(2);

  host.bridge.onrequestdisplaymode = () => new Promise(() => {});
  await button.tap();
  await expect.poll(() => host.opened).toHaveLength(3);
  expect(host.asked).toEqual([]);
});

// Claude Duet on an iPhone shows about this much of a card before "Show more".
const OPENING = 380;
for (const width of [390, 430]) {
  for (const name of ["one", "one, long name"] as const) {
    test(`"Open in Kweli" shows without "Show more": ${name}, ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 760 });
      const host = await openCard(page);
      await show(host, RESULTS[name]);
      // The map's library is out of reach here: give the map its room back.
      await expect(host.card.locator("#app")).toHaveClass(/nomap/);
      await host.card
        .locator("#app")
        .evaluate((app) => app.classList.remove("nomap"));
      const box = (await host.card.locator(".site").boundingBox())!;
      expect(box.y + box.height).toBeLessThanOrEqual(OPENING);
    });
  }
}

const DETAIL = {
  address: {
    houseNumber: "12",
    street: "Samora Machel Avenue",
    city: "Harare",
  },
  plusCode: "5GJG5XGJ+9W",
  phone: "+263 242 000 000",
  email: "hello+shop@example.org",
};

test("the code opens the maps apps, the phone number a call, the address an email", async ({
  page,
}, info) => {
  const host = await openCard(page, {}, DETAIL);
  await show(host, RESULTS.one);
  const { card, opened } = host;
  await expect(card.locator(".facts")).toContainText(
    /Address: 12 Samora Machel Avenue, Harare.*Plus Code: 5GJG5XGJ\+9W.*Phone: .*Email: /s,
  );
  const code = card.getByRole("button", { name: /^Plus Code/ });
  for (const row of await card.locator(".fact").all())
    expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);

  await code.tap();
  await expect(code).toHaveAttribute("aria-expanded", "true");
  await expect.poll(() => layout(host)).toEqual(WHOLE);
  await page.screenshot({ path: info.outputPath("maps.png"), fullPage: true });
  // Right under the code, not above the details.
  const ways = (await card.locator("#ways").boundingBox())!;
  expect(ways.y).toBeGreaterThan((await code.boundingBox())!.y);
  await card.getByRole("link", { name: "Apple Maps" }).tap();
  await code.tap();
  await expect(card.locator("#ways")).toBeHidden();
  // The icon on the card still opens them under the cards.
  await card.locator(".way").tap();
  await expect(card.locator("#ways")).toBeVisible();
  await expect(card.locator("#app > #ways")).toHaveCount(1);

  const note = card.locator("#note");
  await card.getByRole("link", { name: /^Phone/ }).tap();
  // An app can say yes and still start no call.
  await expect(note).toContainText("the number is +263242000000");
  await card.getByRole("link", { name: /^Email/ }).tap();
  await expect(note).toContainText("the address is hello+shop@example.org");
  await note.getByRole("button", { name: "Copy" }).tap();
  await expect(note.getByRole("button")).toHaveText(/^(Copied|Hold)/);
  await expect
    .poll(() => opened)
    .toEqual([
      expect.stringContaining("https://maps.apple.com/directions"),
      "tel:+263242000000",
      "mailto:hello%2Bshop@example.org",
    ]);
});

test("a swipe moves to the next place, and the open one follows", async ({
  page,
  browserName,
}, info) => {
  const host = await openCard(page, {}, DETAIL);
  await show(host, {
    ...RESULTS.many,
    places: [place(1), place(2), place(3)],
  });
  const { card } = host;
  const row = card.locator("#row");
  const on = card.locator(".place.on .name");
  const swipe = async () => {
    if (browserName === "chromium") {
      const { x, y, width } = (await row.boundingBox())!;
      const cdp = await page.context().newCDPSession(page);
      const finger = (type: "touchStart" | "touchMove", at: number) =>
        cdp.send("Input.dispatchTouchEvent", {
          type,
          touchPoints: [{ x: x + at, y: y + 60 }],
        });
      await finger("touchStart", width - 60);
      for (let at = width - 80; at > 60; at -= 20)
        await finger("touchMove", at);
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
      return;
    }
    // The other browser can't be swiped from here, so it gets what a swipe leaves behind.
    await row.evaluate((r) => {
      for (const type of ["touchstart", "touchmove"])
        r.dispatchEvent(new Event(type));
      r.scrollLeft += r.clientWidth * 0.8;
      r.dispatchEvent(new Event("touchend"));
    });
  };

  // Nothing is open: a swipe only looks further.
  await swipe();
  await expect
    .poll(() => row.evaluate((r) => r.scrollLeft))
    .toBeGreaterThan(200);
  await page.waitForTimeout(400);
  await expect(card.locator(".place.on")).toHaveCount(0);

  await card.locator(".pick").first().tap();
  await expect(on).toHaveText("Place 1");
  // The row moves to a card that is tapped, and that opens no other.
  await page.waitForTimeout(700);
  await expect(on).toHaveText("Place 1");

  await swipe();
  await expect(on).toHaveText("Place 2");
  await expect(card.locator("#detail")).toHaveAttribute(
    "aria-label",
    "More about Place 2",
  );
  await expect(card.locator(".facts")).toContainText("Plus Code");
  await expect.poll(() => layout(host)).toEqual(WHOLE);
  await page.screenshot({ path: info.outputPath("swipe.png"), fullPage: true });
});

test("without a street, the area comes before the code", async ({ page }) => {
  const host = await openCard(page, {}, { plusCode: "5GJG5XGJ+9W" });
  await show(host, RESULTS.one);
  await expect(host.card.locator(".facts")).toContainText(
    /Area: Harare, Zimbabwe.*Plus Code/s,
  );
  await expect(host.card.locator(".fact")).toHaveCount(1);
});

test("says that a place isn't claimed yet only when nobody has, and nothing is checked", async ({
  page,
}) => {
  const host = await openCard(page);
  await show(host, {
    ...RESULTS.many,
    places: [
      { ...place(0), unclaimed: true },
      place(5),
      { ...place(2), unclaimed: true },
    ],
  });
  await expect(host.card.locator(".tier")).toHaveText([
    "Not claimed yet",
    "Unverified",
    "Contact",
  ]);
});

test("starts again from nothing, and shows the same places", async ({
  page,
}) => {
  const first = await openCard(page);
  await show(first, RESULTS.many);
  await expect(first.card.locator("#app")).toHaveClass(/nomap/);
  await expect.poll(() => layout(first)).toEqual(WHOLE);
  const second = await first.restart();
  await expect(second.card.locator("#title")).toContainText("…");
  await show(second, RESULTS.many);
  await expect(second.card.locator(".place")).toHaveCount(20);
  await expect(second.card.locator("#app")).toHaveClass(/nomap/);
  await expect.poll(() => layout(second)).toEqual(WHOLE);
  expect(second.heights.at(-1)).toBe(first.heights.at(-1));
});

test("asks the host to open the map's credits, and stays", async ({ page }) => {
  const host = await openCard(page);
  await show(host, RESULTS.many);
  await expect(host.card.locator("#title")).not.toContainText("…");
  // The map library, which writes these links, is out of reach here.
  await host.card.locator("#map").evaluate((map) => {
    const credit = document.createElement("a");
    credit.href = "https://maps.nyuchi.com/";
    map.append(credit);
    credit.click();
  });
  await expect.poll(() => host.opened).toEqual(["https://maps.nyuchi.com/"]);
  await expect(host.card.locator("#title")).toBeVisible();
});

// The zoom buttons as maplibre-gl 5.24.2 makes and styles them. The rest of
// the library is out of reach here, so it stands still.
const ZOOM_LIBRARY = `<script>
  const css = document.createElement("style");
  css.textContent = \`
    .maplibregl-ctrl-top-left, .maplibregl-ctrl-top-right { pointer-events: none; position: absolute; z-index: 2; top: 0; }
    .maplibregl-ctrl-top-right { right: 0; }
    .maplibregl-ctrl { clear: both; pointer-events: auto; transform: translate(0); }
    .maplibregl-ctrl-top-right .maplibregl-ctrl { float: right; margin: 10px 10px 0 0; }
    .maplibregl-ctrl-group { background: #fff; border-radius: 4px; }
    .maplibregl-ctrl-group:not(:empty) { box-shadow: 0 0 0 2px rgba(0,0,0,.1); }
    .maplibregl-ctrl-group button { background-color: transparent; border: 0; box-sizing: border-box; cursor: pointer; display: block; height: 29px; outline: none; padding: 0; width: 29px; }
    .maplibregl-ctrl-group button+button { border-top: 1px solid #ddd; }
    .maplibregl-ctrl button .maplibregl-ctrl-icon { background-position: 50%; background-repeat: no-repeat; display: block; height: 100%; width: 100%; }
    .maplibregl-ctrl button:disabled .maplibregl-ctrl-icon { opacity: .25; }
    .maplibregl-ctrl-group button:focus:first-child { border-radius: 4px 4px 0 0; }
    .maplibregl-ctrl-group button:focus:last-child { border-radius: 0 0 4px 4px; }\`;
  class Bounds { extend() {} }
  class Still { on() {} addTo() { return this; } setLngLat() { return this; } }
  window.zoomed = [];
  window.maplibregl = {
    LngLatBounds: Bounds,
    Marker: Still,
    AttributionControl: Still,
    NavigationControl: class {
      onAdd() {
        const group = document.createElement("div");
        group.className = "maplibregl-ctrl maplibregl-ctrl-group";
        for (const [name, says] of [["in", "Zoom in"], ["out", "Zoom out"]]) {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "maplibregl-ctrl-zoom-" + name;
          button.title = says;
          button.setAttribute("aria-label", says);
          button.innerHTML = '<span class="maplibregl-ctrl-icon" aria-hidden="true"></span>';
          button.onclick = () => window.zoomed.push(name);
          group.append(button);
        }
        return group;
      }
    },
    Map: class extends Still {
      constructor() {
        super();
        document.head.append(css);
      }
      addControl(control, corner) {
        if (!control.onAdd) return;
        const at = document.createElement("div");
        at.className = "maplibregl-ctrl-" + corner;
        at.append(control.onAdd());
        document.getElementById("map").append(at);
      }
      easeTo() {} flyTo() {} setStyle() {} resize() {} remove() {}
      getZoom() { return 12; }
    },
  };
</script>`;

for (const theme of ["light", "dark"] as const) {
  test(`zooms with two round buttons in one pill: ${theme}`, async ({
    page,
  }, info) => {
    const host = await openCard(
      page,
      { theme },
      undefined,
      PLACES_APP_HTML.replace("<script>", () => `${ZOOM_LIBRARY}<script>`),
    );
    await show(host, RESULTS.many);
    const group = host.card.locator(".maplibregl-ctrl-group");
    await expect(group).toBeVisible();
    await page.screenshot({
      path: info.outputPath(`zoom-${theme}.png`),
      fullPage: true,
    });

    const look = await group.evaluate((g) => {
      const s = getComputedStyle(g);
      const app = getComputedStyle(document.getElementById("app")!);
      return {
        shadow: s.boxShadow,
        onTheCard: s.backgroundColor === app.backgroundColor,
        round: parseFloat(s.borderRadius) >= g.clientWidth / 2,
      };
    });
    expect(look).toEqual({ shadow: "none", onTheCard: true, round: true });

    // Clear of the cards, which start where the open map ends.
    const pill = (await group.boundingBox())!;
    const cards = (await host.card.locator("#row").boundingBox())!;
    expect(pill.y + pill.height).toBeLessThan(cards.y);

    for (const name of ["Zoom in", "Zoom out"]) {
      const button = host.card.getByRole("button", { name });
      const box = (await button.boundingBox())!;
      expect(box.width).toBe(box.height);
      expect(box.width).toBeGreaterThanOrEqual(36);
      await expect(button.locator("svg")).toBeVisible();
      await button.tap();
      await button.focus();
      expect(
        await button.evaluate((b) =>
          parseFloat(getComputedStyle(b).borderRadius),
        ),
      ).toBeGreaterThanOrEqual(box.width / 2);
    }
    expect(
      await group.evaluate(
        () => (window as unknown as { zoomed: string[] }).zoomed,
      ),
    ).toEqual(["in", "out"]);
  });
}

// WebKit reported this about once in 25 openings when the card measured itself
// from inside its size watcher (#132), so the card is opened many times.
test("opens again and again with no error in the page", async ({ page }) => {
  test.setTimeout(90_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  let host = await openCard(page);
  for (let i = 0; i < 100; i++) {
    if (i) host = await host.restart();
    await show(host, RESULTS.many);
    await page.waitForTimeout(100);
  }
  expect(errors).toEqual([]);
});
