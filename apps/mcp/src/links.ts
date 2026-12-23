// Kweli's public pages, named wherever a client or a person can be told about
// them: the server info, the OAuth metadata and the landing page. MCP has no
// field for a support link, so help travels in those and in the instructions.
export const KWELI_SITE = "https://kweli.mukoko.com";
export const KWELI_HELP = `${KWELI_SITE}/en/help`;
export const KWELI_PRIVACY = `${KWELI_SITE}/en/privacy`;
export const KWELI_TERMS = `${KWELI_SITE}/en/terms`;

const png = (size: number) => ({
  src: `${KWELI_SITE}/icons/kweli-icon-${size}.png`,
  mimeType: "image/png",
  sizes: [`${size}x${size}`],
});

/** Kweli's mark. PNG first: every MCP client must read PNG, not SVG. */
export const KWELI_ICONS = [
  png(192),
  png(512),
  {
    src: `${KWELI_SITE}/favicon.svg`,
    mimeType: "image/svg+xml",
    sizes: ["any"],
  },
];
