# Changelog

All notable changes to this repository are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Changed

- **Kweli in numbers is counted every six hours.** `kweli_get_open_stats` keeps
  its answer in Cloudflare's cache, and `countedAt` says when it was counted. If
  a new count fails, it gives the last one
  ([#143](https://github.com/mukoko-dev/kweli-mcp/issues/143)).
- **The places card's zoom buttons look like Kweli's.** They are two round
  buttons in one pill, as on the maps of the website, in place of the map
  library's white square, and they follow dark mode
  ([#137](https://github.com/mukoko-dev/kweli-mcp/issues/137)).
- **Kweli in numbers is a card.** `kweli_get_open_stats` now draws the places,
  countries, organizations and verified records Kweli lists, each with what it
  counts, and the countries with the most places. It counts only what people
  can find, names countries instead of giving ids, counts a city once however
  it is spelt, and gives the places that name no city as `placesWithoutCity`
  instead of as a city called null.
- The Worker's logs, traces and issues are on. A trace covers one request in
  ten, and stored addresses keep no query, because one can carry a sign-in
  code or an email.
- **`@cloudflare/workers-oauth-provider` 1.4.** The provider now requires
  `resourceMetadata.resource`. It is the request origin plus the mount (the
  URL the protected-resource document already advertised, and the audience
  existing grants carry). `authorization_servers` stays the mount, not the
  bare origin. Plain PKCE is no longer configurable; the library accepts
  S256 only.
- **The Kweli MCP (`apps/mcp`) runs on the official MCP TypeScript SDK v2**
  ([#57](https://github.com/mukoko-dev/kweli-mcp/issues/57)).
  `@modelcontextprotocol/server` 2.4.0 replaces `@modelcontextprotocol/sdk`
  1.32.1 and the `agents` package. The `KweliMcp` McpAgent Durable Object
  (one MCP session per object) is gone. `/mcp` is now the SDK's stateless
  Streamable HTTP handler with a fresh server per request: no
  `Mcp-Session-Id`, `GET` answers 405, and 2026-07-28 clients are served as
  well as 2025-era ones. The `v2` migration in `wrangler.jsonc` deletes the
  class; it held session state only. Mongo is now one client per request,
  closed when the request ends.
- **The connector says who it is.** It carries Kweli's own icon (PNG first, as
  the MCP specification asks of clients) in place of a generic one, and names
  the help, privacy and terms pages in its instructions, its sign-in metadata
  and its web page. The consent page says what signing in allows; it used to
  ask to "manage MongoDB".
- **A city search finds places that have no city of their own.** Most have
  none, so `kweli_search_places` with a city now also matches the town,
  district or province a place is in, which is the area it already shows.
- **Reads open one database connection per server, up front.** A request used
  to open more as it went, up to five a server, and each made its read wait
  for a new sign-in to the database.
- **The Worker runs beside the database.** It ran beside the caller, so every
  trip to the database crossed the Atlantic. `placement.region` has to change
  with the cluster's region.
- **`kweli_overpass_lookup` answers again, and says why when it can't.** It
  asked overpass-api.de, which refuses connections from Cloudflare's Workers,
  so it failed every time. It now asks the two public servers Fundi Places
  imports from, each of them once. The first holds Africa only, so a box
  elsewhere comes back empty. The Worker logs what each server answered, and
  the caller is told whether they are busy, turning Kweli away or out of time.
  The query declares 20 s where it declared 60, because Overpass admits queries
  by the time they declare. A query cut short no longer reads as an empty area.
- **The places card is more compact.** The map is smaller and the place cards
  lie over its lower part. What a card leaves out opens underneath when it is
  selected, and closes when it is selected again. Directions and Call are icon
  buttons on the card; the website moves to the details.
- **Tools are renamed with a `kweli_` prefix** (`kweli_search_places`,
  `kweli_get_place`, …). `task_status` and `task_records` become
  `kweli_get_task_status` and `kweli_get_task_records`. Every old name,
  including the Next.js MCP's `search_venues` and `get_venue`, stays callable
  as an unlisted alias on both the anonymous and the signed-in door. The
  open/gated split is unchanged.
- **Every tool**:
  - has a top-level `title`, a when-to-use description, all four annotations
    (generation tools are now `openWorldHint: true`) and an `outputSchema`;
  - returns `structuredContent` whose JSON is exactly the text block;
  - has bounded, described inputs (lat/lng ranges, string and limit bounds).
- **List tools paginate.** `kweli_search_places`, `kweli_list_recent_places`,
  `kweli_list_geo_areas`, `kweli_overpass_lookup` and `kweli_get_task_records`
  take `limit`/`offset` and return `total`, `count`, `has_more` and
  `next_offset`. Results are kept under a 25,000-character limit by returning
  fewer items.
- **Errors are actionable `isError` results** with no internal detail. An
  unconfigured graph now says "The Kweli graph is not connected on this
  deployment yet" instead of naming the missing secret.
- **Timeouts everywhere**: 25 s on Overpass, Nominatim and agent calls, and
  10 s `maxTimeMS` on every Mongo operation.

### Security

- **A hidden place reads as missing everywhere**
  ([#111](https://github.com/mukoko-dev/kweli-mcp/issues/111)).
  `kweli_get_place`, `kweli_get_verification`, `kweli_get_organization` and
  `kweli_list_recent_places` still answered for a place Kweli had taken down,
  such as a private home from the map import. They now follow the rule search
  already did: `isActive: false`, or archived, is not shown.
- `/mcp` validates `Origin` (a MUST of the Streamable HTTP transport). A foreign
  browser Origin gets 403; extra hosts can be allowed with
  `MCP_ALLOWED_ORIGINS`.
- The OAuth provider no longer accepts `plain` PKCE (`allowPlainPKCE: false`).
- `kweli_overpass_lookup` and `kweli_resolve_hierarchy` no longer accept an
  upstream endpoint argument; the Overpass and Nominatim endpoints are fixed
  server-side.

### Added

- **A place names the organization on record for it and the Mukoko Events
  coming up there**, in `kweli_search_places`, `kweli_get_place` and the
  places card. Both are matched by record id (`places.ownerEntityId`,
  `events.placeId`), never by a venue's name. A place with nothing linked says
  nothing.
- **A place's own icon on its card.** It is the logo on the place's record or,
  when there is none, the favicon of the website it lists. A search only names
  the icon's address; the card loads it after it is drawn, from
  `/mcp/place-icon/<host>`, which fetches it from the site once and keeps it at
  the edge for a week. The site is treated as untrusted
  (`apps/mcp/src/place-icon.ts`), and a card without an icon looks as before.
- **Directions in the maps app the person picks.** The card's directions button
  now offers Google Maps, Apple Maps, Waze and Maps.me underneath, by the web
  link each documents. `directionsUrl` in `kweli_get_place` stays Google Maps.
- `apps/mcp/test/sdk-server.test.ts`: 15 tests that drive the server through
  the SDK's own `Client` (tools/list, pagination, structured results, errors,
  legacy aliases, Origin, 405, the anonymous 401 with `resource_metadata`).
- `apps/mcp/evals/evals.xml`: ten read-only evaluations with
  string-comparable answers, verified through the SDK client.

### Fixed

- **The cards no longer trip over their own size when they open.** A card
  measured itself from inside its size watcher. WebKit then laid the page out
  again and reported the new size as an error, about once in 25 openings,
  which the release check counts as a fault. Both cards now measure in the
  next frame, and the map follows there too.
- **A swipe moves to the next place in the places card**
  ([#127](https://github.com/mukoko-dev/kweli-mcp/issues/127)). An iPhone
  didn't scroll the row of places at all. It now glides freely, without
  snapping, which slows a swipe there. With a place open, the one swiped to
  opens in its stead.
- **The places card says and does more with less**
  ([#123](https://github.com/mukoko-dev/kweli-mcp/issues/123)). "Open in
  Kweli" is on each place's card, where it shows before anything is opened. A
  place nobody has claimed says "Not claimed yet" in place of "Unverified", and
  `kweli_search_places` and `kweli_get_place` answer with `unclaimed` for it.
  The street or area comes before the Plus Code. The code opens the maps apps,
  the phone number starts a call, and an email address, where a place has one,
  starts an email, each with a way to copy it. Names are set in Noto Serif.
- **On a phone, the places card's button opens Kweli.** It opens the same
  search on the website, or the place itself when there is only one, because
  an iPhone showed no full-screen button and had no other way out of the card
  ([#121](https://github.com/mukoko-dev/kweli-mcp/issues/121)). It does the
  same wherever an app has no full screen, refuses it or doesn't answer. A tap
  on a link that an app leaves unanswered now says how to copy it.
- **The places card has its own full-screen button.** It is there when the app
  offers full screen, and says so when the app refuses. The map is taller there
  ([#119](https://github.com/mukoko-dev/kweli-mcp/issues/119)).
- **The places card shows in full, and answers the app it is in.** An empty
  line above it, left by its icon symbols, cost it as much off the bottom. It
  now reports the height of all it draws, answers when the app asks to move or
  close it, and keeps clear of the app's controls in full screen. Tests host
  it in WebKit and Chromium
  ([#117](https://github.com/mukoko-dev/kweli-mcp/issues/117)).
- **The places map card shows what Kweli knows, on Nyuchi Maps.** Search rows
  and `kweli_get_place` now carry the area, country and category a place points
  at, its tier in words (`tierName`), its Plus Code and a directions link, and
  the description Fundi writes to `content.description`. The card shows the
  place's own Bundu tier, gives directions, and draws its map with Nyuchi Maps in place of Leaflet and OpenStreetMap's tile servers.
- **Kweli links open the place's page.** `https://kweli.mukoko.com/bars/<id>`
  has no locale and answered 404; `url` is now the canonical page.
- **The Kweli MCP can read the graph again.** The deployed worker had no
  MongoDB connection, so every place, organization and geography read failed.
  It now reads the connection string from the account Secrets Store
  (`MUKOKO_MONGODB_RW_URI`), a stopgap until the shared Kweli Workers serve
  these reads (`apps/mcp/src/graph-uri.ts`).
- **Searches read from the database's replicas.** On the busy primary a search
  took 4 to 8 seconds, and one with few matches hit the 10 second limit.
- **Signing in from Claude completes.** The sign-in sent the person back with
  the issuer `https://kweli.mukoko.com`, while the metadata names
  `https://kweli.mukoko.com/mcp`. A client that compares the two (RFC 9207)
  dropped the code and never asked for a token. Both now name the mount.
- **A sign-in survives a page that loads twice.** The iPhone in-app browser can
  drop the callback and repeat it. The first load spent the sign-in, so the
  second answered "Invalid or expired PKCE state". Loading the callback now
  spends nothing, and one POST from it finishes the sign-in.
- **A client that listens for changes is answered at once.** The server never
  announces changed lists but advertised that it could, so Claude held
  requests open for four minutes each until it gave up on them.
- **A refused sign-in names its reason.** The callback page shows and logs the
  WorkOS error code (for example `invalid_scope`) instead of only
  "Authorization failed".
- **The verification ladder has five tiers, not four.** `get_verification`'s
  description said "the 4-tier Mukoko ladder" while listing tiers 0 to 4;
  `clampTier` in `@kweli-mcp/mongo` clamps to 0–4 and `VERIFICATION_TIERS` has
  five entries. The description and the `verification-tiers.ts` header now say
  five tiers (0 unverified, 1 community, 2 otp "Contact Verified", 3
  government, 4 licensed), matching the Mzizi registry's `--tier-*` roles
  ([mzizi-dev/mzizi-registry#543](https://github.com/mzizi-dev/mzizi-registry/issues/543)).
  Wording only; no tool behaviour changes.
