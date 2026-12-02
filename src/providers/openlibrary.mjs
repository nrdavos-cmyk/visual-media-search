// Open Library provider — books, no key (https://openlibrary.org/developers/api).
// Covers API: please credit Open Library and link back; avoid bulk downloading.

const BASE = "https://openlibrary.org";
export const IMAGE_HOSTS = ["covers.openlibrary.org"];

const UA = { "User-Agent": "VisualMediaSearch/0.1 (MCP App; personal use)" };

async function get(path) {
  const res = await fetch(BASE + path, { headers: UA, signal: AbortSignal.timeout(15000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Open Library: HTTP ${res.status}`);
  return res.json();
}

const FIELDS = "key,title,subtitle,author_name,first_publish_year,cover_i,number_of_pages_median,ratings_average,ratings_count,subject,first_sentence,edition_count";
const cover = (id) => (id ? `https://covers.openlibrary.org/b/id/${id}-M.jpg` : null);

function docToCard(d, note, description) {
  const workId = d.key?.replace("/works/", "");
  return {
    source: "openlibrary",
    id: workId,
    kind: "book",
    title: d.title + (d.subtitle ? `: ${d.subtitle}` : ""),
    altTitle: d.author_name?.slice(0, 2).join(", ") ?? null,
    year: d.first_publish_year ?? null,
    season: null,
    format: "Книга",
    status: null,
    score: d.ratings_average ? Math.round(d.ratings_average * 20) / 10 : null, // 0–5 → 0–10
    scoreNote: d.ratings_count ? `${d.ratings_count} оценок на Open Library` : null,
    unit: "pages",
    total: d.number_of_pages_median ?? null,
    released: null,
    genres: (d.subject ?? []).slice(0, 4),
    studio: null,
    description: description ?? (Array.isArray(d.first_sentence) ? d.first_sentence[0] : d.first_sentence) ?? "",
    poster: cover(d.cover_i),
    links: [{ label: "Open Library", url: `https://openlibrary.org${d.key}` }],
    attribution: "Open Library",
    ...(note ? { note } : {}),
  };
}

const SORTS = { score: "rating", newest: "new", popularity: "readinglog", trending: "trending", relevance: undefined };

export async function search({ query, limit = 20, yearFrom, yearTo, genres, sort, minScore }) {
  const q = [query, ...(genres ?? []).map((g) => `subject:"${g}"`)];
  if (yearFrom || yearTo) q.push(`first_publish_year:[${yearFrom ?? "*"} TO ${yearTo ?? "*"}]`);
  const params = new URLSearchParams({ q: q.filter(Boolean).join(" ") || "*", fields: FIELDS, limit: String(Math.min(limit, 40)) });
  const s = SORTS[sort ?? (query ? "relevance" : "popularity")];
  if (s) params.set("sort", s);
  const data = await get(`/search.json?${params}`);
  return (data?.docs ?? []).map((d) => docToCard(d)).filter((c) => !minScore || (c.score ?? 0) >= minScore);
}

async function byWorkId(id, note) {
  const [work, hits] = await Promise.all([
    get(`/works/${id}.json`),
    get(`/search.json?q=key:"/works/${id}"&fields=${FIELDS}&limit=1`),
  ]);
  if (!work) return null;
  const d = hits?.docs?.[0] ?? { key: `/works/${id}`, title: work.title, cover_i: work.covers?.[0] };
  const desc = typeof work.description === "string" ? work.description : work.description?.value;
  return docToCard(d, note, desc?.split("\n\n")[0]);
}

export async function resolve(items) {
  const cards = [];
  const missing = [];
  await Promise.all(items.map(async (it, i) => {
    let card = null;
    if (it.id) card = await byWorkId(String(it.id).replace("/works/", ""), it.note);
    else if (it.title) {
      const data = await get(`/search.json?${new URLSearchParams({ q: it.title, fields: FIELDS, limit: "1" })}`);
      const d = data?.docs?.[0];
      if (d) card = (await byWorkId(d.key.replace("/works/", ""), it.note)) ?? docToCard(d, it.note);
    }
    if (card) cards[i] = card;
    else missing.push(it.title ?? `openlibrary ${it.id}`);
  }));
  return { cards: cards.filter(Boolean), missing };
}
