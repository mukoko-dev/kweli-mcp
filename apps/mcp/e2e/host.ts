/**
 * A host for Kweli's cards: the official MCP Apps bridge, with the card in
 * a sandboxed iframe that gets exactly the height the card asks for and clips
 * the rest, as Claude does in a conversation.
 *
 * The bridge runs in the test and talks to the page through a transport, so
 * nothing has to be bundled for the browser.
 */

import {
  AppBridge,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps/app-bridge";
import type { FrameLocator, Page } from "@playwright/test";
import { PLACES_APP_HTML } from "../src/places-app";

type Transport = Parameters<AppBridge["connect"]>[0];
type Message = Parameters<Transport["send"]>[0];

const HOST_URL = "https://host.example/";
const HOST_HTML = `<!doctype html><meta charset="utf-8" />
<style>body { margin: 0; background: #faf9f5; } iframe { display: block; border: 0; width: 100%; height: 0; }</style>
<iframe id="card" sandbox="allow-scripts allow-same-origin"></iframe>
<script>addEventListener("message", (e) => window.toHost(e.data));</script>`;

export interface Host {
  bridge: AppBridge;
  /** What is inside the iframe. */
  card: FrameLocator;
  /** Every height the card asked for, in order. */
  heights: number[];
  /** Every display mode the card asked for, in order. */
  asked: string[];
  /** Every address the card asked the host to open, in order. */
  opened: string[];
  /** Opens the card again from nothing, as a host does when it is scrolled back to. */
  restart: () => Promise<Host>;
}

export async function openCard(
  page: Page,
  context: McpUiHostContext = {},
  /** What `kweli_get_place` answers with. */
  detail?: Record<string, unknown>,
  html: string = PLACES_APP_HTML,
): Promise<Host> {
  // Nothing outside the card is needed: without its library the map gives way
  // to the cards, which is the layout these tests measure.
  await page.route("**/*", (route) =>
    route.request().url() === HOST_URL
      ? route.fulfill({ contentType: "text/html", body: HOST_HTML })
      : route.abort(),
  );

  let current: Transport | undefined;
  await page.exposeFunction("toHost", (message: Message) =>
    current?.onmessage?.(message),
  );
  await page.goto(HOST_URL);

  const start = async (): Promise<Host> => {
    const transport: Transport = {
      start: () => Promise.resolve(),
      send: (message: Message) =>
        page.evaluate((m) => {
          const frame = document.querySelector<HTMLIFrameElement>("#card")!;
          frame.contentWindow!.postMessage(m, location.origin);
        }, message),
      close: () => Promise.resolve(),
    };
    current = transport;

    const heights: number[] = [];
    const asked: string[] = [];
    const opened: string[] = [];
    const bridge = new AppBridge(
      null,
      { name: "test host", version: "1.0.0" },
      { openLinks: {}, serverTools: {} },
      {
        hostContext: {
          theme: "light",
          displayMode: "inline",
          availableDisplayModes: ["inline", "fullscreen"],
          platform: "mobile",
          ...context,
        },
      },
    );
    bridge.oncalltool = () =>
      Promise.resolve({ content: [], structuredContent: detail });
    bridge.onrequestdisplaymode = ({ mode }) => {
      asked.push(mode);
      return Promise.resolve({ mode });
    };
    bridge.onopenlink = ({ url }) => {
      opened.push(url);
      return Promise.resolve({});
    };
    bridge.addEventListener("sizechange", ({ height }) => {
      if (height === undefined) return;
      heights.push(height);
      page
        .evaluate((h) => {
          document.querySelector<HTMLElement>("#card")!.style.height = `${h}px`;
        }, height)
        // The last size can come as the test ends and its page closes.
        .catch(() => undefined);
    });
    const ready = new Promise<void>((resolve) => {
      bridge.addEventListener("initialized", () => resolve());
    });
    await bridge.connect(transport);
    await page.evaluate((html) => {
      const old = document.querySelector<HTMLIFrameElement>("#card")!;
      const fresh = old.cloneNode() as HTMLIFrameElement;
      fresh.style.height = "";
      fresh.srcdoc = html;
      old.replaceWith(fresh);
    }, html);
    await ready;
    return {
      bridge,
      card: page.frameLocator("#card"),
      heights,
      asked,
      opened,
      restart: start,
    };
  };
  return start();
}
