// AniList provider — official public GraphQL API (https://docs.anilist.co).
// Covers anime, manga, manhwa (KR), manhua (CN) and light novels.
// Terms: free non-commercial use, no hoarding / mass collection.

import * as shikimori from "./shikimori.mjs";

const ENDPOINT = "https://graphql.anilist.co";

export const ANILIST_IMAGE_HOSTS = ["s4.anilist.co", "img.anili.st"];

const MEDIA_FIELDS = `
  id idMal siteUrl type format status isAdult countryOfOrigin
  title { romaji english native }
  coverImage { extraLarge large medium color }
  season seasonYear startDate { year month day } endDate { year month day }
  averageScore meanScore popularity
  episodes duration chapters volumes
  nextAiringEpisode { episode airingAt }
  genres
  studios(isMain: true) { nodes { name } }
  description(asHtml: false)
`;

// Media "kinds" exposed to Claude, mapped onto AniList filters.
export const KINDS = {
  anime: { type: "ANIME" },
  manga: { type: "MANGA", countryOfOrigin: "JP", format_not_in: ["NOVEL"] },
  manhwa: { type: "MANGA", countryOfOrigin: "KR", format_not_in: ["NOVEL"] },
  manhua: { type: "MANGA", countryOfOrigin: "CN", format_not_in: ["NOVEL"] },
  light_novel: { type: "MANGA", format_in: ["NOVEL"] },
};

const SORTS = {
  popularity: "POPULARITY_DESC",
  score: "SCORE_DESC",
  trending: "TRENDING_DESC",
  newest: "START_DATE_DESC",
  relevance: "SEARCH_MATCH",
};

async function gql(query, variables) {
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(15000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.errors?.length) {
    const msg = json.errors?.map((e) => e.message).join("; ") || `HTTP ${res.status}`;
    // A missing single Media (alias lookup) returns a 404 error but partial data — tolerate it.
    if (json.data && Object.keys(json.data).length) return json.data;
    throw new Error(`AniList: ${msg}`);
  }
  return json.data;
}

function cleanDescription(text) {
  if (!text) return "";
  return text
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&#039;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function fuzzyYear(d) {
  return d?.year ?? null;
}

// Normalise an AniList Media into the shared card shape used by the widget.
export function toCard(m, note) {
  const airing = m.status === "RELEASING";
  const total = m.type === "ANIME" ? m.episodes : (m.chapters ?? null);
  let released = null;
  if (m.type === "ANIME") {
    if (airing && m.nextAiringEpisode) released = m.nextAiringEpisode.episode - 1;
    else if (m.status === "FINISHED") released = m.episodes ?? null;
  } else if (m.status === "FINISHED") {
    released = m.chapters ?? null;
  }
  const score = m.averageScore ?? m.meanScore ?? null;
  return {
    source: "anilist",
    id: m.id,
    malId: m.idMal ?? null,
    kind: m.type === "ANIME" ? "anime" : m.format === "NOVEL" ? "light_novel"
      : m.countryOfOrigin === "KR" ? "manhwa" : m.countryOfOrigin === "CN" ? "manhua" : "manga",
    title: m.title?.english || m.title?.romaji || m.title?.native,
    altTitle: m.title?.english && m.title?.romaji !== m.title?.english ? m.title.romaji : (m.title?.native ?? null),
    year: m.seasonYear ?? fuzzyYear(m.startDate),
    season: m.season ?? null,
    format: m.format ?? null,
    status: m.status ?? null,
    score: score != null ? Math.round(score) / 10 : null,
    unit: m.type === "ANIME" ? "ep" : "ch",
    total: total ?? null,
    released,
    nextAiringAt: m.nextAiringEpisode?.airingAt ?? null,
    genres: m.genres ?? [],
    studio: m.studios?.nodes?.[0]?.name ?? null,
    description: cleanDescription(m.description),
    poster: m.coverImage?.large || m.coverImage?.extraLarge || m.coverImage?.medium || null,
    color: m.coverImage?.color ?? null,
    links: [
      { label: "AniList", url: m.siteUrl || `https://anilist.co/${m.type?.toLowerCase()}/${m.id}` },
      ...(m.idMal ? [{ label: "MyAnimeList", url: `https://myanimelist.net/${m.type === "ANIME" ? "anime" : "manga"}/${m.idMal}` }] : []),
    ],
    attribution: "AniList",
    ...(note ? { note } : {}),
  };
}

export async function search(opts) {
  const kind = KINDS[opts.kind ?? "anime"] ?? KINDS.anime;
  let malOrder = null;
  if (shikimori.hasCyrillic(opts.query)) {
    malOrder = await shikimori.searchIds(opts.query, opts.kind ?? "anime", opts.limit ?? 20);
    if (!malOrder.length) return [];
    opts = { ...opts, query: undefined };
  }
  const vars = {
    page: 1,
    perPage: Math.min(Math.max(opts.limit ?? 20, 1), 40),
    search: opts.query || undefined,
    type: kind.type,
    countryOfOrigin: kind.countryOfOrigin,
    format_in: opts.formats?.length ? opts.formats : kind.format_in,
    format_not_in: kind.format_not_in,
    genre_in: opts.genres?.length ? opts.genres : undefined,
    tag_in: opts.tags?.length ? opts.tags : undefined,
    status_in: opts.statuses?.length ? opts.statuses : undefined,
    startDate_greater: opts.yearFrom ? opts.yearFrom * 10000 : undefined,
    startDate_lesser: opts.yearTo ? (opts.yearTo + 1) * 10000 : undefined,
    averageScore_greater: opts.minScore ? Math.round(opts.minScore * 10) - 1 : undefined,
    idMal_in: malOrder ?? undefined,
    sort: [opts.query && !opts.sort ? "SEARCH_MATCH" : SORTS[opts.sort ?? "popularity"] ?? "POPULARITY_DESC"],
    isAdult: false,
  };
  const query = `query ($page:Int,$perPage:Int,$search:String,$type:MediaType,$countryOfOrigin:CountryCode,
    $format_in:[MediaFormat],$format_not_in:[MediaFormat],$genre_in:[String],$tag_in:[String],
    $status_in:[MediaStatus],$startDate_greater:FuzzyDateInt,$startDate_lesser:FuzzyDateInt,
    $averageScore_greater:Int,$sort:[MediaSort],$isAdult:Boolean,$idMal_in:[Int]) {
    Page(page:$page, perPage:$perPage) {
      media(search:$search, type:$type, countryOfOrigin:$countryOfOrigin, format_in:$format_in,
        format_not_in:$format_not_in, genre_in:$genre_in, tag_in:$tag_in, status_in:$status_in,
        startDate_greater:$startDate_greater, startDate_lesser:$startDate_lesser,
        averageScore_greater:$averageScore_greater, sort:$sort, isAdult:$isAdult, idMal_in:$idMal_in) { ${MEDIA_FIELDS} }
    }
  }`;
  for (const k of Object.keys(vars)) if (vars[k] === undefined) delete vars[k];
  const data = await gql(query, vars);
  let cards = (data.Page?.media ?? []).map((m) => toCard(m));
  if (malOrder && !opts.sort) cards.sort((a, b) => malOrder.indexOf(a.malId) - malOrder.indexOf(b.malId));
  if (opts.minReleased) cards = cards.filter((c) => (c.released ?? 0) >= opts.minReleased);
  return shikimori.enrich(cards);
}

// Resolve a hand-picked list: each item by AniList id, MAL id, or title search.
// Everything goes into ONE GraphQL request (rate-limit friendly). Page queries are used
// throughout because a single-Media miss makes AniList null out the whole response.
export async function resolve(items, kindName = "anime") {
  const kind = KINDS[kindName] ?? KINDS.anime;
  items = await Promise.all(items.map(async (it) => {
    if (it.id || it.malId || !shikimori.hasCyrillic(it.title)) return it;
    const [malId] = await shikimori.searchIds(it.title, kindName, 1).catch(() => []);
    return malId ? { ...it, malId } : it;
  }));
  const ids = items.filter((it) => it.id).map((it) => it.id);
  const malIds = items.filter((it) => !it.id && it.malId).map((it) => it.malId);
  const parts = [];
  const vars = {};
  const defs = [];
  if (ids.length) {
    defs.push("$ids:[Int]"); vars.ids = ids;
    parts.push(`byId: Page(perPage:50) { media(id_in:$ids) { ${MEDIA_FIELDS} } }`);
  }
  if (malIds.length) {
    defs.push("$mals:[Int]"); vars.mals = malIds;
    parts.push(`byMal: Page(perPage:50) { media(idMal_in:$mals, type:${kind.type}) { ${MEDIA_FIELDS} } }`);
  }
  items.forEach((it, i) => {
    if (!it.id && !it.malId && it.title) {
      defs.push(`$q${i}:String`); vars[`q${i}`] = it.title;
      parts.push(`q${i}: Page(perPage:1) { media(search:$q${i}, type:${kind.type}, isAdult:false, sort:SEARCH_MATCH) { ${MEDIA_FIELDS} } }`);
    }
  });
  if (!parts.length) return { cards: [], missing: items.map((it) => it.title ?? "?") };
  const data = await gql(`query (${defs.join(",")}) { ${parts.join("\n")} }`, vars);
  const byId = new Map((data.byId?.media ?? []).map((m) => [m.id, m]));
  const byMal = new Map((data.byMal?.media ?? []).map((m) => [m.idMal, m]));
  const cards = [];
  const missing = [];
  items.forEach((it, i) => {
    const m = it.id ? byId.get(it.id) : it.malId ? byMal.get(it.malId) : data[`q${i}`]?.media?.[0];
    if (m && !m.isAdult) cards.push(toCard(m, it.note));
    else missing.push(it.title ?? `${it.id ? "anilist" : "mal"} ${it.id ?? it.malId}`);
  });
  return { cards: await shikimori.enrich(cards), missing };
}
