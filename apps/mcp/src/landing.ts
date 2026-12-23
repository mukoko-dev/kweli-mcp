// Minimal landing page served at the mount root. The MCP surface itself is the
// mount point exactly (`https://kweli.mukoko.com/mcp`); this is what a person
// who opens it in a browser sees.
import { KWELI_HELP, KWELI_PRIVACY, KWELI_TERMS } from "./links";

export function landingHtml(endpointPath = "/mcp"): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Mukoko Kweli for AI assistants</title>
    <link rel="icon" href="${endpointPath}/icon.svg" type="image/svg+xml" />
    <style>
      :root { color-scheme: light dark; }
      body { font: 16px/1.6 system-ui, sans-serif; max-width: 42rem; margin: 4rem auto; padding: 0 1.25rem; }
      code { background: rgba(127,127,127,0.15); padding: 0.1rem 0.35rem; border-radius: 0.25rem; }
      .muted { opacity: 0.7; }
    </style>
  </head>
  <body>
    <h1>Mukoko Kweli</h1>
    <p>Look up places and organizations across Africa, and how far each one is
      verified, from Claude or any assistant that speaks the Model Context
      Protocol.</p>
    <p>Add <code>${endpointPath}</code> on this site as a connector. Searching
      needs no account. Adding missing places, and checking on them, asks you to
      sign in with Mukoko.</p>
    <p><a href="${KWELI_HELP}">Help</a> ·
      <a href="${KWELI_PRIVACY}">Privacy</a> ·
      <a href="${KWELI_TERMS}">Terms</a></p>
    <p class="muted">© Nyuchi Web Services</p>
  </body>
</html>`;
}
