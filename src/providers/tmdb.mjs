// TMDB provider — films and series. Needs a free API key in TMDB_API_KEY
// (v3 key or v4 read-access token). https://developer.themoviedb.org
// TMDB terms require the notice: "This product uses the TMDB API but is not endorsed or certified by TMDB."

const BASE = "https://api.themoviedb.org/3";
export const IMAGE_HOSTS = ["image.tmdb.org"];
export const enabled = () => Boolean(process.env.TMDB_API_KEY);

async function get(path, params = {}) {
  const key = process.env.TMDB_API_KEY;
  if (!key) throw new Error("TMDB_API_KEY is not configured on the server.");
  const qs = new URLSearchParams({ language: process.env.TMDB_LANGUAGE || "ru-RU", ...params });
  const headers = { Accept: "application/json" };
  if (key.startsWith("eyJ")) headers.Authorization = `Bearer ${key}`; else qs.set("api_key", key);
  const res = await fetch(`${BASE}${path}?${qs}`, { headers, signal: AbortSignal.timeout(12000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`TMDB: HTTP ${res.status}`);
  return res.json();
}

const genreCache = {};
async function genreIds(media, names) {
  if (!names?.length) return undefined;
  genreCache[media] ??= (await get(`/genre/${media}/list`, { language: "en-US" }))?.genres ?? [];
  const ids = names.map((n) => genreCache[media].find((g) => g.name.toLowerCase() === n.toLowerCase())?.id).filter(Boolean);
  return ids.length ? ids.join("|") : undefined;
}

function toCard(d, media, note) {
  const isTv = media === "tv";
  const date = isTv ? d.first_air_date : d.release_date;
  let released = null;
  if (isTv) {
    if (d.status === "Ended" || d.status === "Canceled") released = d.number_of_episodes ?? null;
    else if (d.last_episode_to_air && d.seasons) {
      const le = d.last_episode_to_air;
      released = d.seasons.filter((s) => s.season_number > 0 && s.season_number < le.season_number)
        .reduce((n, s) => n + (s.episode_count ?? 0), 0) + le.episode_number;
    }
  }
  const imdb = d.external_ids?.imdb_id ?? d.imdb_id;
  return {
    source: "tmdb",
    id: d.id,
    kind: isTv ? "series" : "movie",
    title: isTv ? d.name : d.title,
    altTitle: (isTv ? d.original_name : d.original_title) !== (isTv ? d.name : d.title) ? (isTv ? d.original_name : d.original_title) : null,
    year: date ? Number(date.slice(0, 4)) : null,
    season: null,
    format: isTv ? (d.number_of_seasons ? `${d.number_of_seasons} сез.` : "Сериал") : "Фильм",
    status: isTv ? (d.status === "Returning Series" || d.status === "In Production" ? "RELEASING" : d.status === "Ended" ? "FINISHED" : d.status ?? null) : null,
    score: d.vote_count ? Math.round(d.vote_average * 10) / 10 : null,
    unit: isTv ? "ep" : "min",
    total: isTv ? d.number_of_episodes ?? null : d.runtime ?? null,
    released,
    genres: (d.genres ?? []).map((g) => g.name).slice(0, 4),
    studio: isTv ? d.networks?.[0]?.name ?? null : d.production_companies?.[0]?.name ?? null,
    description: d.overview ?? "",
    poster: d.poster_path ? `https://image.tmdb.org/t/p/w342${d.poster_path}` : null,
    links: [
      { label: "TMDB", url: `https://www.themoviedb.org/${media}/${d.id}` },
      ...(imdb ? [{ label: "IMDb", url: `https://www.imdb.com/title/${imdb}/` }] : []),
    ],
    attribution: "TMDB",
    ...(note ? { note } : {}),
  };
}

const details = (media, id) => get(`/${media}/${id}`, { append_to_response: "external_ids" });

const SORTS = { popularity: "popularity.desc", score: "vote_average.desc", newest: "primary_release_date.desc", trending: "popularity.desc" };

export async function search({ kind, query, limit = 20, yearFrom, yearTo, genres, minScore, sort, minReleased }) {
  const media = kind === "movie" ? "movie" : "tv";
  let results;
  if (query) {
    results = (await get(`/search/${media}`, { query, include_adult: "false" }))?.results ?? [];
  } else {
    const p = { include_adult: "false", sort_by: SORTS[sort ?? "popularity"] ?? "popularity.desc", "vote_count.gte": "50" };
    const dateKey = media === "movie" ? "primary_release_date" : "first_air_date";
    if (media === "tv" && p.sort_by.startsWith("primary_release_date")) p.sort_by = "first_air_date.desc";
    if (yearFrom) p[`${dateKey}.gte`] = `${yearFrom}-01-01`;
    if (yearTo) p[`${dateKey}.lte`] = `${yearTo}-12-31`;
    if (minScore) p["vote_average.gte"] = String(minScore);
    const g = await genreIds(media, genres);
    if (g) p.with_genres = g;
    results = (await get(`/discover/${media}`, p))?.results ?? [];
  }
  const full = await Promise.all(results.slice(0, Math.min(limit, 20)).map((r) => details(media, r.id)));
  let cards = full.filter(Boolean).map((d) => toCard(d, media));
  if (query) cards = cards.filter((c) => (!yearFrom || (c.year ?? 0) >= yearFrom) && (!yearTo || (c.year ?? 9999) <= yearTo) && (!minScore || (c.score ?? 0) >= minScore));
  if (minReleased && media === "tv") cards = cards.filter((c) => (c.released ?? 0) >= minReleased);
  return cards;
}

export async function resolve(items, kind) {
  const media = kind === "movie" ? "movie" : "tv";
  const cards = [];
  const missing = [];
  await Promise.all(items.map(async (it, i) => {
    let d = null;
    if (it.id) d = await details(media, it.id);
    else if (it.imdbId) {
      const f = await get(`/find/${it.imdbId}`, { external_source: "imdb_id" });
      const hit = (media === "movie" ? f?.movie_results : f?.tv_results)?.[0];
      if (hit) d = await details(media, hit.id);
    } else if (it.title) {
      const hit = (await get(`/search/${media}`, { query: it.title, include_adult: "false" }))?.results?.[0];
      if (hit) d = await details(media, hit.id);
    }
    if (d) cards[i] = toCard(d, media, it.note);
    else missing.push(it.title ?? `tmdb ${it.id ?? it.imdbId}`);
  }));
  return { cards: cards.filter(Boolean), missing };
}
