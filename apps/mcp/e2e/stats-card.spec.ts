import { expect, test } from "@playwright/test";
import { STATS_APP_HTML } from "../src/stats-app";
import { openCard, type Host } from "./host";

const STATS = {
  countedAt: "2026-12-29T14:00:00.000Z",
  figures: [
    { label: "Places", value: 184483, note: "People can find on Kweli now" },
    { label: "Countries", value: 49, note: "With at least one place" },
    {
      label: "Organizations",
      value: 23612,
      note: "People can find on Kweli now",
    },
    { label: "Verified", value: 32, note: "13 places and 19 organizations" },
  ],
  rankings: [
    {
      title: "Countries with the most places",
      rows: [
        { name: "South Africa", count: 60000 },
        { name: "Democratic Republic of the Congo", count: 30000 },
        { name: "<b>Zimbabwe</b>", count: 100 },
      ],
    },
  ],
};

const open = (page: Parameters<typeof openCard>[0], context = {}) =>
  openCard(page, context, undefined, STATS_APP_HTML);

const show = (host: Host, structuredContent: Record<string, unknown>) =>
  host.bridge.sendToolResult({ content: [], structuredContent });

const layout = (host: Host) =>
  host.card.locator("#app").evaluate((app) => {
    const page = document.body.getBoundingClientRect();
    return {
      top: app.getBoundingClientRect().top,
      cut: Math.ceil(page.bottom) - window.innerHeight,
      sideways: document.documentElement.scrollWidth - window.innerWidth,
    };
  });

for (const width of [320, 390, 430, 768]) {
  for (const theme of ["light", "dark"] as const) {
    test(`shows every number whole at ${width}px, ${theme}`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width, height: 760 });
      const host = await open(page, { theme });
      await show(host, STATS);
      const figures = host.card.locator(".figures > div");
      await expect(figures).toHaveCount(4);
      await expect(figures.first()).toContainText("Places");
      await expect(figures.first()).toContainText(/184.?483/);
      // A name is text, never markup.
      await expect(host.card.locator(".ranking li").last()).toContainText(
        "<b>Zimbabwe</b>",
      );
      await expect(host.card.locator("#foot")).toContainText("Counted");
      await expect
        .poll(() => layout(host))
        .toEqual({ top: 0, cut: 0, sideways: 0 });
      await page.screenshot({ path: info.outputPath("stats.png") });
    });
  }
}

test("a number that could not be read says so, never zero", async ({
  page,
}) => {
  const host = await open(page);
  await show(host, {
    figures: [{ label: "Places", value: null, note: "On Kweli" }],
  });
  const tile = host.card.locator(".figures > div");
  await expect(tile).toContainText("Could not be read just now");
  await expect(tile).not.toContainText("0");
});

test("an error is told in the tool's own words", async ({ page }) => {
  const host = await open(page);
  await host.bridge.sendToolResult({
    isError: true,
    content: [{ type: "text", text: "The count took too long. Try again." }],
  });
  await expect(host.card.locator("#body")).toHaveText(
    "The count took too long. Try again.",
  );
});

test("the button is big enough for a thumb and opens Kweli", async ({
  page,
}) => {
  const host = await open(page);
  await show(host, STATS);
  const button = host.card.locator("#site");
  expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(45);
  await button.click();
  await expect.poll(() => host.opened).toEqual(["https://kweli.mukoko.com/en"]);
});
