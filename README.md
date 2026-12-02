---
title: Visual Media Search
emoji: 🎴
colorFrom: indigo
colorTo: purple
sdk: docker
app_port: 7860
pinned: false
short_description: MCP App — anime/manga poster grid inside Claude
---

# Visual Media Search (MCP App)

A remote MCP server with an **MCP Apps** UI (`text/html;profile=mcp-app`). Claude calls a tool and the chat
shows an interactive poster grid: poster, title, year, score, released/total episodes or chapters, synopsis,
Claude's reason for picking the title, and buttons that open the title on AniList / MyAnimeList.

Data and posters come from the official public **AniList GraphQL API** (non-commercial use, no mass collection).
Every grid credits the source and links back to the original page.

## Tools

| Tool | Who calls it | What it does |
|---|---|---|
| `show_media_cards` | Claude | Shows titles Claude picked (by AniList id, MAL id or title) with a `note` on each card |
| `search_media` | Claude | Filtered search (query, years, genres, tags, status, min score, min released eps) → grid |
| `get_posters` | widget only (`visibility: ["app"]`) | Fetches posters server-side as `data:` URLs (allowlisted CDNs only) |

Kinds: `anime`, `manga`, `manhwa`, `manhua`, `light_novel`.

## Run locally

```bash
npm install
npm run dev            # http://localhost:3000/mcp ; preview: http://localhost:3000/widget-preview
```

Set `ACCESS_TOKEN` to require `Authorization: Bearer <token>` or `x-api-key: <token>` on `/mcp`.

## Deploy

- **Vercel** (recommended, free Hobby): import the GitHub repo → Deploy. Endpoint: `https://<project>.vercel.app/mcp`.
- **Render** (free, sleeps when idle): New → Blueprint → this repo (`render.yaml`).
- **Docker** anywhere: `docker build -t vms . && docker run -p 7860:7860 vms`.

## Connect to Claude

Customize → Connectors → **Add custom connector** → URL `https://<your-host>/mcp`.
If `ACCESS_TOKEN` is set, add it under **Request headers** as `x-api-key`.

## Extending to other media

Add a provider in `src/providers/` that returns the same card shape as `anilist.toCard()`
(`source, id, title, year, score, unit, total, released, description, poster, links[], attribution`),
add its image CDN to `IMAGE_HOSTS` in `src/server.mjs`, and register it in the tools.
Candidates: TMDB (films/series, free API key, attribution required), Open Library (books, covers API).
