// What people are watching right now, for "🔥 Trending" in Movies/Shows and "🔥 Popular right
// now" on Home.
//
// The source is TMDb (the same free key as posters and ratings): its trending lists (what its
// millions of users are looking at today and this week), its "airing today" shows and its
// "popular" shows. There is no free source of real live-TV ratings (Nielsen and the like are paid),
// so for live TV the trending and popular shows are matched against what's on the guide now, and
// the big games on national TV now come from ESPN (sports.js).
//
// The lists are kept here (store 'trending') and fetched again every few hours, so the TVs never
// wait on TMDb. A server without its own TMDb key gets them from a linked GarysTV that has one.
const { parseTitle } = require('./tmdb');

const IMG = 'https://image.tmdb.org/t/p/w342';
const FRESH = 4 * 3600e3; // trending changes through the day
const RETRY = 15 * 60e3; // after a failure, not again for a while
// [list name, TMDb path, pages of 20]
const LISTS = [
  ['tvDay', '/trending/tv/day', 3], ['tvWeek', '/trending/tv/week', 2],
  ['movieDay', '/trending/movie/day', 2], ['movieWeek', '/trending/movie/week', 2],
  ['airing', '/tv/airing_today', 3], ['popular', '/tv/popular', 3],
];
const SOON = 30 * 60e3; // "on now" also takes what starts within half an hour
// Leagues checked for big games on now, and how many games at most.
const GAME_LEAGUES = ['nfl', 'nba', 'ncaaf', 'mlb', 'nhl', 'ncaam', 'wnba', 'mls'];
const MAX_GAMES = 4, MAX_SHOWS = 16;
// National networks that carry the games people tune in for (not a local sports channel).
const BIG_NETS = /^(CBS|FOX|NBC|ABC|ESPN|ESPN2|TNT|TBS|truTV|FS1|NFL Network|NBA TV|MLB Network|NHL Network|USA Net|ION)$/;

// Words of a title for matching: lower case, no accents or punctuation, "&" = "and", no "the/a/an".
function key(s) {
  return String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/['’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ')
    .split(' ').filter((w) => w && !['the', 'a', 'an'].includes(w)).join(' ');
}

// One TMDb result -> what we keep.
function entry(m, tv) {
  const date = (tv ? m.first_air_date : m.release_date) || '';
  return {
    tmdbId: m.id, kind: tv ? 'shows' : 'movies', title: (tv ? m.name : m.title) || '', orig: (tv ? m.original_name : m.original_title) || '',
    year: date.slice(0, 4), rating: m.vote_count > 0 && m.vote_average ? Math.round(m.vote_average * 10) / 10 : null, votes: m.vote_count || 0,
    overview: m.overview || '', poster: m.poster_path ? IMG + m.poster_path : '', genres: m.genre_ids || [],
  };
}

// Several lists into one, in order, each title once.
function merge(...lists) {
  const seen = new Set(), out = [];
  for (const l of lists) for (const e of l || []) if (!seen.has(e.tmdbId)) { seen.add(e.tmdbId); out.push(e); }
  return out;
}

// The library ([{ v }] from vod.library) by title words, built once per library list.
const indexes = new WeakMap();
function libraryIndex(lib) {
  let idx = indexes.get(lib);
  if (idx) return idx;
  idx = new Map();
  for (const { v } of lib) {
    const p = parseTitle(v.name);
    const k = key(p.title);
    if (!k) continue;
    if (!idx.has(k)) idx.set(k, []);
    idx.get(k).push({ v, year: +(v.year || p.year) || 0 });
  }
  indexes.set(lib, idx);
  return idx;
}

// The library's copies of a trending title. A movie's year has to agree (remakes share names);
// a show the provider dates well before the trending one first aired is a different show.
function inLibrary(idx, e) {
  const y = +e.year || 0;
  const hits = [...new Set([key(e.title), key(e.orig)].filter(Boolean))].flatMap((k) => idx.get(k) || []);
  return hits.filter((h) => !y || !h.year || (e.kind === 'movies' ? Math.abs(h.year - y) <= 1 : h.year >= y - 1)).map((h) => h.v);
}

class Trending {
  constructor(core, tmdb) { this.core = core; this.tmdb = tmdb; this.failedAt = 0; this.live = null; }

  get saved() { return this.core.store.read('trending', null); }

  // The lists, fetched again when they're a few hours old (what we had meanwhile, or on failure).
  // local: asked by a linked GarysTV that is itself borrowing, so not passed on again.
  async lists({ local = false, force = false } = {}) {
    const had = this.saved;
    if (!force && had && Date.now() - had.at < FRESH) return had;
    if (!force && Date.now() - this.failedAt < RETRY) { if (had) return had; throw new Error(this.lastError || 'TMDb did not answer.'); }
    if (!this.fetching) {
      this.fetching = this.fetch(local)
        .then((l) => { this.core.store.write('trending', l); this.failedAt = 0; return l; })
        .catch((e) => { this.failedAt = Date.now(); this.lastError = e.message; throw e; })
        .finally(() => { this.fetching = null; });
    }
    try { return await this.fetching; } catch (e) { if (had) return had; throw e; }
  }

  async fetch(local) {
    if (!this.tmdb.key()) {
      if (local || !this.tmdb.lenders().length) throw Object.assign(new Error('Add a TMDb key in Settings > Movies & Shows to see what\'s trending.'), { nokey: true });
      let last = null;
      for (const p of this.tmdb.lenders()) {
        try {
          const l = await this.core.peers.call(p, 'GET', '/api/trending/lists?hop=1', null, 30000);
          if (l && l.tvDay) return { ...l, from: p.name };
        } catch (e) { last = e; }
      }
      throw new Error(`No linked GarysTV could get the trending lists${last ? ` (${last.message})` : ''}.`);
    }
    const out = { at: Date.now() };
    for (const [name, path, pages] of LISTS) {
      const tv = path.includes('/tv');
      out[name] = [];
      for (let page = 1; page <= pages; page++) {
        const r = await this.tmdb.ask(path, { page: String(page) });
        out[name].push(...(r.results || []).filter((m) => !m.media_type || m.media_type === (tv ? 'tv' : 'movie')).map((m) => entry(m, tv)));
        if (page >= (r.total_pages || 1)) break;
      }
    }
    return out;
  }

  // Movies/Shows > Trending: what's trending today, then this week, that's in the library (best
  // copy of each), then the rest of today's top titles, which can't be played here but say where
  // they stream. lib: vod.library(kind). pick(copies) -> the copy to show.
  async forLibrary(kind, lib, { pick = (l) => l[0], away = 20 } = {}) {
    const l = await this.lists();
    const tv = kind === 'shows';
    const trend = merge(...(tv ? [l.tvDay, l.tvWeek] : [l.movieDay, l.movieWeek]));
    const idx = libraryIndex(lib);
    const have = [], missing = [];
    trend.forEach((e, i) => {
      const copies = inLibrary(idx, e);
      const rank = i + 1;
      if (copies.length) {
        const v = pick(copies);
        have.push({ ...v, poster: v.poster || e.poster, rating: v.rating || e.rating, year: v.year || e.year, votes: e.votes, trend: rank, lookup: e.title });
      } else if (i < away) {
        missing.push({ id: `t~${kind}~${e.tmdbId}`, away: true, tmdbId: e.tmdbId, name: e.title, poster: e.poster, rating: e.rating, year: e.year, votes: e.votes, plot: e.overview, trend: rank });
      }
    });
    return { at: l.at, from: l.from || '', items: [...have, ...missing] };
  }

  // Home > Popular right now: big games on national TV now (ESPN), then trending and popular
  // shows on the guide now or within half an hour, each with the channels that have it.
  async onNow() {
    if (this.live && Date.now() - this.live.at < 60e3) return this.live.data;
    if (!this.liveP) this.liveP = this.makeOnNow().then((d) => { this.live = { at: Date.now(), data: d }; return d; }).finally(() => { this.liveP = null; });
    return this.liveP;
  }

  async makeOnNow() {
    const now = Date.now();
    const errors = [];
    const [games, shows] = await Promise.all([
      this.gamesOnNow(now).catch((e) => { errors.push(e.message); return []; }),
      this.showsOnNow(now).catch((e) => { errors.push(e.message); return []; }),
    ]);
    return { at: now, items: [...games, ...shows], errors };
  }

  async gamesOnNow(now) {
    const sports = this.core.sports;
    if (!sports) return [];
    const { parseEvent, matchChannels, networkOf } = require('./sports');
    const channels = this.channels();
    const programsFor = (c) => this.core.programsFor(c);
    const found = [];
    await Promise.all(GAME_LEAGUES.map(async (league) => {
      let events = [];
      try { events = await sports.scoreboard(league, now - 6 * 3600e3, now + 3600e3); } catch (_) { return; }
      for (const ev of events) {
        const g = parseEvent(ev, league);
        if (!g || g.state === 'post' || (g.state !== 'in' && (g.start > now + SOON || g.start < now - 6 * 3600e3))) continue;
        const nets = g.broadcasts.filter((b) => !b.streaming && b.market === 'national').map((b) => networkOf(b.name)).filter((n) => n && BIG_NETS.test(n));
        if (!nets.length) continue; // a regional game: not one "everyone" is watching
        const chans = matchChannels(g, channels, programsFor).filter((c) => c.score >= 70);
        if (!chans.length) continue; // not on any channel here
        found.push({ g, nets, chans });
      }
    }));
    // Games on now first, then the big networks (broadcast ones reach the most people).
    const big = (x) => (x.nets.some((n) => /^(CBS|FOX|NBC|ABC)$/.test(n)) ? 0 : 1);
    found.sort((a, b) => (a.g.state === 'in' ? 0 : 1) - (b.g.state === 'in' ? 0 : 1) || big(a) - big(b) || a.g.start - b.g.start);
    return found.slice(0, MAX_GAMES).map(({ g, nets, chans }) => {
      const n = (t) => `${t.rank ? `#${t.rank} ` : ''}${t.short || t.name}`;
      return {
        type: 'game', id: g.id, title: `${n(g.away)} ${g.neutral ? 'vs' : 'at'} ${n(g.home)}`, league: g.leagueLabel,
        state: g.state, detail: g.detail, start: g.start, why: `${g.leagueLabel} on ${nets[0]}`,
        logos: [g.away.logo, g.home.logo].filter(Boolean),
        channels: chans.slice(0, 6).map((c) => ({ channelId: c.channelId, number: c.number, name: c.name, program: c.program || null, onNow: g.state === 'in' || g.start <= now })),
      };
    });
  }

  async showsOnNow(now) {
    const l = await this.lists();
    // Today's trending first, then this week's, then popular shows with an episode today.
    const trend = merge(l.tvDay, l.tvWeek, l.airing, l.popular);
    const byKey = new Map();
    trend.forEach((e, i) => {
      for (const k of new Set([key(e.title), key(e.orig)])) if (k && k.length > 2 && !byKey.has(k)) byKey.set(k, { e, rank: i + 1 });
    });
    const day = (l.tvDay || []).length, week = merge(l.tvDay, l.tvWeek).length;
    const quality = this.core.quality;
    const shows = new Map(); // tmdbId -> { e, rank, channels }
    for (const c of this.channels()) {
      for (const p of this.core.programsFor(c)) {
        if (p.filler || p.end <= now || p.start > now + SOON) continue;
        const hit = byKey.get(key(p.title));
        if (!hit) continue;
        const s = shows.get(hit.e.tmdbId) || { ...hit, channels: [] };
        if (s.channels.length < 12) s.channels.push({ channelId: c.id, number: c.number, name: c.name, onNow: p.start <= now, program: { start: p.start, end: p.end, title: p.title, subtitle: p.subtitle || '', desc: p.desc || '', categories: p.categories || [], programId: p.programId || '' } });
        shows.set(hit.e.tmdbId, s);
      }
    }
    const tier = (id) => (quality ? quality.tier(id) : 0);
    return [...shows.values()]
      .sort((a, b) => a.rank - b.rank)
      .slice(0, MAX_SHOWS)
      .map(({ e, rank, channels }) => ({
        type: 'show', id: `tv:${e.tmdbId}`, tmdbId: e.tmdbId, title: e.title, poster: e.poster, rating: e.rating, overview: e.overview,
        why: rank <= day ? `#${rank} trending today` : rank <= week ? 'Trending this week' : 'Popular show',
        // On now before starting soon; the same order as the guide otherwise (favorites first), what played well here first.
        channels: channels.map((c, i) => ({ ...c, i })).sort((a, b) => (b.onNow - a.onNow) || tier(b.channelId) - tier(a.channelId) || a.i - b.i).map(({ i, ...c }) => c).slice(0, 6),
      }));
  }

  channels() {
    const guideNames = new Map(((this.core.guideData && this.core.guideData.channels) || []).map((c) => [c.id, c.names || []]));
    return this.core.visibleChannels().map((c) => ({ ...c, guideNames: (c.guideId && guideNames.get(c.guideId)) || [] }));
  }
}

module.exports = { Trending, key, merge, inLibrary, libraryIndex, entry };
