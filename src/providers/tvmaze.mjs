// TVmaze provider — free public API, no key (https://www.tvmaze.com/api).
// Data licensed CC BY-SA; attribution + link back required.

const BASE = "https://api.tvmaze.com";
export const IMAGE_HOSTS = ["static.tvmaze.com"];

async function get(path) {
  const res = await fetch(BASE + path, { signal: AbortSignal.timeout(12000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`TVmaze: HTTP ${res.status}`);
  return res.json();
}

const strip = (h) => (h ?? "").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').trim();

function episodes(show) {
  const seasons = show._embedded?.seasons ?? [];
  const total = seasons.reduce((n, s) => n + (s.episodeOrder ?? 0), 0) || null;
  let released = null;
  const prev = show._embedded?.previousepisode;
  if (show.status === "Ended") released = total;
  else if (prev && seasons.length) {
    released = seasons.filter((s) => s.number < prev.season).reduce((n, s) => n + (s.episodeOrder ?? 0), 0) + (prev.number ?? 0);
  }
  return { total, released, seasons: seasons.length || null };
}

export function toCard(show, note) {
  const { total, released, seasons } = episodes(show);
  return {
    source: "tvmaze",
    id: show.id,
    kind: "series",
    title: show.name,
    altTitle: show.network?.name ?? show.webChannel?.name ?? null,
    year: show.premiered ? Number(show.premiered.slice(0, 4)) : null,
    season: null,
    format: seasons ? `${seasons} сез.` : "Сериал",
    status: show.status === "Running" ? "RELEASING" : show.status === "Ended" ? "FINISHED" : show.status,
    score: show.rating?.average ?? null,
    unit: "ep",
    total, released,
    genres: show.genres ?? [],
    studio: null,
    description: strip(show.summary),
    poster: show.image?.medium ?? show.image?.original ?? null,
    links: [
      { label: "TVmaze", url: show.url },
      ...(show.externals?.imdb ? [{ label: "IMDb", url: `https://www.imdb.com/title/${show.externals.imdb}/` }] : []),
    ],
    attribution: "TVmaze",
    ...(note ? { note } : {}),
  };
}

const EMBED = "embed[]=seasons&embed[]=previousepisode";

export async function search({ query, limit = 20, yearFrom, yearTo, minScore, genres }) {
  if (!query) throw new Error("TVmaze search needs a text query (set TMDB_API_KEY for filter-only discovery).");
  const hits = (await get(`/search/shows?q=${encodeURIComponent(query)}`)) ?? [];
  const shows = await Promise.all(hits.slice(0, limit).map((h) => get(`/shows/${h.show.id}?${EMBED}`)));
  return shows.filter(Boolean).map((s) => toCard(s)).filter((c) =>
    (!yearFrom || (c.year ?? 0) >= yearFrom) && (!yearTo || (c.year ?? 9999) <= yearTo) &&
    (!minScore || (c.score ?? 0) >= minScore) &&
    (!genres?.length || genres.some((g) => c.genres.includes(g))));
}

export async function resolve(items) {
  const cards = [];
  const missing = [];
  await Promise.all(items.map(async (it, i) => {
    let show = null;
    if (it.id) show = await get(`/shows/${it.id}?${EMBED}`);
    else if (it.imdbId) {
      const s = await get(`/lookup/shows?imdb=${encodeURIComponent(it.imdbId)}`);
      if (s) show = await get(`/shows/${s.id}?${EMBED}`);
    } else if (it.title) show = await get(`/singlesearch/shows?q=${encodeURIComponent(it.title)}&${EMBED}`);
    if (show) cards[i] = toCard(show, it.note);
    else missing.push(it.title ?? `tvmaze ${it.id ?? it.imdbId}`);
  }));
  return { cards: cards.filter(Boolean), missing };
}
