require('dotenv').config();
const express = require('express');

const app = express();
const PORT = parseInt(process.env.PORT || '3005', 10);
const HOST = process.env.HOST || '0.0.0.0';
const KINOAPI_URL = (process.env.KINOAPI_URL || 'https://kinoapi.lampac.dev/api/v1').replace(/\/$/, '');
const KINOAPI_TOKEN = process.env.KINOAPI_TOKEN || '';
const CACHE_TTL_MS = parseInt(process.env.CACHE_TTL_SECONDS || '1800', 10) * 1000;
const RATE_LIMIT_RPS = parseInt(process.env.RATE_LIMIT_RPS || '6', 10);

if (!KINOAPI_TOKEN || KINOAPI_TOKEN === 'YOUR_KINOAPI_TOKEN_HERE') {
  console.warn('[WARN] KINOAPI_TOKEN не задан в .env! Запросы к Kino API вернут 401.');
}

// Простой in-memory кэш с TTL
const cache = new Map();
function getCache(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return null;
  }
  return entry.data;
}
function setCache(key, data) {
  if (cache.size > 5000) {
    const firstKey = cache.keys().next().value;
    cache.delete(firstKey);
  }
  cache.set(key, { data, expiresAt: Date.now() + CACHE_TTL_MS });
}

// Ограничитель очереди запросов (чтобы не превышать 8 req/s Kino API)
let activeWindowStart = Date.now();
let requestsInWindow = 0;
async function rateLimitWait() {
  while (true) {
    const now = Date.now();
    if (now - activeWindowStart >= 1000) {
      activeWindowStart = now;
      requestsInWindow = 0;
    }
    if (requestsInWindow < RATE_LIMIT_RPS) {
      requestsInWindow++;
      return;
    }
    const waitMs = 1000 - (now - activeWindowStart) + 15;
    await new Promise((r) => setTimeout(r, waitMs));
  }
}

async function fetchKinoApi(pathWithQuery) {
  const cached = getCache(pathWithQuery);
  if (cached) return cached;

  await rateLimitWait();
  const url = `${KINOAPI_URL}${pathWithQuery}`;
  const res = await fetch(url, {
    headers: {
      'Accept': 'application/json',
      'Authorization': `Bearer ${KINOAPI_TOKEN}`
    }
  });

  if (res.status === 429) {
    const retryAfter = parseInt(res.headers.get('retry-after') || '1', 10);
    await new Promise((r) => setTimeout(r, Math.max(1, retryAfter) * 1000));
    return fetchKinoApi(pathWithQuery);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const err = new Error(`KinoAPI HTTP ${res.status}: ${text}`);
    err.status = res.status;
    throw err;
  }

  const json = await res.json();
  setCache(pathWithQuery, json);
  return json;
}

// Извлечение безопасного URL изображения БЕЗ image.tmdb.org
function isNonTmdbUrl(url) {
  if (!url || typeof url !== 'string') return false;
  if (url.includes('themoviedb.org') || url.includes('tmdb.org')) return false;
  return url.startsWith('http://') || url.startsWith('https://');
}

function pickPoster(images, kpId) {
  if (images && typeof images === 'object') {
    const candidates = [
      images.kinopoisk && images.kinopoisk.poster,
      images.kinopoisk && images.kinopoisk.poster_preview,
      images.poster,
      images.cover,
      images.kinopoisk && images.kinopoisk.cover,
      ...(Array.isArray(images.posters) ? images.posters : [])
    ];
    for (const c of candidates) {
      if (isNonTmdbUrl(c)) return c;
    }
  }
  if (kpId) {
    return `https://kinopoiskapiunofficial.tech/images/posters/kp/${kpId}.jpg`;
  }
  return '';
}

function pickBackdrop(images, kpId) {
  if (images && typeof images === 'object') {
    const candidates = [
      images.cover,
      images.kinopoisk && images.kinopoisk.cover,
      images.backdrop,
      ...(Array.isArray(images.backdrops) ? images.backdrops : []),
      images.kinopoisk && images.kinopoisk.poster
    ];
    for (const c of candidates) {
      if (isNonTmdbUrl(c)) return c;
    }
  }
  if (kpId) {
    return `https://kinopoiskapiunofficial.tech/images/posters/kp/${kpId}.jpg`;
  }
  return '';
}

function pickPersonPhoto(person) {
  const candidates = [
    person && person.photo,
    person && person.image,
    person && person.poster,
    person && person.images && person.images.photo
  ];
  for (const c of candidates) {
    if (isNonTmdbUrl(c)) return c;
  }
  return '';
}

function mapTitle(item) {
  if (!item || typeof item !== 'object') return null;
  const isTv = item.type === 'tv' || item.type === 'series';
  const titleObj = item.title || {};
  const title = titleObj.ru || titleObj.en || titleObj.original || '';
  const origTitle = titleObj.original || titleObj.en || title;
  const descObj = item.description || {};
  const overview = descObj.ru || descObj.en || descObj.short || '';

  const rel = item.release || {};
  const releaseDate = rel.date || (rel.year ? `${rel.year}-01-01` : '');

  let voteAverage = 0;
  let voteCount = 0;
  if (item.ratings) {
    if (item.ratings.kinopoisk && item.ratings.kinopoisk.value) {
      voteAverage = item.ratings.kinopoisk.value;
      voteCount = item.ratings.kinopoisk.votes || 0;
    } else if (item.ratings.imdb && item.ratings.imdb.value) {
      voteAverage = item.ratings.imdb.value;
      voteCount = item.ratings.imdb.votes || 0;
    } else if (item.ratings.tmdb && item.ratings.tmdb.value) {
      voteAverage = item.ratings.tmdb.value;
      voteCount = item.ratings.tmdb.votes || 0;
    }
  }

  const kpId = item.id && item.id.kinopoisk ? item.id.kinopoisk : null;
  const tmdbId = (item.id && item.id.tmdb) || kpId || item.id;
  const posterPath = pickPoster(item.images, kpId);
  const backdropPath = pickBackdrop(item.images, kpId);

  const genres = Array.isArray(item.genres)
    ? item.genres.map((g, idx) => (typeof g === 'string' ? { id: idx + 1, name: g } : g))
    : [];

  const countries = Array.isArray(item.countries) ? item.countries : [];
  const productionCountries = countries.map((c) => ({
    iso_3166_1: typeof c === 'string' ? c.slice(0, 2).toUpperCase() : 'RU',
    name: typeof c === 'string' ? c : (c.name || '')
  }));
  const originCountry = countries.map((c) => (typeof c === 'string' ? c : (c.name || '')));

  const videos = [];
  if (item.trailers && typeof item.trailers === 'object') {
    if (item.trailers.ru) {
      videos.push({ key: item.trailers.ru, site: 'YouTube', type: 'Trailer', official: true, name: 'Трейлер' });
    } else if (item.trailers.en) {
      videos.push({ key: item.trailers.en, site: 'YouTube', type: 'Trailer', official: true, name: 'Trailer' });
    }
  }

  const mapped = {
    id: tmdbId,
    imdb_id: (item.id && item.id.imdb) || null,
    kp_id: kpId,
    media_type: isTv ? 'tv' : 'movie',
    title: isTv ? undefined : title,
    name: isTv ? title : undefined,
    original_title: isTv ? undefined : origTitle,
    original_name: isTv ? origTitle : undefined,
    overview,
    tagline: (item.tagline && (item.tagline.ru || item.tagline.en)) || '',
    status: rel.status || 'Released',
    release_date: isTv ? undefined : releaseDate,
    first_air_date: isTv ? releaseDate : undefined,
    runtime: rel.runtimeMinutes || 0,
    episode_run_time: isTv && rel.runtimeMinutes ? [rel.runtimeMinutes] : [],
    vote_average: voteAverage,
    vote_count: voteCount,
    popularity: voteAverage * 10,
    adult: rel.ageRating === '18+',
    poster_path: posterPath,
    backdrop_path: backdropPath,
    genres,
    genre_ids: genres.map((g) => g.id),
    production_countries: productionCountries,
    origin_country: originCountry,
    production_companies: [],
    spoken_languages: [{ iso_639_1: 'ru', name: 'Русский' }],
    videos: { results: videos },
    external_ids: {
      imdb_id: (item.id && item.id.imdb) || null,
      tvdb_id: (item.id && item.id.tvdb) || null
    }
  };

  if (isTv) {
    const seasonsCount = item.seasonsCount || item.numberOfSeasons || 1;
    mapped.number_of_seasons = seasonsCount;
    mapped.number_of_episodes = item.episodesCount || item.numberOfEpisodes || 0;
    mapped.seasons = Array.from({ length: seasonsCount }, (_, i) => ({
      id: i + 1,
      season_number: i + 1,
      name: `Сезон ${i + 1}`,
      episode_count: 0,
      poster_path: posterPath
    }));
  }

  return mapped;
}

function wrapList(json, page = 1) {
  const rawList = Array.isArray(json && json.data) ? json.data : (Array.isArray(json) ? json : []);
  const results = rawList.map(mapTitle).filter(Boolean);
  const meta = (json && json.meta) || {};
  return {
    page: meta.page || page,
    results,
    total_pages: meta.hasNext ? (meta.page || page) + 1 : (meta.page || page),
    total_results: meta.count || results.length
  };
}

// Заглушка SVG (1x1 прозрачный/тёмный постер), если для редкого тайтла нет картинки ни в КП, ни в Яндексе
const FALLBACK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="450" viewBox="0 0 300 450"><rect width="300" height="450" fill="#1c1c1e"/><text x="50%" y="50%" fill="#6e6e73" font-family="sans-serif" font-size="18" text-anchor="middle" dominant-baseline="middle">Нет обложки</text></svg>`;

// Локальный обработчик картинок /t/p/... (исключает любые запросы к image.tmdb.org)
app.get('/t/p/*', (req, res) => {
  const subPath = req.params[0] || '';
  const embeddedUrlMatch = subPath.match(/https?:\/\/.+$/);
  if (embeddedUrlMatch && isNonTmdbUrl(embeddedUrlMatch[0])) {
    return res.redirect(302, embeddedUrlMatch[0]);
  }
  res.setHeader('Content-Type', 'image/svg+xml');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  return res.status(200).send(FALLBACK_SVG);
});

// Поддержка префикса /tmdb/api/3 и /3
const router = express.Router();

router.get('/search/:kind', async (req, res) => {
  try {
    const q = (req.query.query || '').toString().trim();
    const page = parseInt(req.query.page || '1', 10);
    if (q.length < 2) {
      return res.json({ page: 1, results: [], total_pages: 1, total_results: 0 });
    }
    const kind = req.params.kind;
    const typeParam = kind === 'movie' ? '&type=movie' : (kind === 'tv' ? '&type=tv' : '');
    const json = await fetchKinoApi(`/titles/search?lang=ru&page=${page}&limit=20${typeParam}&q=${encodeURIComponent(q)}`);
    res.json(wrapList(json, page));
  } catch (e) {
    res.status(e.status || 500).json({ status_message: e.message });
  }
});

router.get('/trending/:media/:window', async (req, res) => {
  try {
    const page = parseInt(req.query.page || '1', 10);
    const media = req.params.media;
    const typeParam = media === 'movie' ? '&type=movie' : (media === 'tv' ? '&type=tv' : '');
    const json = await fetchKinoApi(`/titles?lang=ru&sort=popularity&order=desc&limit=20&page=${page}${typeParam}`);
    res.json(wrapList(json, page));
  } catch (e) {
    res.status(e.status || 500).json({ status_message: e.message });
  }
});

router.get('/movie/now_playing', async (req, res) => {
  try {
    const json = await fetchKinoApi('/titles/latest?lang=ru&limit=20');
    res.json(wrapList(json, 1));
  } catch (e) {
    res.status(e.status || 500).json({ status_message: e.message });
  }
});

router.get('/movie/upcoming', async (req, res) => {
  try {
    const json = await fetchKinoApi('/titles/latest?lang=ru&limit=20');
    res.json(wrapList(json, 1));
  } catch (e) {
    res.status(e.status || 500).json({ status_message: e.message });
  }
});

router.get(['/movie/popular', '/movie/top_rated', '/discover/movie'], async (req, res) => {
  try {
    const page = parseInt(req.query.page || '1', 10);
    const sort = req.path.includes('top_rated') ? 'kinopoisk' : 'popularity';
    const json = await fetchKinoApi(`/titles?lang=ru&type=movie&sort=${sort}&order=desc&limit=20&page=${page}`);
    res.json(wrapList(json, page));
  } catch (e) {
    res.status(e.status || 500).json({ status_message: e.message });
  }
});

router.get(['/tv/popular', '/tv/top_rated', '/tv/on_the_air', '/tv/airing_today', '/discover/tv'], async (req, res) => {
  try {
    const page = parseInt(req.query.page || '1', 10);
    const sort = req.path.includes('top_rated') ? 'kinopoisk' : 'popularity';
    const json = await fetchKinoApi(`/titles?lang=ru&type=tv&sort=${sort}&order=desc&limit=20&page=${page}`);
    res.json(wrapList(json, page));
  } catch (e) {
    res.status(e.status || 500).json({ status_message: e.message });
  }
});

router.get('/genre/:type/list', async (req, res) => {
  try {
    const json = await fetchKinoApi('/catalog/genres?lang=ru');
    const raw = Array.isArray(json && json.data) ? json.data : (Array.isArray(json) ? json : []);
    const genres = raw.map((g, i) => ({
      id: g.id || i + 1,
      name: typeof g === 'string' ? g : (g.name || g.title || '')
    }));
    res.json({ genres });
  } catch (e) {
    res.json({ genres: [] });
  }
});

router.get('/:type(movie|tv)/:id/credits', async (req, res) => {
  try {
    const { type, id } = req.params;
    const json = await fetchKinoApi(`/titles/by/tmdb/${id}/credits?type=${type}`);
    const payload = (json && json.data) || json || {};
    const cast = (payload.cast || []).map((p, i) => ({
      id: (p.id && p.id.tmdb) || p.id || i + 1,
      name: p.name || '',
      character: p.character || p.role || '',
      profile_path: pickPersonPhoto(p),
      order: i
    }));
    const crew = (payload.crew || []).map((p, i) => ({
      id: (p.id && p.id.tmdb) || p.id || i + 1,
      name: p.name || '',
      job: p.job || p.profession || '',
      department: p.department || 'Directing',
      profile_path: pickPersonPhoto(p)
    }));
    res.json({ id: parseInt(id, 10) || id, cast, crew });
  } catch (e) {
    res.json({ id: req.params.id, cast: [], crew: [] });
  }
});

router.get('/:type(movie|tv)/:id/:rel(similar|recommendations)', async (req, res) => {
  try {
    const { type, id, rel } = req.params;
    const json = await fetchKinoApi(`/titles/${type}/${id}/${rel}?lang=ru&limit=20`);
    res.json(wrapList(json, 1));
  } catch (e) {
    res.json({ page: 1, results: [], total_pages: 1, total_results: 0 });
  }
});

router.get('/tv/:id/season/:season', async (req, res) => {
  try {
    const { id, season } = req.params;
    const seasonNum = parseInt(season, 10) || 1;
    const json = await fetchKinoApi(`/tv/by/tmdb/${id}/seasons/${seasonNum}/episodes`);
    const raw = Array.isArray(json && json.data) ? json.data : (Array.isArray(json) ? json : []);
    const episodes = raw.map((ep) => {
      const still = [ep.still, ep.image, ep.cover].find(isNonTmdbUrl) || '';
      return {
        id: ep.id || ep.episode,
        name: (ep.title && (ep.title.ru || ep.title.en)) || ep.name || `Серия ${ep.episode}`,
        overview: (ep.description && (ep.description.ru || ep.description.en)) || '',
        episode_number: ep.episode || ep.episode_number,
        season_number: seasonNum,
        air_date: ep.airDate || '',
        still_path: still,
        vote_average: (ep.ratings && ep.ratings.imdb && ep.ratings.imdb.value) || 0
      };
    });
    res.json({ season_number: seasonNum, episodes });
  } catch (e) {
    res.json({ season_number: parseInt(req.params.season, 10) || 1, episodes: [] });
  }
});

router.get('/:type(movie|tv)/:id', async (req, res) => {
  try {
    const { type, id } = req.params;
    const append = (req.query.append_to_response || '').toString();
    const json = await fetchKinoApi(`/titles/by/tmdb/${id}?type=${type}&lang=ru&include=images`);
    const payload = (json && json.data) || json;
    const card = mapTitle(payload);
    if (!card) return res.status(404).json({ status_message: 'Not found' });

    if (type === 'tv') {
      try {
        const sJson = await fetchKinoApi(`/tv/by/tmdb/${id}/seasons`);
        const sArr = Array.isArray(sJson && sJson.data) ? sJson.data : (Array.isArray(sJson) ? sJson : []);
        if (sArr.length > 0) {
          card.seasons = sArr.map((s) => ({
            id: s.id || s.season,
            season_number: s.season || s.season_number,
            name: (s.title && (s.title.ru || s.title.en)) || s.name || `Сезон ${s.season}`,
            episode_count: s.episodeCount || s.episodesCount || 0,
            poster_path: pickPoster(s.images, card.kp_id) || card.poster_path
          }));
          card.number_of_seasons = card.seasons.length;
        }
      } catch (_) {}
    }

    if (append.includes('credits')) {
      try {
        const cJson = await fetchKinoApi(`/titles/by/tmdb/${id}/credits?type=${type}`);
        const cPayload = (cJson && cJson.data) || cJson || {};
        card.credits = {
          cast: (cPayload.cast || []).map((p, i) => ({
            id: (p.id && p.id.tmdb) || p.id || i + 1,
            name: p.name || '',
            character: p.character || p.role || '',
            profile_path: pickPersonPhoto(p),
            order: i
          })),
          crew: (cPayload.crew || []).map((p, i) => ({
            id: (p.id && p.id.tmdb) || p.id || i + 1,
            name: p.name || '',
            job: p.job || p.profession || '',
            department: p.department || 'Directing',
            profile_path: pickPersonPhoto(p)
          }))
        };
      } catch (_) {
        card.credits = { cast: [], crew: [] };
      }
    }

    if (append.includes('similar')) {
      try {
        const simJson = await fetchKinoApi(`/titles/${type}/${id}/similar?lang=ru&limit=20`);
        card.similar = wrapList(simJson, 1);
      } catch (_) {
        card.similar = { page: 1, results: [], total_pages: 1, total_results: 0 };
      }
    }

    if (append.includes('recommendations')) {
      try {
        const recJson = await fetchKinoApi(`/titles/${type}/${id}/recommendations?lang=ru&limit=20`);
        card.recommendations = wrapList(recJson, 1);
      } catch (_) {
        card.recommendations = { page: 1, results: [], total_pages: 1, total_results: 0 };
      }
    }

    res.json(card);
  } catch (e) {
    res.status(e.status || 500).json({ status_message: e.message });
  }
});

router.get('/person/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const json = await fetchKinoApi(`/people/${id}`);
    const p = (json && json.data) || json || {};
    res.json({
      id: parseInt(id, 10) || id,
      name: p.name || '',
      biography: p.biography || '',
      birthday: p.birthday || null,
      place_of_birth: p.placeOfBirth || '',
      profile_path: pickPersonPhoto(p)
    });
  } catch (e) {
    res.status(e.status || 500).json({ status_message: e.message });
  }
});

router.get('/person/:id/combined_credits', async (req, res) => {
  try {
    const { id } = req.params;
    const json = await fetchKinoApi(`/people/${id}/filmography?lang=ru`);
    const raw = Array.isArray(json && json.data) ? json.data : (Array.isArray(json) ? json : []);
    const cast = raw.map(mapTitle).filter(Boolean);
    res.json({ id: parseInt(id, 10) || id, cast, crew: [] });
  } catch (e) {
    res.json({ id: req.params.id, cast: [], crew: [] });
  }
});

app.use('/3', router);
app.use('/tmdb/api/3', router);

app.get('/health', (_req, res) => {
  res.json({ ok: true, cacheEntries: cache.size, tmdbBypass: true });
});

app.listen(PORT, HOST, () => {
  console.log(`[kinoapi-adapter v2] Listening on http://${HOST}:${PORT} (zero-TMDB mode)`);
});
