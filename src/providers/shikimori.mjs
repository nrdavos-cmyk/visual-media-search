// Shikimori — Russian anime/manga database with a public API (https://shikimori.io/api/doc).
// Used to add Russian titles and synopses to AniList cards (Shikimori ids == MyAnimeList ids)
// and to resolve Russian-language queries to MAL ids. Rate limit: 5 rps / 90 rpm, User-Agent required.

const BASE = "https://shikimori.io";
const HEADERS = { "User-Agent": "VisualMediaSearch/0.3 (+https://github.com/nrdavos-cmyk/visual-media-search)", Accept: "application/json" };

const nameCache = new Map(); // "anime:123" -> russian title
const descCache = new Map(); // "anime:123" -> russian description

export const hasCyrillic = (s) => /[а-яё]/i.test(s ?? "");
const endpoint = (kind) => (kind === "anime" ? "animes" : kind === "light_novel" ? "ranobe" : "mangas");
const key = (kind, id) => `${endpoint(kind)}:${id}`;

async function get(path) {
  const res = await fetch(BASE + path, { headers: HEADERS, redirect: "follow", signal: AbortSignal.timeout(10000) });
  if (res.status === 429) { await new Promise((r) => setTimeout(r, 1100)); return get(path); }
  if (!res.ok) return null;
  return res.json();
}

function cleanBB(text) {
  return (text ?? "")
    .replace(/\[(character|person|anime|manga|ranobe)=\d+\]([^[]*)\[\/\1\]/g, "$2")
    .replace(/\[\[([^\]]+)\]\]/g, "$1")
    .replace(/\[\/?[a-z_]+(=[^\]]*)?\]/gi, "")
    .replace(/\r/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Russian title search → list of MAL ids in Shikimori's relevance order.
export async function searchIds(query, kind = "anime", limit = 20) {
  const list = await get(`/api/${endpoint(kind)}?search=${encodeURIComponent(query)}&limit=${Math.min(limit, 50)}&order=popularity`);
  return (list ?? []).map((x) => {
    if (x.russian) nameCache.set(key(kind, x.id), x.russian);
    return x.id;
  });
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

// Add Russian title + synopsis to AniList cards in place. Failures are silent (English stays).
export async function enrich(cards) {
  const withMal = cards.filter((c) => c.malId);
  if (!withMal.length) return cards;
  try {
    // 1) titles: one batch request per endpoint
    const byEp = {};
    for (const c of withMal) if (!nameCache.has(key(c.kind, c.malId))) (byEp[endpoint(c.kind)] ??= []).push(c.malId);
    await Promise.all(Object.entries(byEp).map(async ([ep, ids]) => {
      const list = await get(`/api/${ep}?ids=${ids.join(",")}&limit=50`);
      for (const x of list ?? []) nameCache.set(`${ep}:${x.id}`, x.russian || "");
    }));
    // 2) synopses: per title, gently (≤4 parallel, cached)
    const need = withMal.filter((c) => !descCache.has(key(c.kind, c.malId))).slice(0, 24);
    await pool(need, 4, async (c) => {
      const d = await get(`/api/${endpoint(c.kind)}/${c.malId}`);
      descCache.set(key(c.kind, c.malId), cleanBB(d?.description));
      if (d?.russian) nameCache.set(key(c.kind, c.malId), d.russian);
    });
  } catch { /* keep English */ }
  for (const c of withMal) {
    const ru = nameCache.get(key(c.kind, c.malId));
    const desc = descCache.get(key(c.kind, c.malId));
    if (ru) { c.altTitle = c.title; c.title = ru; }
    if (desc) c.description = desc;
    if (ru || desc) c.links = [...c.links, { label: "Shikimori", url: `https://shikimori.io/${endpoint(c.kind)}/${c.malId}` }];
  }
  return cards;
}
