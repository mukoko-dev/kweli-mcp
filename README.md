# Kweli MCP

> Mukoko Kweli's agentic surface — one MCP server and three place-generation
> agents, as a Turborepo of Cloudflare Workers.

[![CI](https://github.com/mukoko-dev/kweli-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/mukoko-dev/kweli-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=flat-square)](LICENSE)
![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?style=flat-square&logo=cloudflare&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-6-3178C6?style=flat-square&logo=typescript&logoColor=white)
![Turborepo](https://img.shields.io/badge/Turborepo-2-EF4444?style=flat-square&logo=turborepo&logoColor=white)
![WorkOS](https://img.shields.io/badge/Auth-WorkOS-6363F1?style=flat-square&logo=workos&logoColor=white)

**Node:** 22 | **Package manager:** pnpm 10.15 | **Target endpoint:**
`kweli.mukoko.com/mcp` | **Platform:**
[kweli.mukoko.com](https://kweli.mukoko.com)

---

## Status: not yet deployed

None of these Workers is live. `fundi-bulk.nyuchi.dev`,
`fundi-place.nyuchi.dev` and `kweli-review.nyuchi.dev` have no DNS records,
and `kweli.mukoko.com/mcp` is still answered by the Next.js route in
[`mukoko-dev/kweli`](https://github.com/mukoko-dev/kweli). The production
ingestion worker is still that repo's `workers/fundi-ingestion`, deployed at
`fundi-ingestion.nyuchi.dev`.

[`MIGRATION.md`](./MIGRATION.md) is the cutover checklist and lists what is
blocking — chiefly that a human must mint each M2M application's client secret
in the WorkOS dashboard, and that the D1 database and KV namespace ids here are
the _same_ ones the old worker is using, so both cannot run at once.

---

## What it is

`mukoko-dev/kweli`'s `workers/fundi-ingestion` was one Worker doing four jobs.
This repo split it into Workers that deploy independently, over shared packages.

Place generation now lives in **Fundi Places** (`nyuchi/fundi`, worker
`fundi-ingestion`). The region seeding and single-place agents that used to live
here were folded into it. The MCP's generation tools (`kweli_seed_region`,
`kweli_seed_admin_bulk`, `kweli_request_place`) call Fundi's `PlacesService` RPC
entrypoint over a service binding: no token, and Fundi stays the only writer of
places. Apps reach the same workflow through the servers API.

### Apps

| App                              | Worker                            | Custom domain             | What it does                                                                    |
| -------------------------------- | --------------------------------- | ------------------------- | ------------------------------------------------------------------------------- |
| `apps/mcp`                       | `kweli-mcp`                       | `kweli.mukoko.com/mcp*`   | The Kweli MCP — graph reads, verification, place generation. WorkOS OAuth-gated |
| `apps/verification-review-agent` | `kweli-verification-review-agent` | `kweli-review.nyuchi.dev` | **Stub.** Assists human review of ownership claims; never writes a tier         |

Each agent is a Cloudflare Agent — a SQLite-backed Durable Object, one instance
per task.

### Packages

| Package                 | What it holds                                                                                                                     |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `@kweli-mcp/mongo`      | Shared Mongo client and the verification-tier ladder                                                                              |
| `@kweli-mcp/shared`     | Ingestion task, region and ledger domain code; the Africa boundary guard; UUIDv7; Plus Codes                                      |
| `@kweli-mcp/skills`     | Overpass lookup, OSM classification, AI descriptions, Nominatim hierarchy, tile maths, What3Words, Wikidata, the Mongo write step |
| `@kweli-mcp/telemetry`  | W3C traceparent, spans, structured logs; stdout / D1 / OTLP sinks. Zero dependencies                                              |
| `@kweli-mcp/workos-m2m` | WorkOS `client_credentials` — `verify.ts` for agents, `mint.ts` for callers                                                       |

`@kweli-mcp/mongo` mirrors `kweli`'s own `lib/mongodb/client.ts` and
`lib/verification-tiers.ts`. **The two must never drift.**

---

## The MCP tools

Fifteen, in three groups. Read tools are safe to call freely; generation tools
enqueue real work on the agents.

**Generation** — forwarded to an agent's public `POST /tasks`:

| Tool                    | What it does                                                    |
| ----------------------- | --------------------------------------------------------------- |
| `kweli_seed_region`     | Enqueue a bulk seed for a region. Returns a task id immediately |
| `kweli_seed_admin_bulk` | Fan one intent (e.g. every African capital) out into many tasks |
| `kweli_request_place`   | Create exactly one named place, not an area sweep               |

**Ingestion inspection** — the D1 ledger and Mongo:

| Tool                       | What it does                                                |
| -------------------------- | ----------------------------------------------------------- |
| `kweli_get_task_status`    | Look a task up by id                                        |
| `kweli_get_task_records`   | Exactly what one task built, by logged id — deterministic   |
| `kweli_list_recent_places` | Tier-0 places Fundi created, newest or nearest first        |
| `kweli_compute_pluscode`   | Open Location Code from lat/lng, locally, no API            |
| `kweli_overpass_lookup`    | Query OSM/Overpass in a bounding box. Read-only             |
| `kweli_resolve_hierarchy`  | Reverse-geocode and preview the hierarchy a place would get |
| `kweli_list_geo_areas`     | Seeded administrative areas in `placesGeo`                  |

**Graph reads** — the public trust platform:

| Tool                     | What it does                            |
| ------------------------ | --------------------------------------- |
| `kweli_search_places`    | Search by name, city or area            |
| `kweli_get_place`        | One place by id or slug                 |
| `kweli_get_organization` | An organization's public trust profile  |
| `kweli_get_verification` | The tier for a place or an organization |
| `kweli_get_open_stats`   | Kweli in numbers, drawn as a card       |

The server runs on the official MCP TypeScript SDK v2
(`@modelcontextprotocol/server`). It is stateless Streamable HTTP with a fresh
server per request, validates `Origin`, and answers 2026-07-28 and 2025-era
clients. List tools take `limit`/`offset` and return `total`, `has_more` and
`next_offset`, and every result stays under 25,000 characters.

The graph reads and `kweli_compute_pluscode` are open, rate-limited to 60 calls
a minute per IP. Every other tool needs a WorkOS sign-in: called without one,
it answers 401 with an RFC 9728 `resource_metadata` pointer. The pre-prefix
names (`search_places`, `task_status`, …) and the Next.js MCP's `search_venues`
and `get_venue` stay callable as unlisted aliases. Evaluations live in
`apps/mcp/evals/evals.xml`.

---

## Observability

Every Worker emits OpenTelemetry-shaped events through
[`@kweli-mcp/telemetry`](./packages/telemetry). One user action keeps a single
`trace_id` from the MCP tool call, across the service binding, into the agent,
through the queue and down to the Mongo write — so a place that never appeared
can be traced back to the request that asked for it.

| Sink              | When                        | Query it with           |
| ----------------- | --------------------------- | ----------------------- |
| JSON to stdout    | Always                      | Cloudflare Workers Logs |
| D1 `agent_events` | When a `DB` binding exists  | `wrangler d1 execute`   |
| OTLP/HTTP         | When `OTLP_ENDPOINT` is set | Your OTLP backend       |

```sql
-- What has one agent been doing?
SELECT * FROM agent_events WHERE service_name = 'kweli-single-place-agent'
  ORDER BY timestamp DESC LIMIT 50;

-- Everything that happened during one user action, across every service.
SELECT service_name, name, duration_ms, status FROM agent_events
  WHERE trace_id = '4bf92f...' ORDER BY timestamp;

-- A task and the spans that produced it.
SELECT e.* FROM agent_events e
  JOIN tasks t ON t.trace_id = e.trace_id WHERE t.task_id = ?;
```

---

## Commands

```bash
pnpm install
pnpm build          # turbo run build
pnpm test           # turbo run test
pnpm type-check     # turbo run type-check
pnpm lint           # turbo run lint

pnpm --filter kweli-mcp dev      # per-app wrangler dev
pnpm --filter kweli-mcp deploy
```

Each app deploys independently — `wrangler deploy` from its own directory, or
`pnpm --filter <name> deploy` from the root. `mcp` binds Fundi Places
(`fundi-ingestion`, entrypoint `PlacesService`), so that worker must exist first.

CI runs `pnpm type-check`, `pnpm test` and `pnpm build` on Node 22 for every
pull request, plus the org lint gate.

A merge to `main` puts `kweli-mcp` live (`release.yml`), once the tests pass and
the new version has been used the way Claude uses it: uploaded with no traffic,
checked on its real address, and only then switched live. The check is
[mcp-check](https://github.com/nyuchi/.github/tree/main/.github/actions/mcp-check),
its settings are in `.github/connector-check.json`, and a version that fails
never goes live. `connector-watch.yml` runs it on the live address every six
hours and keeps an issue open while it fails. The other Workers are deployed by
hand.

`CLAUDE.md` carries the full architecture notes but is deliberately untracked,
so it will not be in your clone.

## Licence

Licensed under the [MIT Licence](LICENSE). © 2026 Nyuchi Web Services.
