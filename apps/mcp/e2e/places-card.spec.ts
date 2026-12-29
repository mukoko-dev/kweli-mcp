import { expect, test } from "@playwright/test";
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
    // Even where the app says that it has full screen: a phone can grant it and show nothing.
    const host = await openCard(page);
    const button = host.card.locator("#larger");
    await show(host, { ...RESULTS.many, query: "pharmacy & more" });
    await expect(button).toHaveText("Open in Kweli");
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

test("its button opens a place found alone, a city, and a search without results", async ({
  page,
}) => {
  const host = await openCard(page);
  const button = host.card.locator("#larger");
  await show(host, RESULTS.one);
  await button.tap();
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
