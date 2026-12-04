// Poster, matched title, year, rating and synopsis for Movies and Shows, from
// TMDb (The Movie Database). Needs a free TMDb key: Settings > Movies & Shows on
// the PC, or TMDB_KEY in the server's secrets file. Either kind of TMDb key
// works: the short v3 "API key" (sent as ?api_key=) or the long v4 "Read Access
// Token" (sent as a Bearer header); a wrong-kind key fails every request.
//
// Answers are kept (data/tmdbcache.json) by kind + title + year. "TMDb has
// nothing" is kept too, but a failure (bad key, TMDb down) isn't, so it doesn't
// stick. TMDb's terms: free for personal, non-commercial use, with the
// attribution shown in Settings.
//
// Provider names carry quality tags ("4K | Title", "Title ᴴᴰ", "HDR10+"); they
// are stripped, and the TMDb result most like the title is picked, with a
// confidence score, so a couple of extra letters still match.
const API = 'https://api.themoviedb.org/3';
const IMG = 'https://image.tmdb.org/t/p/w342';
const KEEP_FOUND = 60 * 86400000, KEEP_NONE = 14 * 86400000, MAX = 20000;
const KEEP_WATCH = 3 * 86400000; // where to stream changes often
const LOGO = 'https://image.tmdb.org/t/p/w92';
const WARM_AT_ONCE = 2, WARM_MAX = 2000;

// Quality, codec, audio and subtitle tags providers put on titles. None of them
// is ever part of a real title, so they are dropped wherever they appear.
const TAGS = [
  '4k', 'uhd', 'fhd', 'qhd', 'hd', 'sd', 'hq', 'lq', 'hdr', 'hdr10', 'hdr10\\+', 'sdr', 'dv', 'dovi', 'dolby ?vision', 'imax ?enhanced',
  '2160p', '1440p', '1080p', '1080i', '720p', '576p', '480p', '360p', '60fps', '50fps',
  'hevc', 'avc', 'h\\.?26[45]', 'x26[45]', '10 ?bits?', '8 ?bits?', 'remux', 'blu-?ray', 'bdrip', 'brrip', 'web-?dl', 'web-?rip', 'webrip', 'hdtv', 'dvdrip', 'hdrip', 'hdcam',
  'atmos', 'dts(?:-hd)?', 'truehd', 'ddp?5\\.?1', 'aac', 'ac3', 'eac3', '5\\.1', '7\\.1',
  'multi[- ]?sub(?:s)?', 'multi[- ]?audio', 'vostfr', 'dubbed', 'subbed', 'eng ?subs', 'dual[- ]?audio',
].sort((a, b) => b.length - a.length); // longest first, so "HDR10+" goes whole
// Short ones that are also real words ("Sub Zero", "Cam"), only in capitals.
const CAPS = ['TS', 'CAM', 'SUB', 'SUBS', 'DUB', 'MULTI', 'VOST'];
const edge = (list, flags) => new RegExp(`(^|[^\\p{L}\\p{N}])(?:${list.join('|')})(?=$|[^\\p{L}\\p{N}])`, flags);
const TAG_RE = edge(TAGS, 'giu'), CAPS_RE = edge(CAPS, 'gu');
// Superscript/small-caps marks some providers use: "Title ᴴᴰ", "Title ⁴ᴷ", "Title ᵁᴴᴰ".
const MARKS_RE = /[ᴬ-ᵪ⁰-₟²³¹]+/g;
// A whole part that is only a country/language code: "EN", "USA", "4K-EN".
const CODE_RE = /^(?:[A-Z]{2,3}|[a-z]{2})$/;

// "EN - The Matrix (1999) [4K]" -> { title: 'The Matrix', year: '1999' }
// "4K | The Matrix", "|UHD| The Matrix HDR", "The Matrix ᴴᴰ" -> 'The Matrix'
function parseTitle(raw) {
  let t = String(raw || '').replace(MARKS_RE, ' ');
  const y = t.match(/[([]\s*((?:19|20)\d{2})\s*[)\]]/) || t.match(/(?:^|\s|-)((?:19|20)\d{2})\s*$/);
  t = t.replace(/[([][^)\]]*[)\]]/g, ' ') // (1999) [4K] (Multi-Sub)
    .replace(/[★☆✦✪●•◆♦]/g, ' ')
    .replace(TAG_RE, '$1 ').replace(TAG_RE, '$1 ').replace(CAPS_RE, '$1 '); // twice: "4K HD" shares a space
  // "USA | Breaking Bad", "4K | Movie", "Title | extra": the first part that is a real title.
  const parts = t.split(/[|┃│]/).map((p) => p.replace(/^[\s\-:–—.,]+|[\s\-:–—.,]+$/g, '').trim());
  t = parts.find((p) => p && !CODE_RE.test(p)) || '';
  t = t.replace(/^\s*[A-Z]{2,3}\s*[-:]\s+/, '') // language tag "EN - "
    .replace(/(?:^|\s|-)(?:19|20)\d{2}\s*$/, ' ')
    .replace(/[._]+/g, ' ')
    .replace(/^[\s\-:–—,]+|[\s\-:–—,]+$/g, '')
    .replace(/\s+/g, ' ').trim();
  // Nothing left (the name was all tags, like "Cam"): keep the name as it was.
  if (!t) t = String(raw || '').replace(/[([][^)\]]*[)\]]/g, ' ').replace(/\s+/g, ' ').trim();
  return { title: t, year: y ? y[1] : '' };
}

// Words of a title, for comparing: lower case, no accents or punctuation, "&" = "and", no "the/a/an".
function words(s) {
  return String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/['’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ')
    .split(' ').filter((w) => w && !['the', 'a', 'an'].includes(w));
}

// How sure we are that a TMDb title is the one asked for, 0..1. Same words = 1;
// a couple of extra letters or one extra word still scores high.
function similarity(a, b) {
  const x = words(a), y = words(b);
  if (!x.length || !y.length) return 0;
  if (x.join(' ') === y.join(' ')) return 1;
  const xs = x.join(''), ys = y.join('');
  if (xs === ys) return 0.97; // "Spiderman" vs "Spider-Man"
  const near = (w, list) => list.some((v) => v === w || (w.length > 3 && v.length > 3 && edits(w, v) <= 1));
  const shared = x.filter((w) => near(w, y)).length;
  const words01 = (2 * shared) / (x.length + y.length);
  const letters01 = 1 - edits(xs, ys) / Math.max(xs.length, ys.length);
  // "Toy Story" is not "Toy Story 4"
  const nums = (l) => l.filter((w) => /^\d+$/.test(w)).join(' ');
  return Math.max(words01, letters01) - (nums(x) !== nums(y) ? 0.3 : 0);
}

function edits(a, b) { // Levenshtein distance
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

// What to ask TMDb, in order: the title as given, and with its symbols taken out; then, where the name has special characters
// (":", " - ", "|", "/", "(", "[", "!", "?", ",", "+", "&"...), the part before them, then the part
// after them; what was inside brackets; and the title
// without a short leftover tag at the end ("Title NF").
const SPLIT = /\s*(?::|\s[-–—|/+&]\s|[–—|/;!?,•·~*#]|\.\s)\s*/;
function titleTries(title, raw) {
  const ok = (t) => t && words(t).length && !/^(?:19|20)\d{2}$/.test(t.trim());
  const tries = [title, title.replace(/[^\p{L}\p{N}'’\s]+/gu, ' ').replace(/\s+/g, ' ').trim()];
  const parts = title.split(SPLIT).map((x) => x.trim()).filter(ok);
  if (parts.length > 1) {
    tries.push(parts[0], parts[parts.length - 1], title.slice(title.search(SPLIT)).replace(SPLIT, '').trim());
  }
  // "Extra | The Matrix": the provider name's other parts (parseTitle kept only the first).
  for (const piece of String(raw || '').split(/[|┃│]/).slice(1)) tries.push(parseTitle(piece).title);
  // "(The Matrix)", "[Dune]": bracket contents that are more than a year or a tag.
  for (const m of String(raw || '').matchAll(/[([]\s*([^)\]]+?)\s*[)\]]/g)) {
    const inside = parseTitle(m[1]).title;
    if (ok(inside) && words(inside).join(' ').length > 3 && !parseTitle(m[1]).year) tries.push(inside);
  }
  const last = title.match(/^(.+?)\s+([A-Z0-9]{2,4})$/);
  if (last) tries.push(last[1]);
  return [...new Set(tries.filter(ok))].slice(0, 6);
}

const SURE = 0.7; // below this a result is a different title
const MATCHER = 3; // bump when matching improves, so old "nothing found" answers are asked again

class Tmdb {
  constructor(core, { api = API } = {}) { this.core = core; this.api = api; this.pending = new Map(); this.warmQueue = []; this.warming = 0; this.warmKeys = new Set(); }

  // The key typed in Settings wins over the secrets file.
  key() { return String(this.core.settings.tmdbKey || process.env.TMDB_KEY || '').trim(); }
  keySource() { return this.core.settings.tmdbKey ? 'settings' : process.env.TMDB_KEY ? 'secrets' : this.lenders().length ? 'linked' : null; }

  // No key here: a linked GarysTV (Settings > Other locations) looks titles up with its key, so
  // the key never has to be typed or copied onto every server. The answers are kept here too.
  lenders() { return this.key() ? [] : ((this.core.peers && this.core.peers.list) || []); }
  async borrow(kind, rawName, rawYear) {
    let last = { status: 'nokey' };
    for (const p of this.lenders()) {
      try {
        const q = new URLSearchParams({ kind, name: rawName || '', year: rawYear || '', hop: '1' }); // hop: not passed on again
        const t = await this.core.peers.call(p, 'GET', `/api/tmdb?${q}`, null, 15000);
        if (t && (t.status === 'found' || t.status === 'none')) return t;
        if (t && t.status === 'error') last = t;
      } catch (e) { last = { status: 'error', error: `${p.name}: ${e.message}` }; }
    }
    return last;
  }

  get cache() { return this.core.store.read('tmdbcache', {}); }
  clearCache() { clearTimeout(this.saveTimer); this.core.store.write('tmdbcache', {}); return { cleared: true }; }

  async ask(path, params) {
    const key = this.key();
    const q = new URLSearchParams({ ...params, include_adult: 'false', language: 'en-US' });
    const headers = { Accept: 'application/json' };
    if (key.length > 40) headers.Authorization = `Bearer ${key}`; // v4 Read Access Token
    else q.set('api_key', key); // v3 API key
    const res = await fetch(`${this.api}${path}?${q}`, { headers, signal: AbortSignal.timeout(10000) });
    if (res.status === 401) throw new Error('TMDb refused the key. Check it in Settings > Movies & Shows.');
    if (!res.ok) throw new Error(`TMDb answered ${res.status}`);
    return res.json();
  }

  // The cache key for a title, or null if there's nothing to look up.
  idFor(kind, rawName, rawYear) {
    const parsed = parseTitle(rawName);
    if (!parsed.title) return null;
    const year = String(rawYear || parsed.year || '').slice(0, 4);
    return { id: `${kind === 'shows' ? 'tv' : 'movie'}|${parsed.title.toLowerCase()}|${year}`, title: parsed.title, year };
  }

  // The kept answer for a title, without asking TMDb. null if there isn't a fresh one.
  peek(kind, rawName, rawYear) {
    const k = this.idFor(kind, rawName, rawYear);
    const hit = k && this.cache[k.id];
    const fresh = hit && (hit.status === 'found' || hit.v === MATCHER);
    return fresh && Date.now() - hit.at < (hit.status === 'found' ? KEEP_FOUND : KEEP_NONE) ? hit : null;
  }

  // Look these titles up in the background, two at a time, so the details are already here
  // when a TV gets to them. items: [{ name, year }]. Posters found go to the picture store.
  warm(kind, items) {
    if (!this.key() && !this.lenders().length) return;
    for (const it of items) {
      const k = this.idFor(kind, it.name, it.year);
      if (!k || this.warmKeys.has(k.id) || this.warmQueue.length >= WARM_MAX || this.peek(kind, it.name, it.year)) continue;
      this.warmKeys.add(k.id);
      this.warmQueue.push({ kind, name: it.name, year: it.year, id: k.id });
    }
    this.pumpWarm();
  }

  pumpWarm() {
    while (this.warming < WARM_AT_ONCE && this.warmQueue.length) {
      const w = this.warmQueue.shift();
      this.warming++;
      this.lookup(w.kind, w.name, w.year)
        .then((t) => {
          if (t.status === 'found' && t.poster && this.core.images) this.core.images.prefetch([t.poster]);
          // TMDb down or the key refused: stop for now rather than fail the whole list.
          if (t.status === 'error' || t.status === 'nokey') { for (const q of this.warmQueue) this.warmKeys.delete(q.id); this.warmQueue = []; }
        })
        .catch(() => {})
        .finally(() => { this.warming--; this.warmKeys.delete(w.id); setTimeout(() => this.pumpWarm(), 120).unref?.(); }); // gentle on TMDb
    }
  }

  // kind: movies | shows. -> { status: found | none | nokey | error, ...info }
  // local: asked by a linked GarysTV that is itself borrowing, so not passed on again (two without keys would ask each other).
  async lookup(kind, rawName, rawYear, { local = false } = {}) {
    const k = this.idFor(kind, rawName, rawYear);
    if (!this.key() && (local || !this.lenders().length)) return { status: 'nokey' };
    if (!k) return { status: 'none' };
    const hit = this.peek(kind, rawName, rawYear);
    if (hit) return hit;
    const { id, title, year } = k;
    if (!this.key()) {
      if (!this.pending.has(id)) this.pending.set(id, this.borrow(kind, rawName, rawYear).finally(() => this.pending.delete(id)));
      const t = await this.pending.get(id);
      if (t.status === 'found' || t.status === 'none') { const { at, v, ...info } = t; this.remember(id, info); return info; }
      return t;
    }
    const parsed = { title };
    // Several screens can ask for the same title at once; one request answers them all.
    if (!this.pending.has(id)) {
      this.pending.set(id, this.search(kind, parsed.title, year, rawName).finally(() => this.pending.delete(id)));
    }
    try {
      const info = await this.pending.get(id);
      this.remember(id, info);
      return info;
    } catch (e) {
      return { status: 'error', error: e.name === 'TimeoutError' ? 'TMDb did not answer.' : e.message }; // not kept
    }
  }

  async search(kind, title, year, raw = '') {
    const tv = kind === 'shows';
    const path = tv ? '/search/tv' : '/search/movie';
    const yearKey = tv ? 'first_air_date_year' : 'year';
    const tries = titleTries(title, raw);
    let best = null;
    for (const q of [...new Set(tries)]) {
      let r = await this.ask(path, { query: q, ...(year ? { [yearKey]: year } : {}) });
      if (year && !(r.results || []).length) r = await this.ask(path, { query: q }); // the provider's year is sometimes off
      // A match on only part of the name counts for less, so the whole name wins when both match.
      const part = words(q).join(' ') !== words(title).join(' ');
      const pick = this.best(r.results || [], title, q, year, tv, part ? 0.15 : 0.05);
      if (pick && (!best || pick.score > best.score)) best = pick;
      if (best && best.score >= 0.9) break;
    }
    if (!best) return { status: 'none', query: title };
    const m = best.m;
    const date = tv ? m.first_air_date : m.release_date;
    return {
      status: 'found',
      tmdbId: m.id,
      title: (tv ? m.name : m.title) || title,
      year: date ? date.slice(0, 4) : '',
      rating: m.vote_count > 0 && m.vote_average ? Math.round(m.vote_average * 10) / 10 : null,
      votes: m.vote_count || 0, // how many rated it: a 9.5 from 3 people isn't a top pick
      overview: m.overview || '',
      poster: m.poster_path ? IMG + m.poster_path : '',
      confidence: Math.round(best.score * 100) / 100,
    };
  }

  // The result most like the title asked for (year breaks ties), if it's close enough.
  best(results, title, query, year, tv, pen = 0.05) {
    let top = null;
    results.slice(0, 10).forEach((m, i) => {
      const names = [tv ? m.name : m.title, tv ? m.original_name : m.original_title].filter(Boolean);
      let score = Math.max(0, ...names.map((n) => Math.max(similarity(title, n), similarity(query, n) - pen)));
      const y = String((tv ? m.first_air_date : m.release_date) || '').slice(0, 4);
      if (year && y === year) score += 0.05;
      else if (year && y && Math.abs(y - year) > 1) score -= 0.05;
      score -= i * 0.005; // TMDb's own order as the last tie-break
      if (!top || score > top.score) top = { m, score };
    });
    if (top && top.score >= SURE) return top;
    // A provider name in another language can look nothing like TMDb's: still
    // trust TMDb's first answer when its year is exactly the one given.
    const first = results[0];
    const fy = first && String((tv ? first.first_air_date : first.release_date) || '').slice(0, 4);
    return year && fy === year ? { m: first, score: top ? Math.max(0, top.score) : 0 } : null;
  }

  // Where a title streams (TMDb's watch providers, from JustWatch): the services that include it
  // with a subscription or for free, in the region set (US by default). Rent/buy is left out.
  // -> { status: found | nokey | error, services: [{ name, type: sub | free, logo }], link }
  region() { return String(this.core.settings.watchRegion || 'US').toUpperCase(); }

  // local: asked by a linked GarysTV that is itself borrowing (hop=1), so not passed on again.
  async watch(kind, tmdbId, { local = false } = {}) {
    if (!this.key() && (local || !this.lenders().length)) return { status: 'nokey' };
    const n = parseInt(tmdbId, 10);
    if (!(n > 0)) return { status: 'found', services: [], link: '' };
    const tv = kind === 'shows';
    const id = `watch|${tv ? 'tv' : 'movie'}|${n}|${this.region()}`;
    const hit = this.cache[id];
    if (hit && Date.now() - hit.at < KEEP_WATCH) { const { at, v, ...info } = hit; return info; }
    if (!this.pending.has(id)) {
      const get = this.key()
        ? this.ask(`/${tv ? 'tv' : 'movie'}/${n}/watch/providers`, {}).then((r) => watchList(((r && r.results) || {})[this.region()]))
        : this.borrowWatch(kind, n);
      this.pending.set(id, get.finally(() => this.pending.delete(id)));
    }
    try {
      const info = await this.pending.get(id);
      if (info.status !== 'found') return info; // a linked one without a key, or down: not kept
      this.remember(id, info);
      return info;
    } catch (e) {
      return { status: 'error', error: e.name === 'TimeoutError' ? 'TMDb did not answer.' : e.message };
    }
  }

  // No key here: where to stream, from a linked GarysTV that has one.
  async borrowWatch(kind, n) {
    let last = { status: 'nokey' };
    for (const p of this.lenders()) {
      try {
        const t = await this.core.peers.call(p, 'GET', `/api/tmdb/watch?kind=${kind}&id=${n}&hop=1`, null, 15000);
        if (t && t.status === 'found') { const { at, v, ...info } = t; return info; }
        if (t && t.status === 'error') last = t;
      } catch (e) { last = { status: 'error', error: `${p.name}: ${e.message}` }; }
    }
    return last;
  }

  // Scrolling past posters looks up many titles quickly, so the file is written a moment after the last one.
  remember(id, info) {
    const all = this.cache;
    all[id] = { ...info, v: MATCHER, at: Date.now() };
    const keys = Object.keys(all);
    if (keys.length > MAX) for (const k of keys.sort((a, b) => all[a].at - all[b].at).slice(0, keys.length - MAX)) delete all[k];
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.core.store.write('tmdbcache', this.cache), 2000);
  }
}

// TMDb lists plans separately ("Netflix" and "Netflix Standard with Ads") and add-on channels
// sold through another service ("Starz Amazon Channel"). One line per service, by its plain name;
// add-on channels only when nothing else has it.
const PLAIN = [
  [/^netflix/i, 'Netflix'], [/^hulu/i, 'Hulu'], [/^disney/i, 'Disney+'], [/^(hbo )?max\b/i, 'Max'],
  [/^(amazon )?prime video/i, 'Prime Video'], [/^peacock/i, 'Peacock'], [/^paramount/i, 'Paramount+'],
  [/^apple tv/i, 'Apple TV+'], [/^youtube/i, 'YouTube'], [/^tubi/i, 'Tubi'], [/^pluto/i, 'Pluto TV'],
];
const ADDON = /\s(amazon channel|apple tv channel|roku premium channel)$/i;
function plainName(raw) {
  const name = String(raw || '').trim();
  if (ADDON.test(name)) return name;
  const hit = PLAIN.find(([re]) => re.test(name));
  return hit ? hit[1] : name;
}
function watchList(region) {
  const r = region || {};
  const out = [], seen = new Set();
  const add = (p, type, addons) => {
    const name = plainName(p.provider_name);
    if (!name || ADDON.test(name) !== addons) return;
    const base = name.replace(ADDON, '').toLowerCase();
    if (seen.has(base)) return;
    seen.add(base);
    out.push({ name, type, logo: p.logo_path ? LOGO + p.logo_path : '' });
  };
  const by = (list) => (list || []).slice().sort((a, b) => (a.display_priority || 0) - (b.display_priority || 0));
  for (const addons of [false, true]) {
    for (const p of by(r.flatrate)) add(p, 'sub', addons);
    for (const p of by(r.free).concat(by(r.ads))) add(p, 'free', addons);
  }
  return { status: 'found', services: out, link: r.link || '' };
}

module.exports = { Tmdb, parseTitle, similarity, watchList, titleTries };
