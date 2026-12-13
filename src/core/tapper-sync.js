// Tapper IPTV sync: where you stopped in movies and episodes, which episodes you've watched, and
// favorite movies and shows (Tapper's My List), shared with the Tapper IPTV app through its Google Drive sync folder.
//
// Tapper IPTV keeps a "Tapper IPTV Sync" folder in My Drive. Every device writes only its own
// file there (tapper-watch-<device id>.json) and reads everyone else's, merging item by item
// with the same rule everywhere, so it doesn't matter who syncs first. This GarysTV joins in as
// one more device. Its own file holds what was watched here; what Tapper's devices watched comes
// in from theirs.
//
// Tapper's Google sign-in only reaches files its own Google app made, so GarysTV signs in as
// that same app: its client id and secret come from the secrets file (GOOGLE_OAUTH_CLIENT_ID,
// GOOGLE_OAUTH_CLIENT_SECRET) or Settings > Movies & Shows. Sign-in is a code typed at
// google.com/device, like on the Fire TVs.
//
// Names: Tapper calls a movie "vod-<stream id>", an episode "ep-<episode id>" and a show by its
// series id; GarysTV's carry the provider and file type too (vod.js). Both come from the same
// IPTV plan, so the provider's ids match; which GarysTV provider a Tapper source is gets worked
// out from the first item found there, and kept.
const crypto = require('crypto');
const { epLabel } = require('./vod');

const PREFIX = 'tapper-watch-';
const FAVS = 'tapper-favs-'; // movies and shows on My List (Tapper's FavoritesSync)
const FOLDER = 'Tapper IPTV Sync';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const DEVICE = 'https://oauth2.googleapis.com/device/code';
const TOKEN = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const EVERY_MS = 5 * 60000; // and 20 seconds after something changes here
const FIRST_DAYS = 90; // on the first sync, what was watched here in the last 90 days goes over

// ---------- Tapper's merge rule (WatchStore.mergeOne), so both sides agree ----------
function mergeOne(a, b) {
  const newer = b.clock >= a.clock ? b : a;
  const watched = newer.reset ? false : !!(a.watched || b.watched);
  const out = { ...newer, watched, dur: Math.max(a.dur || 0, b.dur || 0), pos: watched ? 0 : newer.pos || 0, clock: Math.max(a.clock, b.clock) };
  delete out.reset;
  return out;
}
const done = (e) => e.watched || (e.dur > 0 && (e.pos >= e.dur * 0.92 || (e.dur - e.pos >= 0 && e.dur - e.pos <= 120000)));

// GarysTV id <-> Tapper item id.
function toTapper(id) {
  const m = /^([me])~([^~]+)~(\d+)~/.exec(String(id || ''));
  return m ? { item: `${m[1] === 'm' ? 'vod' : 'ep'}-${m[3]}`, src: m[2] } : null;
}
const seriesOf = (showId) => { const m = /^s~([^~]+)~(.+)$/.exec(String(showId || '')); return m ? m[2] : null; };
const parseEp = (subtitle) => { const m = /S(\d+)\s*E(\d+)/i.exec(String(subtitle || '')); return m ? { season: +m[1], number: +m[2] } : { season: 0, number: 0 }; };

class TapperSync {
  constructor(core, { env = () => process.env, fetchImpl = (...a) => fetch(...a), now = () => Date.now(), timers = true } = {}) {
    Object.assign(this, { core, envOf: env, fetch: fetchImpl, now });
    this.status = { state: 'idle' };
    if (!timers) return;
    core.on('vod', () => {
      if (this.applying || !this.signedIn) return;
      clearTimeout(this.soonTimer);
      this.soonTimer = setTimeout(() => this.sync().catch(() => {}), 20000);
      this.soonTimer.unref();
    });
    this.timer = setInterval(() => { if (this.signedIn) this.sync().catch(() => {}); }, EVERY_MS);
    this.timer.unref();
    setTimeout(() => { if (this.signedIn) this.sync().catch(() => {}); }, 15000).unref();
  }

  stop() { clearInterval(this.timer); clearTimeout(this.soonTimer); this.cancelSignIn = true; }

  // What's kept here (not in backups: the sign-in is as good as a password to the Drive files).
  get saved() { return this.core.store.read('tappersync', {}); }
  save(patch) { this.core.store.write('tappersync', { ...this.saved, ...patch }); }
  get mirror() { return this.core.store.read('tappermirror', { entries: {} }); }
  get signedIn() { return !!this.saved.refresh; }
  get deviceId() {
    let id = this.saved.deviceId;
    if (!id) { id = `gtv${crypto.randomBytes(3).toString('hex')}`.slice(0, 8); this.save({ deviceId: id }); }
    return id;
  }

  client() {
    const env = this.envOf() || {};
    const s = this.core.settings || {};
    const id = s.googleClientId || env.GOOGLE_OAUTH_CLIENT_ID || '';
    const secret = s.googleClientSecret || env.GOOGLE_OAUTH_CLIENT_SECRET || '';
    return { id, secret, from: s.googleClientId ? 'settings' : env.GOOGLE_OAUTH_CLIENT_ID ? 'secrets' : null };
  }

  overview() {
    const c = this.client(), s = this.saved;
    return { configured: !!(c.id && c.secret), clientFrom: c.from, signedIn: this.signedIn, account: s.account || '', deviceId: s.deviceId || '',
      lastSync: s.lastSync || 0, lastResult: s.lastResult || '', error: s.error || '', signIn: this.pending ? { code: this.pending.userCode, url: this.pending.url } : null, busy: !!this.running };
  }

  // ---------- Google sign-in (device code) ----------
  async form(url, fields) {
    const r = await this.fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString(), signal: AbortSignal.timeout(20000) });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, j };
  }

  async startSignIn() {
    const c = this.client();
    if (!c.id || !c.secret) throw new Error("Tapper IPTV's Google client id and secret aren't set yet.");
    const { ok, status, j } = await this.form(DEVICE, { client_id: c.id, scope: SCOPE });
    if (!ok || !j.device_code) throw new Error(`Google said no (HTTP ${status})${j.error_description || j.error ? `: ${j.error_description || j.error}` : ''}.`);
    const p = { device: j.device_code, userCode: j.user_code, url: j.verification_url || j.verification_uri, interval: Math.max(1, +j.interval || 5), until: this.now() + (+j.expires_in || 900) * 1000 };
    this.pending = p;
    this.cancelSignIn = false;
    this.waitSignIn(p).catch((e) => { if (this.pending === p) { this.pending = null; this.save({ error: e.message }); this.core.changed && this.core.changed('tappersync'); } });
    return { code: p.userCode, url: p.url };
  }

  async waitSignIn(p, sleep = (ms) => new Promise((r) => setTimeout(r, ms))) {
    const c = this.client();
    let every = p.interval;
    for (;;) {
      await sleep(every * 1000);
      if (this.cancelSignIn || this.pending !== p) return;
      if (this.now() > p.until) throw new Error('The code expired before sign-in finished. Try again.');
      const { ok, j } = await this.form(TOKEN, { client_id: c.id, client_secret: c.secret, device_code: p.device, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' });
      if (ok && j.access_token) {
        if (!j.refresh_token) throw new Error("Google didn't allow offline access. Try signing in again.");
        this.access = { token: j.access_token, until: this.now() + ((+j.expires_in || 3600) - 60) * 1000 };
        this.save({ refresh: j.refresh_token, error: '' });
        const about = await this.drive(`${API}/about?fields=user(emailAddress,displayName)`).catch(() => ({}));
        this.save({ account: (about.user && (about.user.emailAddress || about.user.displayName)) || 'Google account' });
        this.pending = null;
        this.core.note && this.core.note(`Tapper IPTV sync: signed in to Google Drive as ${this.saved.account}`);
        this.core.changed && this.core.changed('tappersync');
        this.sync().catch(() => {});
        return;
      }
      if (j.error === 'authorization_pending') continue;
      if (j.error === 'slow_down') { every += 5; continue; }
      if (j.error === 'access_denied') throw new Error('Sign-in was cancelled.');
      throw new Error(j.error_description || j.error || 'Sign-in failed.');
    }
  }

  signOut() {
    this.pending = null;
    this.access = null;
    this.save({ refresh: '', account: '', error: '', lastResult: '' });
    this.core.changed && this.core.changed('tappersync');
  }

  async token() {
    if (this.access && this.access.until > this.now()) return this.access.token;
    const c = this.client();
    const { ok, status, j } = await this.form(TOKEN, { client_id: c.id, client_secret: c.secret, refresh_token: this.saved.refresh, grant_type: 'refresh_token' });
    if (!ok || !j.access_token) {
      if (j.error === 'invalid_grant') throw new Error('The Google sign-in has expired or was revoked. Sign in again.');
      throw new Error(`Google sign-in: HTTP ${status}${j.error ? ` (${j.error})` : ''}`);
    }
    this.access = { token: j.access_token, until: this.now() + ((+j.expires_in || 3600) - 60) * 1000 };
    return this.access.token;
  }

  // ---------- Google Drive: the sync folder ----------
  async drive(url, { method = 'GET', body, type, raw = false, headers = {} } = {}) {
    const r = await this.fetch(url, { method, body, headers: { Authorization: `Bearer ${await this.token()}`, ...(type ? { 'Content-Type': type } : {}), ...headers }, signal: AbortSignal.timeout(30000) });
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      const e = new Error(`Google Drive: HTTP ${r.status}${j.error && j.error.message ? `: ${j.error.message}` : ''}`);
      e.status = r.status;
      throw e;
    }
    return raw ? r.text() : r.json();
  }

  // Tapper's folder: the oldest one (two devices creating it at once still agree), made if missing.
  async folder() {
    if (this.folderId) return this.folderId;
    const q = `name = '${FOLDER}' and mimeType = '${FOLDER_MIME}' and trashed = false`;
    const found = await this.drive(`${API}/files?q=${encodeURIComponent(q)}&spaces=drive&orderBy=createdTime&fields=files(id)`);
    this.folderId = (found.files && found.files[0] && found.files[0].id)
      || (await this.drive(`${API}/files?fields=id`, { method: 'POST', body: JSON.stringify({ name: FOLDER, mimeType: FOLDER_MIME }), type: 'application/json; charset=UTF-8' })).id;
    return this.folderId;
  }

  async files() {
    const parent = await this.folder();
    const out = new Map();
    let page = '';
    do {
      const q = `'${parent}' in parents and trashed = false`;
      const j = await this.drive(`${API}/files?q=${encodeURIComponent(q)}&spaces=drive&pageSize=1000&fields=nextPageToken,files(id,name)${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`);
      for (const f of j.files || []) if (!out.has(f.name)) out.set(f.name, f.id);
      page = j.nextPageToken || '';
    } while (page);
    return out;
  }

  async write(files, name, text) {
    const id = files.get(name);
    if (id) {
      try { await this.drive(`${UPLOAD}/files/${id}?uploadType=media`, { method: 'PATCH', body: text, type: 'application/json' }); return; } catch (e) { if (e.status !== 404) throw e; }
    }
    const b = `garystv${Date.now()}`;
    const meta = JSON.stringify({ name, parents: [await this.folder()] });
    const body = `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${b}\r\nContent-Type: application/json\r\n\r\n${text}\r\n--${b}--\r\n`;
    const made = await this.drive(`${UPLOAD}/files?uploadType=multipart&fields=id`, { method: 'POST', body, type: `multipart/related; boundary=${b}` });
    files.set(name, made.id);
  }

  // ---------- one sync: theirs in, ours out ----------
  sync() {
    if (this.running) return this.running;
    this.running = this.syncOnce().finally(() => { this.running = null; });
    return this.running;
  }

  async syncOnce() {
    if (!this.signedIn) throw new Error('Not signed in to Google Drive.');
    try {
      const me = this.deviceId;
      const mine = `${PREFIX}${me}.json`;
      const files = await this.files();
      const theirs = [];
      for (const [name, id] of files) {
        if (!name.startsWith(PREFIX) || name === mine) continue;
        const text = await this.drive(`${API}/files/${id}?alt=media`, { raw: true }).catch(() => null);
        try { const j = JSON.parse(text); if (Array.isArray(j.entries)) theirs.push(j); } catch (_) { /* half-written or not Tapper's: next time */ }
      }
      let got = await this.pullIn(theirs);
      let sent = await this.pushOut();
      await this.write(files, mine, JSON.stringify(this.shard()));
      // Favorites: Tapper's My List movies and shows, in their own files.
      const favFiles = [];
      for (const [name, id] of files) {
        if (!name.startsWith(FAVS) || name === `${FAVS}${me}.json`) continue;
        const text = await this.drive(`${API}/files/${id}?alt=media`, { raw: true }).catch(() => null);
        try { const j = JSON.parse(text); if (Array.isArray(j.entries)) favFiles.push(j); } catch (_) { /* next time */ }
      }
      got += await this.favsIn(favFiles);
      sent += this.favsOut();
      await this.write(files, `${FAVS}${me}.json`, JSON.stringify(this.favShard()));
      const result = `${theirs.length} device${theirs.length === 1 ? '' : 's'}: ${got} change${got === 1 ? '' : 's'} in, ${sent} out`;
      this.save({ lastSync: this.now(), lastResult: result, error: '' });
      return { devices: theirs.length, in: got, out: sent };
    } catch (e) {
      this.save({ error: e.message });
      if (/expired|revoked/.test(e.message)) this.core.note && this.core.note(`Tapper IPTV sync: ${e.message}`);
      throw e;
    } finally {
      this.core.changed && this.core.changed('tappersync');
    }
  }

  // This GarysTV's file, as Tapper writes its own (WatchStore.exportOwn): what was last changed here.
  shard() {
    const entries = Object.values(this.mirror.entries).filter((e) => e.device === this.deviceId).map(({ local, ...e }) => e);
    return { version: 1, device: this.deviceId, label: this.core.settings && this.core.settings.serverName ? `GarysTV ${this.core.settings.serverName}` : 'GarysTV', written: this.now(), entries };
  }

  putMirror(entries) { this.core.store.write('tappermirror', { ...this.mirror, entries }); }

  // Their files into the copy of Tapper's list kept here, then what changed into GarysTV.
  async pullIn(shards) {
    const entries = { ...this.mirror.entries };
    const changed = [];
    for (const s of shards) {
      for (const raw of s.entries) {
        if (!raw || !raw.item || !(+raw.clock > 0)) continue;
        const e = { item: String(raw.item), source: String(raw.source || ''), series: raw.series == null || raw.series === 'null' ? null : String(raw.series),
          season: +raw.season || 0, number: +raw.number || 0, title: String(raw.title || ''), pos: +raw.pos || 0, dur: +raw.dur || 0,
          watched: !!raw.watched, clock: +raw.clock, device: String(raw.device || s.device || ''), ...(raw.reset ? { reset: true } : {}) };
        const before = entries[e.item];
        const next = before ? mergeOne(before, e) : (({ reset, ...x }) => x)(e);
        if (before && before.local) next.local = before.local;
        if (JSON.stringify(next) === JSON.stringify(before)) continue;
        entries[e.item] = next;
        if (next.device !== this.deviceId) changed.push(next);
      }
    }
    this.putMirror(entries);
    let n = 0;
    for (const e of changed) {
      try { if (await this.apply(e)) n++; } catch (err) { /* not on this plan, or the provider is down: tried again when it changes */ }
    }
    return n;
  }

  // ---------- which provider here a Tapper source is ----------
  providers() { return this.core.vod ? this.core.vod.providers() : []; }
  async findHere(e) {
    const vod = this.core.vod;
    const known = (this.saved.sources || {})[e.source];
    const order = [...this.providers()].sort((a, b) => (b.id === known) - (a.id === known));
    for (const src of order) {
      try {
        let hit;
        if (e.item.startsWith('vod-')) {
          const m = await vod.movieByStream(src.id, e.item.slice(4));
          hit = { id: m.id, title: m.name, subtitle: '', poster: m.poster, showId: null };
        } else if (e.item.startsWith('ep-') && e.series) {
          const showId = `s~${src.id}~${e.series}`;
          const show = await vod.show(showId);
          const ep = show.seasons.flatMap((x) => x.episodes).find((x) => x.id.split('~')[2] === e.item.slice(3));
          if (ep) hit = { id: ep.id, title: show.name, subtitle: epLabel(ep), poster: ep.poster || show.poster, showId };
        }
        if (hit) {
          if (e.source && known !== src.id) this.save({ sources: { ...(this.saved.sources || {}), [e.source]: src.id } });
          return hit;
        }
      } catch (_) { /* not this provider */ }
    }
    return null;
  }

  // One item that changed at Tapper: into Continue watching / watched episodes here.
  async apply(e) {
    const vod = this.core.vod;
    const here = await this.findHere(e);
    if (!here) return false;
    const entries = { ...this.mirror.entries };
    if (entries[e.item]) { entries[e.item] = { ...entries[e.item], local: here.id }; this.putMirror(entries); }
    const gone = vod.gone;
    this.applying = true;
    try {
      const progress = { ...vod.progress };
      if (e.watched) {
        const had = !!progress[here.id];
        delete progress[here.id];
        if (had) vod.writeProgress(progress);
        if (here.showId) {
          if ((gone[`w|${here.id}`] || 0) >= e.clock) return false;
          const all = { ...vod.watched };
          const w = { eps: {}, ...(all[here.showId] || {}) };
          if ((w.eps || {})[here.id]) return had;
          w.eps = { ...w.eps, [here.id]: e.clock };
          if (!w.at || e.clock >= w.at) Object.assign(w, { last: here.id, at: e.clock });
          all[here.showId] = w;
          vod.writeWatched(all);
          await vod.queueNext(here.showId, { title: here.title, poster: here.poster }).catch(() => {});
        }
        return true;
      }
      if (e.pos < 30000) {
        // Taken off at Tapper (or barely started): off Continue watching here too, if it's older here.
        if (e.reset && progress[here.id] && !progress[here.id].next && progress[here.id].at <= e.clock) { delete progress[here.id]; vod.writeProgress(progress); return true; }
        return false;
      }
      const had = progress[here.id];
      if ((had && had.at >= e.clock) || (gone[`p|${here.id}`] || 0) >= e.clock) return false;
      if (here.showId) for (const [k, v] of Object.entries(progress)) if (v.next && v.showId === here.showId && k !== here.id) delete progress[k]; // started it: no other Up next for the show
      progress[here.id] = { position: Math.round(e.pos / 1000), duration: Math.round(e.dur / 1000), title: here.title || e.title, subtitle: here.subtitle, poster: here.poster || '', showId: here.showId, at: e.clock };
      vod.writeProgress(progress);
      return true;
    } finally {
      this.applying = false;
    }
  }

  // ---------- what changed here, as this GarysTV's entries ----------
  async pushOut() {
    const vod = this.core.vod;
    if (!vod) return 0;
    const entries = { ...this.mirror.entries };
    const me = this.deviceId;
    const since = this.saved.pushedSince || this.now() - FIRST_DAYS * 86400000;
    const srcFor = (src) => Object.entries(this.saved.sources || {}).find(([, v]) => v === src)?.[0] || `garystv-${src}`;
    let n = 0;
    const put = (id, at, fields) => {
      const t = toTapper(id);
      if (!t) return;
      const had = entries[t.item];
      if (had && had.clock >= at) return; // what's there is as new or newer
      const e = { item: t.item, source: had && had.source ? had.source : srcFor(t.src), series: fields.series ?? (had ? had.series : null),
        season: fields.season ?? (had ? had.season : 0), number: fields.number ?? (had ? had.number : 0), title: fields.title || (had ? had.title : ''),
        pos: fields.pos, dur: fields.dur ?? (had ? had.dur : 0), watched: !!fields.watched, clock: Math.max(at, had ? had.clock + 1 : 0), device: me, local: id, ...(fields.reset ? { reset: true } : {}) };
      // Tapper's rule decides, as it will at Tapper: a reset is kept on our entry so Tapper hears it.
      const merged = had ? mergeOne(had, e) : (({ reset, ...x }) => x)(e);
      if (fields.reset) merged.reset = true;
      merged.local = id;
      if (JSON.stringify(merged) === JSON.stringify(had)) return;
      entries[t.item] = merged;
      n++;
    };

    // Where you stopped (not an Up next nobody has started).
    for (const [id, v] of Object.entries(vod.progress)) {
      if (v.next || !(v.at > since)) continue;
      const t = toTapper(id);
      const had = t && entries[t.item];
      if (had && had.device !== me && Math.abs((had.pos || 0) - v.position * 1000) < 10000) continue; // that's where Tapper left it
      put(id, v.at, { pos: Math.round(v.position * 1000), dur: Math.round((v.duration || 0) * 1000), title: v.title, series: seriesOf(v.showId), ...parseEp(v.subtitle) });
    }
    // Played to the end here.
    for (const [id, at] of Object.entries(vod.finishedAt)) if (at > since) put(id, at, { pos: 0, watched: true });
    // Episodes marked watched.
    for (const [showId, w] of Object.entries(vod.watched)) {
      for (const [epId, at] of Object.entries((w && w.eps) || {})) {
        const t = toTapper(epId);
        if (!(at > since) || (t && entries[t.item] && entries[t.item].watched)) continue;
        put(epId, at, { pos: 0, watched: true, series: seriesOf(showId) });
      }
    }
    // An episode marked not watched here. (Something just dropping off Continue watching isn't
    // sent: GarysTV also drops the oldest past 40, which isn't anyone taking it back.)
    for (const [k, at] of Object.entries(vod.gone)) {
      if (!(at > since) || !k.startsWith('w|')) continue;
      const id = k.slice(2);
      const t = toTapper(id);
      const had = t && entries[t.item];
      if (had && had.watched) put(id, at, { pos: 0, watched: false, reset: true });
    }
    this.putMirror(entries);
    this.save({ pushedSince: this.saved.pushedSince || since });
    return n;
  }
}

// ---------- favorites ----------
// Tapper's rule (FavoritesSync.newer): the newest decision wins; a tie goes to the higher device id.
function newerFav(a, b) { return b.clock > a.clock ? b : b.clock < a.clock ? a : (b.device > a.device ? b : a); }
// GarysTV favorite id <-> Tapper item: m~<src>~<stream>~<ext> = vod-<stream>, s~<src>~<series> = series-<series>.
function favToTapper(id) {
  const m = /^([ms])~([^~]+)~(\d+)/.exec(String(id || ''));
  return m ? { item: `${m[1] === 'm' ? 'vod' : 'series'}-${m[3]}`, src: m[2] } : null;
}

Object.assign(TapperSync.prototype, {
  favMirror() { return this.core.store.read('tapperfavs', { entries: {} }); },

  favShard() {
    const entries = Object.values(this.favMirror().entries).filter((e) => e.device === this.deviceId).map(({ local, ...e }) => e);
    return { version: 1, device: this.deviceId, label: this.shard().label, written: this.now(), entries };
  },

  // Their My List decisions, merged, then onto Favorites here.
  async favsIn(files) {
    const vod = this.core.vod;
    if (!vod) return 0;
    const entries = { ...this.favMirror().entries };
    const changed = [];
    for (const f of files) {
      for (const raw of f.entries) {
        const item = String((raw && raw.item) || '');
        if (!/^(vod|series)-\d+$/.test(item) || !(+raw.clock > 0)) continue;
        const e = { item, source: String(raw.source || ''), on: !!raw.on, clock: +raw.clock, device: String(raw.device || f.device || ''), title: String(raw.title || '') };
        const had = entries[item];
        const next = had ? newerFav(had, e) : e;
        if (next === had) continue;
        entries[item] = had && had.local ? { ...next, local: had.local } : next;
        if (next.device !== this.deviceId) changed.push(entries[item]);
      }
    }
    this.core.store.write('tapperfavs', { entries });
    let n = 0;
    for (const e of changed) {
      try { if (await this.applyFav(e)) n++; } catch (_) { /* not on this plan: tried again when it changes */ }
    }
    return n;
  },

  async applyFav(e) {
    const vod = this.core.vod;
    const favs = { ...vod.favorites };
    const known = (this.saved.sources || {})[e.source];
    // Already here under some provider? (Taking off needs no lookup.)
    const here = e.local || Object.keys(favs).find((id) => { const t = favToTapper(id); return t && t.item === e.item && (!known || t.src === known); });
    if (!e.on) {
      if (!here || !favs[here] || favs[here].at > e.clock) return false;
      delete favs[here];
      this.core.store.write('vodfavs', favs);
      vod.forget([`f|${here}`], e.clock);
      vod.told();
      return true;
    }
    if (here && favs[here]) return false;
    if ((vod.gone[`f|${here || ''}`] || 0) >= e.clock) return false;
    const order = [...this.providers()].sort((a, b) => (b.id === known) - (a.id === known));
    for (const src of order) {
      try {
        let id, item;
        if (e.item.startsWith('vod-')) {
          const m = await vod.movieByStream(src.id, e.item.slice(4));
          id = m.id; item = { name: m.name, poster: m.poster, year: '', rating: null };
        } else {
          id = `s~${src.id}~${e.item.slice(7)}`;
          const show = await vod.show(id);
          item = { name: show.name, poster: show.poster, year: show.year || '', rating: show.rating || null };
        }
        if ((vod.gone[`f|${id}`] || 0) >= e.clock) return false;
        if (e.source && known !== src.id) this.save({ sources: { ...(this.saved.sources || {}), [e.source]: src.id } });
        this.core.store.write('vodfavs', { ...vod.favorites, [id]: { ...item, at: e.clock } });
        const entries = { ...this.favMirror().entries };
        if (entries[e.item]) { entries[e.item] = { ...entries[e.item], local: id }; this.core.store.write('tapperfavs', { entries }); }
        vod.told();
        return true;
      } catch (_) { /* not this provider */ }
    }
    return false;
  },

  // Favorites added or taken off here since, as this GarysTV's decisions.
  favsOut() {
    const vod = this.core.vod;
    if (!vod) return 0;
    const entries = { ...this.favMirror().entries };
    const me = this.deviceId;
    const srcFor = (src) => Object.entries(this.saved.sources || {}).find(([, v]) => v === src)?.[0] || `garystv-${src}`;
    let n = 0;
    const put = (id, on, at, title) => {
      const t = favToTapper(id);
      if (!t) return;
      const had = entries[t.item];
      if (had && (had.clock >= at || had.on === on)) return; // nothing newer to say
      entries[t.item] = { item: t.item, source: had && had.source ? had.source : srcFor(t.src), on, clock: Math.max(at, had ? had.clock + 1 : 0), device: me, title: title || (had ? had.title : ''), local: id };
      n++;
    };
    for (const [id, f] of Object.entries(vod.favorites)) put(id, true, f.at || 0, f.name);
    for (const [k, at] of Object.entries(vod.gone)) if (k.startsWith('f|') && !vod.favorites[k.slice(2)]) put(k.slice(2), false, at);
    this.core.store.write('tapperfavs', { entries });
    return n;
  },
});

module.exports = { TapperSync, mergeOne, toTapper, done, favToTapper, newerFav };
