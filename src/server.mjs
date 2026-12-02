// Visual Media Search — MCP App (MCP Apps extension, spec 2026-01-26).
// Renders anime / manga / manhwa / manhua / light-novel results as an
// interactive poster grid inside Claude, with source attribution and links.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { registerAppTool, registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import express from "express";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { z } from "zod";
import * as anilist from "./providers/anilist.mjs";
import * as tvmaze from "./providers/tvmaze.mjs";
import * as tmdb from "./providers/tmdb.mjs";
import * as openlibrary from "./providers/openlibrary.mjs";

// kind -> provider. Series use TMDB when a key is configured, otherwise TVmaze (no key needed).
function providerFor(kind) {
  if (["anime", "manga", "manhwa", "manhua", "light_novel"].includes(kind)) return anilist;
  if (kind === "movie") return tmdb;
  if (kind === "series") return tmdb.enabled() ? tmdb : tvmaze;
  if (kind === "book") return openlibrary;
  throw new Error(`Unknown kind: ${kind}`);
}

const require = createRequire(import.meta.url);
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const WIDGET_URI = "ui://visual-media-search/grid.html";

// Hosts we are willing to fetch posters from (SSRF guard). Add new providers' CDNs here.
const IMAGE_HOSTS = new Set([...anilist.ANILIST_IMAGE_HOSTS, "cdn.myanimelist.net",
  ...tvmaze.IMAGE_HOSTS, ...tmdb.IMAGE_HOSTS, ...openlibrary.IMAGE_HOSTS]);

// ---------- widget HTML with the ext-apps bundle inlined (iframe CSP blocks CDNs) ----------
const bundle = readFileSync(require.resolve("@modelcontextprotocol/ext-apps/app-with-deps"), "utf8")
  .replace(/export\{([^}]+)\};?\s*$/, (_, body) =>
    "globalThis.ExtApps={" + body.split(",").map((p) => {
      const [local, exported] = p.split(" as ").map((s) => s.trim());
      return `${exported ?? local}:${local}`;
    }).join(",") + "};");
const widgetTemplate = readFileSync(path.join(ROOT, "widgets", "grid.html"), "utf8");
const widgetHtml = widgetTemplate.replace("/*__EXT_APPS_BUNDLE__*/", () => bundle);

// ---------- small caches ----------
const posterCache = new Map(); // url -> data URL
const POSTER_CACHE_MAX = 500;

const MAX_IMAGE_BYTES = 100_000; // base64 ≈ 133k chars — stays under the host's ~150k-char tool-result cap
const UA = { "User-Agent": "VisualMediaSearch/0.2 (+https://github.com/nrdavos-cmyk/visual-media-search)" };

async function fetchImage(url) {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(8000) });
  if (!res.ok) return { err: `HTTP ${res.status}` };
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_IMAGE_BYTES) return { err: `too large (${buf.length} B)` };
  const mime = res.headers.get("content-type") ?? "image/jpeg";
  return { data: `data:${mime};base64,${buf.toString("base64")}` };
}

// Smaller variants to try when a poster is too big to inline.
function smallerVariants(url) {
  const out = [];
  if (url.includes("/cover/large/")) out.push(url.replace("/cover/large/", "/cover/medium/"));
  if (url.includes("/t/p/w342/")) out.push(url.replace("/t/p/w342/", "/t/p/w185/"));
  if (url.includes("-L.jpg")) out.push(url.replace("-L.jpg", "-M.jpg"));
  return out;
}

async function toDataUrl(url) {
  if (posterCache.has(url)) return { data: posterCache.get(url) };
  let host;
  try { host = new URL(url).hostname; } catch { return { err: "bad url" }; }
  if (!IMAGE_HOSTS.has(host)) return { err: "host not allowed" };
  let result;
  for (const u of [url, ...smallerVariants(url)]) {
    try { result = await fetchImage(u); } catch (e) { result = { err: String(e?.message ?? e) }; }
    if (result.data) break;
  }
  if (result.data) {
    if (posterCache.size >= POSTER_CACHE_MAX) posterCache.delete(posterCache.keys().next().value);
    posterCache.set(url, result.data);
  }
  return result;
}

// ---------- result shaping ----------
const MAX_PAYLOAD = 120_000;

function summaryForModel(cards, missing, shown = true) {
  const lines = cards.map((c, i) => {
    const u = { ep: "eps", ch: "ch", min: "min", pages: "pages" }[c.unit] ?? c.unit;
    const eps = c.total || c.released
      ? ` | ${u} ${c.released != null ? `${c.released}/` : ""}${c.total ?? "?"}`
      : "";
    return `${i + 1}. ${c.title}${c.altTitle ? ` (${c.altTitle})` : ""} | ${c.year ?? "?"} ${c.season ?? ""} ${c.format ?? ""} | ${c.status}` +
      ` | score ${c.score ?? "n/a"}/10${eps} | ${c.source}:${c.id}${c.malId ? ` mal:${c.malId}` : ""}` +
      (c.genres?.length ? ` | ${c.genres.slice(0, 4).join(", ")}` : "");
  });
  const srcs = [...new Set(cards.map((c) => c.attribution))].join(", ") || "n/a";
  let text = (shown ? `Shown to the user as a poster grid (${cards.length} titles, data and posters from ${srcs}):\n`
    : `Candidates (NOT shown to the user; ${cards.length} titles from ${srcs}). Pick the best and call show_media_cards:\n`) + lines.join("\n");
  if (missing?.length) text += `\nNot found: ${missing.join("; ")}`;
  return text;
}

function buildResult(heading, cards, extra = {}) {
  // Keep cards light: long synopses are clipped (the full text is one click away on the source page).
  const clip = (n) => cards.map((c) => ({ ...c, description: c.description.length > n ? c.description.slice(0, n).trimEnd() + "…" : c.description }));
  let payload = { heading, cards: clip(500), ...extra };
  if (JSON.stringify(payload).length > MAX_PAYLOAD) payload.cards = clip(200);
  return {
    content: [{ type: "text", text: summaryForModel(payload.cards, extra.missing) }],
    structuredContent: payload,
  };
}

// ---------- shared: resolve a hand-picked list ----------
async function resolveList(kind, items) {
  return providerFor(kind).resolve(items, kind);
}

// ---------- MCP server ----------
const KIND = z.enum(["anime", "manga", "manhwa", "manhua", "light_novel", "movie", "series", "book"]);

const SEARCH_SHAPE = {
  query: z.string().optional().describe("Title search; Russian titles work for anime/manga kinds (via Shikimori)"),
  kind: KIND.default("anime"),
  yearFrom: z.number().int().optional(),
  yearTo: z.number().int().optional(),
  genres: z.array(z.string()).optional().describe("AniList genres, e.g. Action, Fantasy, Romance"),
  tags: z.array(z.string()).optional().describe("AniList tags, e.g. Isekai, Reincarnation, Revenge"),
  statuses: z.array(z.enum(["FINISHED", "RELEASING", "NOT_YET_RELEASED", "CANCELLED", "HIATUS"])).optional(),
  minScore: z.number().min(0).max(10).optional().describe("Minimum score on a 0–10 scale"),
  minReleased: z.number().int().optional().describe("Minimum episodes (anime) or chapters already released"),
  sort: z.enum(["popularity", "score", "trending", "newest", "relevance"]).optional(),
  limit: z.number().int().min(1).max(40).default(20),
  heading: z.string().max(120).optional(),
};

function createServer() {
  const server = new McpServer({ name: "visual-media-search", version: "0.2.0" });

  registerAppTool(server, "show_media_cards", {
    title: "Show media poster cards",
    description:
      "Display a hand-picked list of titles as an interactive poster grid in the chat " +
      "(poster, title, year, score, episodes/chapters released vs total, synopsis, links to the source page). " +
      "Kinds and sources: anime/manga/manhwa/manhua/light_novel → AniList; movie → TMDB; series → TMDB or TVmaze; book → Open Library. " +
      "Use this AFTER you have chosen titles that match the user's criteria. Identify each item by the source's id " +
      "(AniList id, TMDB/TVmaze id, Open Library work id like OL893414W), MyAnimeList id (malId), IMDb id (imdbId, films/series) or exact title; prefer ids. Put a short reason in `note` (in the user's language) " +
      "explaining why the title fits — it is shown on the card. Prefer a single call per answer (group sections into one grid) " +
      "— several grids in one reply are heavy on phones.",
    annotations: { title: "Show media cards", readOnlyHint: true, openWorldHint: true },
    inputSchema: {
      heading: z.string().max(120).optional().describe("Grid heading, in the user's language"),
      kind: KIND.default("anime").describe("Media kind of all items"),
      items: z.array(z.object({
        id: z.union([z.number().int(), z.string()]).optional().describe("Source id (AniList/TMDB/TVmaze number, Open Library work id)"),
        malId: z.number().int().optional().describe("MyAnimeList id (anime/manga kinds)"),
        imdbId: z.string().optional().describe("IMDb id like tt0903747 (movie/series)"),
        title: z.string().optional().describe("Title to search if no id is known (Russian or English)"),
        note: z.string().max(240).optional().describe("Why this title was picked"),
      })).min(1).max(40),
    },
    _meta: { ui: { resourceUri: WIDGET_URI } },
  }, async ({ heading, kind, items }) => {
    const { cards, missing } = await resolveList(kind, items);
    return buildResult(heading ?? "Подборка", cards, { missing });
  });

  registerAppTool(server, "search_media", {
    title: "Search media with posters",
    description:
      "Search for anime, manga, manhwa, manhua, light novels (AniList), movies (TMDB), series (TMDB or TVmaze) " +
      "or books (Open Library) and show results as an interactive poster grid in the chat. Supports text query, " +
      "years, genres, tags (AniList only, e.g. 'Isekai', 'Reincarnation'), status, minimum score (0–10) and minimum " +
      "released episodes/chapters. TVmaze (series without TMDB key) needs a text query. " +
      "Renders a heavy widget on every call, even with 0 results. Do NOT use it to explore or to try keywords — use " +
      "find_media for that. Call it only when the user explicitly wants raw search results. For recommendations: " +
      "find_media (as many times as needed) → show_media_cards ONCE with your picks.",
    annotations: { title: "Search media", readOnlyHint: true, openWorldHint: true },
    inputSchema: SEARCH_SHAPE,
    _meta: { ui: { resourceUri: WIDGET_URI } },
  }, async (args) => {
    const cards = await providerFor(args.kind).search(args);
    return buildResult(args.heading ?? (args.query ? `Поиск: ${args.query}` : "Результаты поиска"), cards);
  });

  // Text-only exploration: no widget, so Claude can research before showing ONE curated grid.
  server.registerTool("find_media", {
    title: "Find media (text only)",
    description:
      "Default research tool. Same filters as search_media but returns a compact text list and shows NOTHING to the user. " +
      "Plot premises like 'hero kicked out of the party' have no tag: search title words (e.g. 'Party', 'Tsuihou', " +
      "'Exiled', 'Banished') and use your own knowledge, then verify ids here. " +
      "Use this to explore candidates before picking titles for show_media_cards. Prefer this over search_media " +
      "whenever you will curate results yourself — every search_media call renders a heavy widget.",
    annotations: { title: "Find media", readOnlyHint: true, openWorldHint: true },
    inputSchema: SEARCH_SHAPE,
  }, async (args) => {
    const cards = await providerFor(args.kind).search(args);
    return { content: [{ type: "text", text: summaryForModel(cards, null, false) }] };
  });

  // Widget-only helper: posters are fetched server-side and returned as data: URLs,
  // because Claude's iframe CSP does not reliably allow remote images.
  registerAppTool(server, "get_posters", {
    title: "Get posters",
    description: "Internal: fetch poster images for the grid widget as data URLs.",
    annotations: { readOnlyHint: true },
    inputSchema: { urls: z.array(z.string().url()).min(1).max(2) },
    _meta: { ui: { resourceUri: WIDGET_URI, visibility: ["app"] } },
  }, async ({ urls }) => {
    const entries = await Promise.all(urls.map(async (u) => [u, await toDataUrl(u)]));
    const images = Object.fromEntries(entries.filter(([, r]) => r.data).map(([u, r]) => [u, r.data]));
    const errors = Object.fromEntries(entries.filter(([, r]) => !r.data).map(([u, r]) => [u, r.err]));
    return { content: [{ type: "text", text: `${Object.keys(images).length} posters` + (Object.keys(errors).length ? `; failed: ${JSON.stringify(errors)}` : "") }], structuredContent: { images } };
  });

  registerAppResource(server, "Media poster grid", WIDGET_URI, {
    description: "Interactive poster grid for media search results",
  }, async () => ({
    contents: [{
      uri: WIDGET_URI,
      mimeType: RESOURCE_MIME_TYPE,
      text: widgetHtml,
      _meta: {
        ui: {
          prefersBorder: true,
          // Fallback if inlined data URLs fail: allow posters straight from the providers' CDNs.
          csp: { resourceDomains: [...[...IMAGE_HOSTS].map((h) => `https://${h}`), "https://*.archive.org"] },
        },
      },
    }],
  }));

  return server;
}

// ---------- HTTP ----------
const app = express();
app.use(express.json({ limit: "1mb" }));
app.set("trust proxy", true);

const TOKEN = process.env.ACCESS_TOKEN;
function auth(req, res, next) {
  if (!TOKEN) return next();
  const h = req.get("authorization") || "";
  const key = req.get("x-api-key") || (h.startsWith("Bearer ") ? h.slice(7) : "") || req.query.key;
  if (key === TOKEN) return next();
  res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null });
}

app.get("/", (_req, res) => res.type("text").send("Visual Media Search MCP server. Endpoint: POST /mcp"));
app.get("/health", (_req, res) => res.json({ ok: true }));

app.post("/mcp", auth, async (req, res) => {
  const server = createServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => { transport.close(); server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: String(e) }, id: null });
  }
});
app.get("/mcp", (_req, res) => res.status(405).set("Allow", "POST").send("Method Not Allowed"));
app.delete("/mcp", (_req, res) => res.status(405).set("Allow", "POST").send("Method Not Allowed"));

// Public page with the same list UI, for hosts that can't render MCP Apps (e.g. agent mode):
// Claude opens /view?d=<base64url JSON {heading, kind, items}> in a browser pane.
function pageShim(payload) {
  return `globalThis.__VMS_PAGE=true;globalThis.ExtApps={applyHostStyleVariables:()=>{},App:class{
    constructor(){} async connect(){setTimeout(()=>this.ontoolresult?.({content:[],structuredContent:${payload}}),0)}
    getHostContext(){return{theme:matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light"}}
    sendMessage(){} updateModelContext(){}
    async callServerTool({arguments:a}){const r=await fetch("/posters",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(a)});return {structuredContent:await r.json()}}
    openLink({url}){window.open(url,"_blank","noopener")} }};`;
}
const pageCss = `<style>html,body{overflow:auto!important;background:Canvas}body{max-width:980px;margin:0 auto}</style>`;

app.get("/view", async (req, res) => {
  try {
    const spec = JSON.parse(Buffer.from(String(req.query.d ?? ""), "base64url").toString("utf8"));
    const kind = KIND.parse(spec.kind ?? "anime");
    const items = (spec.items ?? []).slice(0, 40);
    const { cards, missing } = await resolveList(kind, items);
    const payload = JSON.stringify({ heading: spec.heading ?? "Подборка", cards, missing }).replace(/</g, "\\u003c");
    const html = widgetTemplate.replace("/*__EXT_APPS_BUNDLE__*/", () => pageShim(payload))
      .replace("</head>", `<title>${(spec.heading ?? "Подборка").replace(/[<>&]/g, "")}</title>${pageCss}</head>`);
    res.type("html").send(html);
  } catch (e) {
    res.status(400).type("text").send("Bad request: " + e.message);
  }
});
app.post("/posters", async (req, res) => {
  const urls = (req.body?.urls ?? []).slice(0, 2);
  const entries = await Promise.all(urls.map(async (u) => [u, await toDataUrl(u)]));
  res.json({ images: Object.fromEntries(entries.filter(([, r]) => r.data).map(([u, r]) => [u, r.data])) });
});

// Dev-only preview: renders the widget in a normal browser with a fake host shim.
if (process.env.ENABLE_PREVIEW === "1") {
  app.get("/widget-preview", async (req, res) => {
    const kind = req.query.kind || "anime";
    const cards = req.query.q ? await anilist.search({ query: req.query.q, kind, limit: 12 })
      : await anilist.search({ kind, tags: ["Isekai"], yearFrom: 2025, sort: "score", limit: 12 });
    const payload = JSON.stringify({ heading: "Preview", cards });
    const shim = `globalThis.ExtApps={applyHostStyleVariables:()=>{},App:class{
      constructor(){} async connect(){setTimeout(()=>this.ontoolresult?.({content:[],structuredContent:${payload}}),50)}
      getHostContext(){return{theme:new URLSearchParams(location.search).get("theme")||"light"}}
      sendMessage(m){console.log("sendMessage",JSON.stringify(m))} updateModelContext(){}
      async callServerTool({arguments:a}){const r=await fetch("/preview-posters",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(a)});return {structuredContent:await r.json()}}
      openLink({url}){console.log("openLink",url)} }};`;
    res.type("html").send(widgetTemplate.replace("/*__EXT_APPS_BUNDLE__*/", shim));
  });
  app.post("/preview-posters", async (req, res) => {
    const entries = await Promise.all(req.body.urls.map(async (u) => [u, await toDataUrl(u)]));
    res.json({ images: Object.fromEntries(entries.filter(([, r]) => r.data).map(([u, r]) => [u, r.data])) });
  });
}

export default app;

// On Vercel the app is served as a serverless function (api/index.mjs); elsewhere run a normal HTTP server.
if (!process.env.VERCEL) {
  const PORT = Number(process.env.PORT ?? 3000);
  app.listen(PORT, () => console.log(`visual-media-search listening on :${PORT}`));
}
