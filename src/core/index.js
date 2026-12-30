// The DVR engine: owns sources, channels, guide, timers and the recording
// library. Everything the screens do goes through these methods (via server.js),
// so the same engine can serve this Windows app and, later, a TV app.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { Store } = require('./store');
const { makeBackup, restoreBackup } = require('./backup');
const sources = require('./sources');
const { reconcile } = require('./guide/reconcile');
const { buildSchedule, episodeKey, normTitle } = require('./scheduler');
const { startRecording, recordingPath, probeStream } = require('./recorder');

// Many stream servers (IPTV plans behind Cloudflare, free channels) have both IPv4 and IPv6
// addresses. On a network that hands out IPv6 addresses but can't actually reach the internet
// over IPv6 (tapper's since Nov 2026), Node's fetch tried IPv6 only, waited 10s and gave up
// with "fetch failed", so recordings and the guide failed while curl and ffmpeg worked.
// Try IPv4 first, and fall back between the two when one doesn't answer.
try { require('dns').setDefaultResultOrder('ipv4first'); } catch (_) {}
try { const net = require('net'); if (net.setDefaultAutoSelectFamily) net.setDefaultAutoSelectFamily(true); } catch (_) {}

const PRECHECK_MS = 3 * 60000; // check a timer's stream this long before it starts
const { findFfmpeg, findVlc } = require('./tools');
const commercials = require('./commercials');
const { Services } = require('./services');
const { Tuners, capacity } = require('./tuners');
const { Storage } = require('./storage');
const { Importer } = require('./importer');
const favGuides = require('./guide/fav-guides');

const GUIDES = [require('./guide/xmltv'), require('./guide/hdhomerun-guide'), require('./guide/demo-guide')];
const guideType = (t) => GUIDES.find((g) => g.type === t) || (() => { throw new Error(`Unknown guide type ${t}`); })();
// Listings for channels a provider's own guide leaves out (Marquee Sports Network, ...): the one
// place to add more is guide/extra-guides.json. guide/free-guides.json (built by `npm run
// free-guides`) adds the Free TV channels' listings; a file in both is downloaded once.
const EXTRA_GUIDES = (() => {
  const out = (require('./guide/extra-guides.json').guides || []).map((g) => ({ ...g, channels: [...g.channels] }));
  for (const g of require('./guide/free-guides.json').guides || []) {
    const have = out.find((x) => x.id === g.id);
    if (have) have.channels.push(...g.channels);
    else out.push({ ...g, channels: [...g.channels] });
  }
  return out;
})();
const normWords = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const newId = () => crypto.randomBytes(5).toString('hex');

const DEFAULT_SETTINGS = {
  recordingsDir: path.join(os.homedir(), 'Videos', 'GarysTV'),
  prePadMin: 1,
  postPadMin: 2,
  sportsPostPadMin: 30, // games run over: sports shows end this much late unless their timer says otherwise
  guideHours: 72,
  guideRefreshHours: 12,
  port: 5480,
  allowNetwork: true, // the TV app finds this PC on the home network; outside callers are still refused (server.js)
  ffmpegPath: '',
  vlcPath: '',
  player: 'auto',
  closeAction: 'ask', // closing the window: ask | tray | exit
  timeshiftMinutes: 30, // live TV pause/rewind buffer
  commercialSkip: 'auto', // auto | button | off
  autoplayNext: false, // Movies & Shows: a show's next episode starts when one ends (ui/player.js)
  // When the recordings disk runs low (under recordingMinFreeGb): off = do nothing (record anyway),
  // overwrite = delete the oldest unsaved recordings (watched ones first) to make room,
  // stop = don't start new recordings until there's room. Saved recordings are never deleted.
  recordingFull: 'off',
  recordingMinFreeGb: 10,
};

const fmtDay = (ms) => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

class DvrCore extends EventEmitter {
  constructor({ dataDir, demo = false }) {
    super();
    this.store = new Store(dataDir);
    this.demo = demo;
    this.active = new Map(); // jobId -> { handle, recId }
    this.log = [];
    this.loadLog();
    this.services = new Services(this); // which logins are to the same IPTV service (services.js)
    this.tuners = new Tuners(this); // which plan each stream is using (tuners.js)
    this.storage = new Storage(this); // this computer or network storage (storage.js)
    this.importer = new Importer(this); // DVDs and video files added to My Recordings (importer.js)
  }

  // ---------- persistence helpers ----------
  get settings() { return { ...DEFAULT_SETTINGS, ...this.store.read('settings', {}) }; }
  get sources() { return this.store.read('sources', []); }
  get guides() { return this.store.read('guides', []); }
  get channels() { return this.store.read('channels', []); }
  get rules() { return this.store.read('rules', []); }
  get recordings() { return this.store.read('recordings', []); }
  get guideData() { return this.store.read('guidedata', { channels: [], programs: {} }); }
  get skipped() { return this.store.read('skipped', []); }
  // "End later" for one airing: { jobId: extra minutes }.
  get extensions() { return this.store.read('extensions', {}); }
  get favLists() { return this.store.read('favlists', []); } // [{ id, name, channelIds }], e.g. "Gary's Favorites"

  changed(what) {
    this.schedule = null;
    // A new or changed timer takes effect now (Record Now starts within a moment, not at the next 5s tick).
    if (what === 'rules' && this.tickTimer) setImmediate(() => this.tick());
    this.emit('changed', what);
  }

  note(msg) {
    // ffmpeg and download errors quote the stream address, which for IPTV logins holds the username and password.
    const safe = String(msg).replace(/(\/(?:live|movie|series)\/)[^/\s]+\/[^/\s]+\//g, '$1***/***/').replace(/((?:username|password)=)[^&\s]+/gi, '$1***');
    const line = `${new Date().toLocaleString()}  ${safe}`;
    this.log.unshift(line);
    this.log.length = Math.min(this.log.length, 200);
    console.log(line);
    this.saveLogLine(line);
  }

  // The activity log is also kept in activity.log in the data folder, so it survives a restart
  // (and can be sent to someone when something went wrong). Past 2 MB it moves to activity.old.log.
  get logFile() { return path.join(this.store.dir, 'activity.log'); }

  saveLogLine(line) {
    try {
      fs.appendFileSync(this.logFile, line + '\n');
      if ((this.logWrites = (this.logWrites || 0) + 1) % 100 === 0 && fs.statSync(this.logFile).size > 2e6) {
        fs.renameSync(this.logFile, path.join(this.store.dir, 'activity.old.log'));
      }
    } catch (_) { /* a full or read-only disk mustn't stop GarysTV */ }
  }

  // The end of the saved log, newest first: what Status shows after a restart.
  loadLog() {
    try {
      const text = fs.readFileSync(this.logFile, 'utf8');
      this.log = text.trimEnd().split('\n').filter(Boolean).slice(-200).reverse().concat(this.log).slice(0, 200);
    } catch (_) { /* nothing saved yet */ }
  }

  async init() {
    if (this.demo && !this.sources.some((s) => s.type === 'demo')) {
      await this.addSource({ type: 'demo', name: 'Practice channels', config: {} });
      this.addGuide({ type: 'demo', name: 'Practice guide', config: {} });
    }
    // Free channels come on by default, once: if they're removed later they stay removed.
    if (!this.store.read('freeTvAdded', false)) {
      if (!this.sources.some((s) => s.type === 'free')) await this.addSource({ type: 'free', name: 'Free TV', config: {} }).catch((e) => this.note(`free channels: ${e.message}`));
      this.store.write('freeTvAdded', true);
    }
    // Earlier versions had home-network access off by default; switch it on once so the TV can find this PC.
    if (!this.store.read('networkDefaultOn', false)) {
      const saved = this.store.read('settings', {});
      delete saved.allowNetwork;
      this.store.write('settings', saved);
      this.store.write('networkDefaultOn', true);
    }
    this.settleFavorites(); // on a login that was already off
    this.store.write('initialized', true);
    this.syncExtraGuides();
    // Anything that was "recording" when the app last closed did not finish cleanly.
    const recs = this.recordings.map((r) => (r.status === 'recording' ? { ...r, status: 'partial', error: 'App was closed during recording' } : r));
    this.store.write('recordings', recs);
    // Recordings not yet checked for commercials (older ones, or the app closed mid-check).
    this.importer.resume(); // DVDs and videos the app was closed while adding
    for (const r of recs) if (r.commercials == null && !r.simulated && ['complete', 'partial'].includes(r.status)) this.queueCommercials(r.id);
    this.refreshGuides().catch((e) => this.note(`guide refresh failed: ${e.message}`));
    this.tickTimer = setInterval(() => this.tick(), 5000);
    this.guideTimer = setInterval(() => this.refreshGuides().catch(() => {}), this.settings.guideRefreshHours * 3600000);
    // Re-check the free channels at startup (picks up a new lineup after an app update) and
    // daily, so ones that went off the air drop out of the guide and ones that came back return.
    const recheckFree = () => this.sources.filter((s) => s.type === 'free' && s.enabled && Date.now() - (s.scannedAt || 0) > 60000).forEach((s) => this.scanSource(s.id).catch(() => {}));
    recheckFree();
    this.freeTimer = setInterval(recheckFree, 24 * 3600000);
    // An antenna tuner the router moved to a new address: find it again and rescan (saves the new address).
    const recheckTuners = () => this.sources.filter((s) => s.type === 'hdhomerun' && s.enabled && s.config && s.config.host).forEach(async (s) => {
      const host = /^https?:\/\//.test(s.config.host) ? s.config.host.replace(/\/$/, '') : `http://${s.config.host}`;
      try {
        const res = await fetch(`${host}/discover.json`, { signal: AbortSignal.timeout(4000) });
        if (res.ok) return;
      } catch (_) {}
      this.scanSource(s.id).catch((e) => this.note(`${s.name}: ${e.message}`));
    });
    recheckTuners();
    this.tunerTimer = setInterval(recheckTuners, 10 * 60000);
    this.tick();
  }

  // Stops everything; resolves once recordings have finished writing (or after 5s).
  async shutdown() {
    clearInterval(this.tickTimer);
    this.tickTimer = null;
    clearInterval(this.guideTimer);
    clearTimeout(this.soonTimer);
    clearInterval(this.freeTimer);
    clearInterval(this.tunerTimer);
    const writing = [...this.active.values()].map((a) => a.handle.done);
    for (const a of this.active.values()) a.handle.stop();
    if (this.timeshift) this.timeshift.stopAll();
    if (this.diag) this.diag.stop(); // the viewings still open go into the log
    this.comQueue = [];
    if (this.comProc) this.comProc.kill();
    this.importer.stop(); // picked up again at the next start
    await Promise.race([Promise.all(writing), new Promise((r) => setTimeout(r, 5000))]);
  }

  updateSettings(patch) {
    this.store.write('settings', { ...this.store.read('settings', {}), ...patch });
    this.changed('settings');
  }

  // ---------- sources & channels ----------
  async addSource({ type, name, config }) {
    const def = sources.get(type);
    const src = { id: newId(), type, name: name || def.label, enabled: true, config: config || {}, tunerCount: 1, info: '' };
    this.store.write('sources', [...this.sources, src]);
    await this.scanSource(src.id);
    return src;
  }

  async updateSource(id, patch) {
    this.store.write('sources', this.sources.map((s) => (s.id === id ? { ...s, ...patch, config: { ...s.config, ...(patch.config || {}) } } : s)));
    if (patch.config) await this.scanSource(id);
    this.settleFavorites();
    this.changed('sources');
  }

  removeSource(id) {
    const gone = this.sources.find((s) => s.id === id);
    if (gone) this.services.remember(gone, this.channels.filter((c) => c.sourceId === id && c.favorite).map((c) => c.id.slice(id.length + 1)));
    this.store.write('sources', this.sources.filter((s) => s.id !== id));
    this.store.write('channels', this.channels.filter((c) => c.sourceId !== id));
    this.store.write('guides', this.guides.filter((g) => g.sourceId !== id));
    this.settleFavorites();
    this.syncExtraGuides(); // no Free TV source left: its guides go too
    this.changed('sources');
  }

  async scanSource(id) {
    const src = this.sources.find((s) => s.id === id);
    if (!src) throw new Error('Source not found');
    let result;
    try {
      result = await sources.get(src.type).scan(src.config);
    } catch (e) {
      this.store.write('sources', this.sources.map((s) => (s.id === id ? { ...s, info: `Problem: ${e.message}` } : s)));
      this.changed('sources');
      throw e;
    }
    this.store.write('sources', this.sources.map((s) => (s.id === id ? { ...s, config: result.config, tunerCount: result.tunerCount, info: result.info, scannedAt: Date.now() } : s)));
    // Keep the user's choices (hidden, favorite, manual guide match, their own number) across rescans.
    const old = new Map(this.channels.filter((c) => c.sourceId === id).map((c) => [c.id, c]));
    const restored = this.store.read('channelchoices', {}); // from a backup, until each channel is here
    const fresh = result.channels.map((c) => {
      const cid = `${id}:${c.key}`;
      const prev = old.get(cid) || restored[cid] || {};
      return {
        id: cid, sourceId: id, number: prev.alias || c.number || '', sourceNumber: c.number || '', alias: prev.alias || '', name: c.name, callsign: c.callsign || '', tvgId: c.tvgId || '',
        logo: c.logo || prev.logo || '', group: c.group || '', city: c.city || '', hd: !!c.hd, streamUrl: c.streamUrl,
        ...(c.catchupUrl ? { archiveDays: c.archiveDays || 1, catchupUrl: c.catchupUrl, catchupOffset: c.catchupOffset || 0 } : {}),
        hidden: prev.hidden || false, favorite: prev.favorite || false,
        mapMode: prev.mapMode || 'auto', guideId: prev.guideId || null, matchScore: prev.matchScore || 0, matchReason: prev.matchReason || '',
      };
    });
    this.store.write('channels', [...this.channels.filter((c) => c.sourceId !== id), ...fresh]);
    this.settleFavorites();
    // IPTV playlists often name their own guide; and HDHomeRun has a built-in one.
    if (result.epgUrl && !this.guides.some((g) => g.config.url === result.epgUrl)) {
      this.addGuide({ type: 'xmltv', name: `${src.name} guide`, config: { url: result.epgUrl }, sourceId: id });
    }
    if (src.type === 'free') this.syncExtraGuides({ refresh: !!this.store.read('initialized', false) });
    if (src.type === 'hdhomerun' && !this.guides.some((g) => g.type === 'hdhomerun' && g.sourceId === id)) {
      this.addGuide({ type: 'hdhomerun', name: `${src.name} guide`, config: {}, sourceId: id });
    }
    this.note(`scanned ${src.name}: ${result.info}`);
    this.reconcileChannels();
    return result;
  }

  updateChannel(id, patch) {
    const allowed = ['hidden', 'favorite', 'guideId', 'mapMode', 'name'];
    const clean = Object.fromEntries(Object.entries(patch).filter(([k]) => allowed.includes(k)));
    if ('guideId' in clean && !('mapMode' in clean)) clean.mapMode = clean.guideId ? 'manual' : 'none';
    const alias = 'alias' in patch ? channelAlias(patch.alias) : null;
    this.store.write('channels', this.channels.map((c) => (c.id === id ? (alias == null ? { ...c, ...clean } : withAlias({ ...c, ...clean }, alias)) : c)));
    if (clean.mapMode === 'auto') this.reconcileChannels();
    this.changed('channels');
    this.emit('choices'); // a linked place that shares copies it (sharing.js)
  }

  // Your own numbers for many channels at once: ids in the order wanted, numbered from start
  // (1 apart). clear: back to the numbers the provider gave them.
  renumberChannels({ ids, start, clear }) {
    if (!Array.isArray(ids) || !ids.length) throw new Error('Pick some channels to number.');
    const first = clear ? 0 : +channelAlias(start);
    if (!clear && !(first > 0)) throw new Error('Give the first channel number.');
    const at = new Map(ids.map((id, i) => [String(id), i]));
    this.store.write('channels', this.channels.map((c) => (at.has(c.id) ? withAlias(c, clear ? '' : String(first + at.get(c.id))) : c)));
    this.changed('channels');
    this.emit('choices');
    return { count: at.size };
  }

  // ---------- backup & restore (backup.js) ----------
  backup(opts) { return makeBackup(this, opts); }
  restore(b) {
    const result = restoreBackup(this, b);
    for (const what of ['settings', 'sources', 'guides', 'channels', 'rules']) this.changed(what);
    // Channels and the guide come from the providers again, here; your choices are put back as they arrive.
    (async () => {
      for (const s of this.sources.filter((x) => x.enabled)) {
        try { await this.scanSource(s.id); } catch (e) { this.note(`restore: ${s.name}: ${e.message}`); }
      }
      this.changed('channels');
      await this.refreshGuides().catch((e) => this.note(`restore: guide: ${e.message}`));
    })();
    this.note(`restored a backup: ${result.sources} sources, ${result.rules} timers, ${result.favlists} favorites lists`);
    return result;
  }

  // ---------- favorites lists ----------
  // Named lists of channels (one per person, say); the Guide can show just one list.
  addFavList({ name }) {
    const clean = String(name || '').trim().slice(0, 40);
    if (!clean) throw new Error('Give the list a name.');
    const list = { id: newId(), name: clean, channelIds: [] };
    this.store.write('favlists', [...this.favLists, list]);
    this.changed('favlists');
    return list;
  }

  updateFavList(id, { name, channelIds }) {
    if (!this.favLists.some((l) => l.id === id)) throw new Error('List not found');
    this.store.write('favlists', this.favLists.map((l) => (l.id !== id ? l : {
      ...l,
      ...(name != null && String(name).trim() ? { name: String(name).trim().slice(0, 40) } : {}),
      ...(Array.isArray(channelIds) ? { channelIds: [...new Set(channelIds.map(String))] } : {}),
    })));
    this.changed('favlists');
  }

  // Add or take one channel off a list; returns whether it's on the list now.
  toggleFavChannel(id, channelId, on) {
    const list = this.favLists.find((l) => l.id === id);
    if (!list) throw new Error('List not found');
    const has = list.channelIds.includes(channelId);
    const want = on == null ? !has : !!on;
    if (want !== has) this.updateFavList(id, { channelIds: want ? [...list.channelIds, channelId] : list.channelIds.filter((c) => c !== channelId) });
    return { on: want };
  }

  // Favorite channels (on lists, or pinned) whose login is off or removed go to the same channels on
  // another login to that service, if one is on: switching logins loses none. Ones with nowhere to
  // go stay as they are, and move when a login to that service is turned on or added.
  settleFavorites() {
    const on = new Set(this.sources.filter((s) => s.enabled).map((s) => s.id));
    const here = new Set(this.channels.map((c) => c.id));
    const to = (cid) => {
      const i = cid.indexOf(':'), src = cid.slice(0, i), key = cid.slice(i + 1);
      if (i < 0 || on.has(src)) return cid;
      const s = this.services.on(src).find((x) => here.has(`${x.id}:${key}`));
      return s ? `${s.id}:${key}` : cid;
    };
    let moved = 0;
    const lists = this.favLists.map((l) => {
      const ids = l.channelIds.map(to);
      const n = ids.filter((id, i) => id !== l.channelIds[i]).length;
      moved += n;
      return n ? { ...l, channelIds: [...new Set(ids)] } : l;
    });
    if (moved) { this.store.write('favlists', lists); this.changed('favlists'); }

    const take = new Set(), give = new Set();
    for (const c of this.channels) if (c.favorite && to(c.id) !== c.id) { take.add(c.id); give.add(to(c.id)); }
    const old = { ...this.services.old };
    let used = false;
    for (const [src, o] of Object.entries(old)) {
      const left = (o.pinned || []).filter((key) => { const t = to(`${src}:${key}`); if (t === `${src}:${key}`) return true; give.add(t); return false; });
      if (left.length !== (o.pinned || []).length) { old[src] = { ...o, pinned: left }; used = true; }
    }
    if (used) this.store.write('oldlogins', old);
    if (give.size) {
      this.store.write('channels', this.channels.map((c) => (give.has(c.id) ? { ...c, favorite: true } : take.has(c.id) ? { ...c, favorite: false } : c)));
      this.changed('channels');
      this.emit('choices');
    }
    if (moved || give.size) this.note(`favorites: ${moved + give.size} moved to the same channels on another login to that service`);
  }

  removeFavList(id) {
    this.store.write('favlists', this.favLists.filter((l) => l.id !== id));
    this.changed('favlists');
  }

  // ---------- guide ----------
  addGuide({ type, name, config, sourceId = null, builtin = undefined }, { refresh = true } = {}) {
    const g = { id: newId(), type, name: name || guideType(type).label, config: config || {}, sourceId, lastRefresh: null, info: '' };
    if (builtin) g.builtin = builtin;
    this.store.write('guides', [...this.guides, g]);
    this.changed('guides');
    if (refresh) this.refreshSoon(); // its listings now, not at the next start
    return g;
  }

  // The extra guides (guide/extra-guides.json): each is added once, kept in step with the file
  // (its link and channels) at every start, and stays gone if you remove it in Settings.
  // The Free TV ones only while there's a Free TV source.
  // Plus the channels found for favorites (fav-guides.js), each matched to that one channel.
  extraGuideList() {
    const found = this.store.read('favGuidesFound', []); // [{ fileId, channelId, guideId, name }]
    if (!found.length) return EXTRA_GUIDES;
    const out = EXTRA_GUIDES.map((g) => ({ ...g, channels: [...g.channels] }));
    for (const f of found) {
      const file = favGuides.CATALOG.find((c) => c.id === f.fileId);
      let g = out.find((x) => x.id === f.fileId);
      if (!g && file) out.push(g = { id: file.id, name: file.name, url: file.url, channels: [] });
      if (g) g.channels.push({ name: f.name, guideId: f.guideId, channelId: f.channelId });
    }
    return out;
  }

  wantedExtraGuides() {
    const freeTv = this.sources.some((s) => s.type === 'free');
    return this.extraGuideList().map((x) => (freeTv ? x : { ...x, channels: x.channels.filter((c) => !c.tvgId) })).filter((x) => x.channels.length);
  }

  syncExtraGuides({ refresh = false } = {}) {
    let changed = false;
    const removed = new Set(this.store.read('extraGuidesRemoved', []));
    const wanted = this.wantedExtraGuides();
    // A built-in guide no longer wanted (Free TV removed, or dropped from the files) goes too.
    for (const g of this.guides.filter((gg) => gg.builtin && !wanted.some((x) => x.id === gg.builtin))) { this.dropGuide(g.id); changed = true; }
    for (const x of wanted) {
      const config = { url: x.url, only: [...new Set(x.channels.map((c) => c.guideId))] };
      const have = this.guides.find((g) => g.builtin === x.id);
      if (have) {
        if (have.name !== x.name || JSON.stringify(have.config) !== JSON.stringify(config)) { this.updateGuide(have.id, { name: x.name, config }); changed = true; }
      } else if (!removed.has(x.id)) {
        this.addGuide({ type: 'xmltv', name: x.name, config, builtin: x.id }, { refresh: false }); // init refreshes next
        changed = true;
      }
    }
    if (changed && refresh) this.refreshSoon();
  }

  // Channels the extra guides say they cover (by words in the channel's name, or for the Free TV
  // channels their tvgId), for channels on automatic matching. These win over a guess from the provider's guide, which doesn't list them.
  extraMatches(channels) {
    const out = new Map();
    const has = (name, words) => (words || []).some((w) => ` ${name} `.includes(` ${normWords(w)} `));
    const known = new Set(this.guideData.channels.map((c) => c.id));
    for (const x of this.extraGuideList()) {
      const g = this.guides.find((gg) => gg.builtin === x.id);
      if (!g) continue;
      for (const rule of x.channels) {
        const guideId = `${g.id}|${rule.guideId}`;
        if (!known.has(guideId)) continue; // not downloaded yet, or that file stopped carrying it
        for (const ch of channels) {
          if (out.has(ch.id)) continue;
          if (rule.channelId) {
            if (ch.id === rule.channelId) out.set(ch.id, { guideId, score: 100, reason: `found for favorites (${g.name})` });
            continue;
          }
          if (rule.tvgId) {
            if (ch.tvgId === rule.tvgId) out.set(ch.id, { guideId, score: 100, reason: `Free TV guide (${g.name.replace(/^.*\((.*)\)$/, '$1')})` });
            continue;
          }
          const name = normWords(ch.name);
          if (has(name, rule.match) && !has(name, rule.except)) out.set(ch.id, { guideId, score: 100, reason: `extra guide (${rule.name})` });
        }
      }
    }
    return out;
  }

  // Download the listings again shortly (a guide was added or changed). Waits for a refresh
  // already under way, which wouldn't include it; several changes together make one refresh.
  refreshSoon() {
    clearTimeout(this.soonTimer);
    this.soonTimer = setTimeout(() => {
      Promise.resolve(this.refreshing).catch(() => {}).then(() => this.refreshGuides())
        .catch((e) => this.note(`guide refresh failed: ${e.message}`));
    }, 500);
  }

  updateGuide(id, patch) {
    this.store.write('guides', this.guides.map((g) => (g.id === id ? { ...g, ...patch, config: { ...g.config, ...(patch.config || {}) } } : g)));
    this.changed('guides');
  }

  removeGuide(id) {
    const gone = this.guides.find((g) => g.id === id);
    if (gone && gone.builtin) this.store.write('extraGuidesRemoved', [...new Set([...this.store.read('extraGuidesRemoved', []), gone.builtin])]);
    this.dropGuide(id);
  }

  // Takes a guide and its listings out (removeGuide also remembers you removed a built-in one).
  dropGuide(id) {
    this.store.write('guides', this.guides.filter((g) => g.id !== id));
    const data = this.guideData;
    this.store.writeSoon('guidedata', {
      channels: data.channels.filter((c) => c.providerId !== id),
      programs: Object.fromEntries(Object.entries(data.programs).filter(([k]) => !k.startsWith(`${id}|`))),
    }).catch((e) => this.note(`couldn't save the guide: ${e.message}`));
    this.reconcileChannels();
  }

  async refreshGuides() {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      const allChannels = [];
      const allPrograms = {};
      const keepBefore = Date.now() - 6 * 3600000;
      const previous = this.guideData;
      for (const g of this.guides) {
        const source = g.sourceId ? this.sources.find((s) => s.id === g.sourceId) : null;
        try {
          const data = await guideType(g.type).fetch(g.config, { source, hours: this.settings.guideHours });
          for (const c of data.channels) allChannels.push({ ...c, id: `${g.id}|${c.id}`, rawId: c.id, providerId: g.id, providerName: g.name });
          for (const [cid, list] of Object.entries(data.programs)) allPrograms[`${g.id}|${cid}`] = list.filter((p) => p.end > keepBefore);
          this.updateGuide(g.id, { lastRefresh: Date.now(), info: `${data.channels.length} channels` });
        } catch (e) {
          // Keep the last good listings for this provider rather than blanking the guide.
          for (const c of previous.channels.filter((c) => c.providerId === g.id)) allChannels.push(c);
          for (const [k, v] of Object.entries(previous.programs)) if (k.startsWith(`${g.id}|`)) allPrograms[k] = v;
          this.updateGuide(g.id, { info: `Problem: ${e.message}` });
          this.note(`guide ${g.name} failed: ${e.message}`);
        }
      }
      this.store.writeSoon('guidedata', { channels: allChannels, programs: allPrograms }).catch((e) => this.note(`couldn't save the guide: ${e.message}`));
      this.reconcileChannels();
      if (!this.demo) setTimeout(() => this.findFavGuides().catch((e) => this.note(`favorites guide: ${e.message}`)), 1000);
    })().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  reconcileChannels() {
    const auto = this.channels.filter((c) => c.mapMode === 'auto');
    const matches = reconcile(auto, this.guideData.channels);
    const extra = this.extraMatches(auto);
    let channels = this.channels.map((c) => {
      const m = extra.get(c.id) || matches.get(c.id);
      return m ? { ...c, guideId: m.guideId, matchScore: m.score, matchReason: m.reason } : c;
    });
    const fav = this.favMatches(channels);
    if (fav.size) channels = channels.map((c) => { const m = fav.get(c.id); return m ? { ...c, guideId: m.guideId, matchScore: m.score, matchReason: m.reason } : c; });
    this.store.write('channels', channels);
    this.changed('channels');
  }

  // ---------- guides for favorites (guide/fav-guides.js) ----------
  // Favorite channels (starred, or on any favorites list) on automatic matching that have no
  // listings to show: no match, or matched to a listing that has nothing ahead.
  favsWithoutGuide(channels = this.channels) {
    const onList = new Set(this.favLists.flatMap((l) => l.channelIds));
    const programs = this.guideData.programs;
    const now = Date.now();
    return channels.filter((c) => c.mapMode === 'auto' && (c.favorite || onList.has(c.id))
      && !(c.guideId && (programs[c.guideId] || []).some((p) => p.end > now)));
  }

  // Steps 1 and 2 in fav-guides.js: the same channel's other feeds, then the guides already here.
  favMatches(channels) {
    const out = new Map();
    const todo = this.favsWithoutGuide(channels);
    if (!todo.length) return out;
    const programs = this.guideData.programs;
    const now = Date.now();
    const ahead = (gid) => { const l = programs[gid] || []; return l.length && l[l.length - 1].end > now ? (l[l.length - 1].end - now) / 3600000 : 0; };
    const todoIds = new Set(todo.map((c) => c.id));
    // The guide's names, boiled down, are kept until the guide changes (thousands of them).
    const gd = this.guideData;
    if (!this.favIndex || this.favIndex.data !== gd) {
      const index = new Map();
      for (const g of gd.channels) {
        const keys = [...(g.names || []).map((n) => favGuides.nameKey(n)), favGuides.nameKey(g.rawId || '', { fromId: true })];
        const country = keys.map((k) => k.country).find(Boolean) || '';
        for (const key of new Set(keys.map((k) => k.key).filter(Boolean))) {
          if (!index.has(key)) index.set(key, []);
          index.get(key).push({ guideId: g.id, country, why: `similar name in ${g.providerName || 'the guide'}` });
        }
      }
      this.favIndex = { data: gd, index };
    }
    const siblings = new Map();
    for (const c of channels) {
      if (!c.guideId || todoIds.has(c.id)) continue;
      const h = ahead(c.guideId);
      if (!h) continue;
      const k = favGuides.nameKey(c.name);
      if (!k.key) continue;
      if (!siblings.has(k.key)) siblings.set(k.key, []);
      siblings.get(k.key).push({ guideId: c.guideId, hoursAhead: h, country: k.country, why: `same channel as ${c.name}` });
    }
    const fromGuide = (key) => (this.favIndex.index.get(key) || []).map((x) => ({ ...x, hoursAhead: ahead(x.guideId) })).filter((x) => x.hoursAhead > 0);
    for (const c of todo) {
      const k = favGuides.nameKey(c.name);
      const hit = k.key && (favGuides.best(siblings.get(k.key), k.country) || favGuides.best(fromGuide(k.key), k.country));
      if (hit) out.set(c.id, { guideId: hit.guideId, score: 90, reason: `favorite: ${hit.why}` });
    }
    return out;
  }

  // Step 3: looks for the favorites still without listings in the public guide files, at most every
  // 3 days for a channel (sooner with force, the "Look again" button), and adds what it finds to
  // the extra guide. Runs after each guide refresh; a refresh it causes finds nothing new to look for.
  async findFavGuides({ force = false } = {}) {
    if (this.findingFavGuides) return this.findingFavGuides;
    this.findingFavGuides = (async () => {
      const now = Date.now();
      const favIds = new Set(this.channels.filter((c) => c.favorite).map((c) => c.id).concat(this.favLists.flatMap((l) => l.channelIds)));
      const byId = new Map(this.channels.map((c) => [c.id, c]));
      // What was found for a channel that's gone, no longer a favorite, or now set by hand, goes.
      let found = this.store.read('favGuidesFound', []).filter((f) => favIds.has(f.channelId) && (byId.get(f.channelId) || {}).mapMode === 'auto');
      const missing = this.favsWithoutGuide().filter((c) => !found.some((f) => f.channelId === c.id));
      const searched = this.store.read('favGuidesSearched', {}); // channel id -> { key, at }
      const wanted = missing.map((c) => ({ id: c.id, name: c.name, ...favGuides.nameKey(c.name) }))
        .filter((w) => w.key && (force || !searched[w.id] || searched[w.id].key !== w.key || now - searched[w.id].at > 3 * 86400000));
      const removed = new Set(this.store.read('extraGuidesRemoved', []));
      const added = [];
      if (wanted.length) {
        let left = wanted;
        for (const file of favGuides.CATALOG) {
          if (!left.length) break;
          if (removed.has(file.id)) continue; // you removed that guide in Settings
          let list;
          try { list = await favGuides.scanFile(file.url); } catch (e) { this.note(`favorites guide: ${file.name}: ${e.message}`); continue; }
          const hits = favGuides.pickFrom(list, left, file.country);
          for (const [id, hit] of hits) {
            const w = left.find((x) => x.id === id);
            const f = { fileId: file.id, channelId: id, guideId: hit.guideId, name: w.name };
            found.push(f);
            added.push(`${w.name} (${file.name})`);
          }
          left = left.filter((w) => !hits.has(w.id));
        }
        for (const w of wanted) searched[w.id] = { key: w.key, at: now };
        this.store.write('favGuidesSearched', Object.fromEntries(Object.entries(searched).filter(([id]) => favIds.has(id))));
      }
      const before = JSON.stringify(this.store.read('favGuidesFound', []));
      if (JSON.stringify(found) !== before) {
        this.store.write('favGuidesFound', found);
        this.syncExtraGuides({ refresh: true });
      }
      const still = this.favsWithoutGuide().filter((c) => !found.some((f) => f.channelId === c.id)).map((c) => c.name);
      const status = { at: now, found: found.length, added, missing: still };
      this.store.write('favGuidesStatus', status);
      if (added.length) this.note(`favorites guide: found listings for ${added.join(', ')}`);
      if (wanted.length && still.length) this.note(`favorites guide: no listings found for ${still.join(', ')}`);
      this.changed('guides');
      return status;
    })().finally(() => { this.findingFavGuides = null; });
    return this.findingFavGuides;
  }

  programsFor(channel) {
    return (channel.guideId && this.guideData.programs[channel.guideId]) || [];
  }

  visibleChannels() {
    const enabled = new Set(this.sources.filter((s) => s.enabled).map((s) => s.id));
    const num = (c) => (c.number ? parseFloat(c.number) : 1e9);
    return this.channels
      .filter((c) => !c.hidden && enabled.has(c.sourceId))
      .sort((a, b) => (b.favorite - a.favorite) || num(a) - num(b) || a.name.localeCompare(b.name));
  }

  getGuide(from, to) { return this.guidePage(from, to).rows.map(({ i, ...r }) => r); }

  // Part of the guide, so a TV can show some channels at once and fetch the rest behind them:
  // ids (those channels, wherever they are) or start/count (in guide order). -> { total, rows }
  // Each row's i is its place in the whole guide.
  guidePage(from, to, { ids = null, start = 0, count = Infinity } = {}) {
    const jobs = new Map(this.getSchedule().map((j) => [j.id, j]));
    const seriesTitles = new Set(this.rules.filter((r) => r.type === 'series').map((r) => normTitle(r.title)));
    const gd = this.guideData;
    if (!this.guideLogos || this.guideLogos.data !== gd) this.guideLogos = { data: gd, map: new Map(gd.channels.map((g) => [g.id, g.logo])) };
    const all = this.visibleChannels();
    const want = ids && new Set(ids);
    const picked = [];
    all.forEach((c, i) => { if (want ? want.has(c.id) : i >= start && i < start + count) picked.push([c, i]); });
    return { total: all.length, rows: picked.map(([c, i]) => ({ i, ...this.guideRow(c, from, to, jobs, seriesTitles) })) };
  }

  guideRow(c, from, to, jobs, seriesTitles) {
    const logo = c.logo || (c.guideId && this.guideLogos.map.get(c.guideId)) || '';
    let programs = this.programsFor(c).filter((p) => p.end > from && p.start < to);
    if (!programs.length) {
      programs = [c.guideId ? { start: from, end: to, title: 'No information', filler: true }
        : { start: from, end: to, title: c.city ? `${c.name} - ${c.city}` : c.name, subtitle: c.group ? `${c.group} · Live` : 'No guide data', desc: c.group ? 'Live channel. No schedule listing is available for it.' : '', filler: true }];
    }
    return {
      id: c.id, number: c.number, name: c.name, logo, favorite: c.favorite, sourceId: c.sourceId, group: c.group || '',
      programs: programs.map((p) => {
        const job = jobs.get(`${c.id}@${p.start}`);
        return { ...p, timer: job ? (job.ruleType === 'series' ? 'series' : 'once') : null, timerStatus: job ? job.status : null, seriesTimer: seriesTitles.has(normTitle(p.title)) };
      }),
    };
  }

  // Search everything at once: upcoming shows, channels and recordings (movies and shows are core/vod.js).
  search(q) {
    const want = String(q || '').toLowerCase().trim();
    if (want.length < 2) return { programs: [], channels: [], recordings: [] };
    const has = (...t) => t.some((x) => String(x || '').toLowerCase().includes(want));
    const now = Date.now();
    const programs = [];
    const channels = [];
    for (const c of this.visibleChannels()) {
      if (has(c.name, c.group, c.city) || String(c.number) === want) channels.push({ id: c.id, number: c.number, name: c.name, group: c.group || '', logo: c.logo || '' });
      for (const p of this.programsFor(c)) {
        if (p.end > now && has(p.title, p.subtitle)) programs.push({ channelId: c.id, number: c.number, channelName: c.name, ...p });
      }
    }
    const recordings = this.getRecordings().filter((r) => has(r.title, r.subtitle)).slice(0, 100);
    return { programs: programs.sort((x, y) => x.start - y.start).slice(0, 200), channels: channels.slice(0, 60), recordings };
  }

  // ---------- timers ----------
  addRule(rule) {
    const r = { id: newId(), enabled: true, created: Date.now(), ...rule };
    if (r.type === 'series' && this.rules.some((x) => x.type === 'series' && normTitle(x.title) === normTitle(r.title) && (x.channelId || null) === (r.channelId || null))) {
      throw new Error(`There is already a series timer for "${r.title}".`);
    }
    // Single-show timers go to the top; they're usually the one you care about most right now.
    this.store.write('rules', r.type === 'once' ? [r, ...this.rules] : [...this.rules, r]);
    this.note(`timer added: ${r.title}`);
    this.changed('rules');
    return r;
  }

  updateRule(id, patch) {
    this.store.write('rules', this.rules.map((r) => (r.id === id ? { ...r, ...patch, id } : r)));
    this.changed('rules');
  }

  removeRule(id) {
    this.store.write('rules', this.rules.filter((r) => r.id !== id));
    for (const [jobId, a] of this.active) if (a.ruleId === id) this.stopJob(jobId);
    this.changed('rules');
  }

  moveRule(id, delta) {
    const list = [...this.rules];
    const i = list.findIndex((r) => r.id === id);
    const j = Math.max(0, Math.min(list.length - 1, i + delta));
    if (i < 0 || i === j) return;
    const [r] = list.splice(i, 1);
    list.splice(j, 0, r);
    this.store.write('rules', list);
    this.changed('rules');
  }

  skipJob(jobId, skip = true) {
    const set = new Set(this.skipped);
    skip ? set.add(jobId) : set.delete(jobId);
    this.store.write('skipped', [...set]);
    if (skip && this.active.has(jobId)) this.stopJob(jobId);
    this.changed('rules');
  }

  // Adds minutes to the end of one airing (a game running over). A recording already going
  // keeps going until the new end. minutes 0 takes the extra time off again.
  extendJob(jobId, minutes) {
    const ext = { ...this.extensions };
    const m = Math.max(0, Math.min(6 * 60, Math.round(+minutes || 0)));
    if (m) ext[jobId] = m; else delete ext[jobId];
    // Forget airings that ended long ago.
    for (const id of Object.keys(ext)) { const t = +id.split('@').pop(); if (t && t < Date.now() - 2 * 86400000) delete ext[id]; }
    this.store.write('extensions', ext);
    this.changed('rules');
    return { jobId, minutes: m };
  }

  getSchedule() {
    if (this.schedule && Date.now() - this.scheduleAt < 30000) return this.schedule;
    const tuners = new Map(this.sources.map((s) => [s.id, capacity(s)]));
    const channels = this.visibleChannels();
    this.schedule = buildSchedule({
      rules: this.rules,
      channels,
      programsFor: (c) => this.programsFor(c),
      airings: (title) => this.titleIndex(channels).get(title) || [],
      tunerCount: (sid) => tuners.get(sid) || 1,
      choices: (job) => { try { return this.tuners.choices(job.channelId); } catch (_) { return null; } },
      reserved: (sid) => (this.sharing ? this.sharing.reserved(sid) : []), // the other place's timers on the same plan
      recordedKeys: new Set(this.recordings.filter((r) => r.status !== 'failed' && r.episodeKey).map((r) => r.episodeKey)),
      skipped: new Set(this.skipped),
      active: new Set(this.active.keys()),
      extend: ((ext) => (id) => ext[id] || 0)(this.extensions),
      settings: this.settings,
      now: Date.now(),
    });
    for (const j of this.schedule) if (this.active.has(j.id)) j.status = 'recording';
    this.scheduleAt = Date.now();
    return this.schedule;
  }

  // Every airing by show title, for series timers. Reading all the listings for each timer took
  // most of a second per timer with a big IPTV plan, every time the schedule was worked out;
  // this is built once per guide download and channel list.
  titleIndex(channels) {
    const key = [this.guideData, this.channels, this.sources];
    if (this.titles && this.titles.key.every((k, i) => k === key[i])) return this.titles.map;
    const map = new Map();
    for (const ch of channels) {
      for (const p of this.programsFor(ch)) {
        const t = normTitle(p.title);
        if (!map.has(t)) map.set(t, []);
        map.get(t).push([ch, p]);
      }
    }
    this.titles = { key, map };
    return map;
  }

  // ---------- recording ----------
  tick() {
    const now = Date.now();
    // While recording, keep making room every few minutes (overwrite only).
    if (this.active.size && this.settings.recordingFull === 'overwrite' && now - (this.roomCheckedAt || 0) > 5 * 60000) {
      this.roomCheckedAt = now;
      try { this.recordingRoom(); } catch (_) { /* checked again next time */ }
    }
    const jobs = this.getSchedule();
    for (const job of jobs) {
      const running = this.active.get(job.id);
      // A changed end (End later, or the timer's padding changed) reaches a recording already going.
      if (running && running.until !== job.recEnd && running.handle.setUntil) { running.handle.setUntil(job.recEnd); running.until = job.recEnd; }
      if (job.status === 'scheduled' && !this.active.has(job.id) && job.recStart <= now && now < job.recEnd) this.startJob(job);
      else if (job.status === 'scheduled' && job.recStart > now && job.recStart - now <= PRECHECK_MS) this.precheck(job);
    }
    // Stop recordings whose timer was removed or that lost their tuner to a higher-priority timer.
    const wanted = new Set(jobs.filter((j) => j.status === 'scheduled' || j.status === 'recording').map((j) => j.id));
    for (const jobId of this.active.keys()) if (!wanted.has(jobId)) this.stopJob(jobId);
    // One-time timers are done once their show is over.
    const activeRules = new Set([...this.active.values()].map((a) => a.ruleId));
    const expired = this.rules.filter((r) => r.type === 'once' && r.end + 30 * 60000 < now && !activeRules.has(r.id));
    if (expired.length) this.store.write('rules', this.rules.filter((r) => !expired.includes(r)));
  }

  // A few minutes before a timer starts, make sure its stream answers. If it doesn't, try the same
  // channel on the other plans/feeds and record from the first that works; if none does, say so
  // now (the recording still starts on time and keeps trying).
  precheck(job) {
    const checks = (this.prechecks ||= new Map());
    if (checks.has(job.id) || this.simulatedJob(job)) return;
    checks.set(job.id, { pending: true });
    for (const [id, c] of checks) if (c.at && Date.now() - c.at > 6 * 3600000) checks.delete(id);
    (async () => {
      let list;
      try { list = this.tuners.choices(job.viaChannelId || job.channelId); } catch (_) { list = []; }
      const errors = [];
      for (const ch of list) {
        const src = this.sources.find((s) => s.id === ch.sourceId);
        if (!ch.streamUrl || !src) continue;
        // A plan with no stream free is in use, which itself shows it works; don't take its stream.
        if (this.tuners.free(src) <= 0) { errors.push(`${ch.name}: in use, not checked`); continue; }
        const r = await probeStream(ch.streamUrl);
        if (r.ok) {
          if (errors.length) this.note(`${job.title}: stream check: ${errors.join('; ')}. Recording from ${ch.number} ${ch.name} (${src.name}) instead.`);
          checks.set(job.id, { at: Date.now(), channelId: ch.id, switched: errors.length ? errors.join('; ') : null });
          return;
        }
        errors.push(`${ch.number} ${ch.name} (${src.name}): ${r.error}`);
      }
      this.note(`${job.title}: warning, stream check failed a few minutes before the timer: ${errors.join('; ') || 'no stream for this channel'}. It will keep trying once it starts.`);
      checks.set(job.id, { at: Date.now(), channelId: null, failed: errors.join('; ') });
    })().catch((e) => checks.set(job.id, { at: Date.now(), channelId: null, failed: e.message }));
  }

  simulatedJob(job) {
    const src = this.sources.find((s) => s.id === job.sourceId);
    return !src || src.type === 'demo';
  }

  // Free space where recordings go, in bytes (null if unknown, like a share that isn't answering).
  recordingsFree() {
    if (this.storage.network && this.storage.reachable !== true) return null;
    try { const dir = this.storage.recordDir(); const st = fs.statfsSync(fs.existsSync(dir) ? dir : os.homedir()); return st.bavail * st.bsize; } catch (_) { return null; }
  }

  // Settings > Recording > When the disk is full. False: don't start a recording now.
  recordingRoom(title) {
    const mode = this.settings.recordingFull || 'off';
    const min = Math.max(1, +this.settings.recordingMinFreeGb || 10) * 1e9;
    let free = mode === 'off' ? null : this.recordingsFree();
    if (free == null || free >= min) { this.fullNoted = false; return true; }
    if (mode === 'stop') {
      if (!this.fullNoted) this.note(`disk full: ${title ? `${title} isn't` : 'new recordings aren\'t'} being recorded (less than ${Math.round(min / 1e9)} GB free; Settings > Recording)`);
      this.fullNoted = true;
      return false;
    }
    const active = new Set([...this.active.values()].map((a) => a.recId));
    const old = this.recordings.filter((r) => !r.saved && !active.has(r.id) && !['recording', 'importing'].includes(r.status))
      .sort((a, b) => (+!!b.watched - +!!a.watched) || a.start - b.start); // watched first, then the oldest
    for (const r of old) {
      if (free >= min) break;
      free += r.size || 0;
      this.note(`disk full: deleted ${r.title}${r.subtitle ? ` - ${r.subtitle}` : ''} (${fmtDay(r.start)}) to make room`);
      this.deleteRecording(r.id);
    }
    return true; // record anyway: better a recording than none, even if room is still short
  }

  startJob(job) {
    const src = this.sources.find((s) => s.id === job.sourceId);
    if (!this.channels.some((c) => c.id === job.channelId) || !src) return;
    if (!this.recordingRoom(job.title)) return; // tried again at the next tick, in case room is made
    // A plan for the stream: the one the stream check found working, else the one the schedule
    // picked if it can, else any with this channel free.
    const check = this.prechecks && this.prechecks.get(job.id);
    const preferred = check && check.channelId && this.channels.some((c) => c.id === check.channelId) ? check.channelId : null;
    let lease;
    try {
      lease = this.tuners.acquire(preferred || job.viaChannelId || job.channelId, 'rec', job.title);
    } catch (e) {
      if (!(this.busyNoted ||= new Set()).has(job.id)) {
        this.busyNoted.add(job.id);
        this.note(`${job.title}: waiting for a free plan: ${e.message}`);
        if (e.ask && e.ask.length && this.sharing) this.sharing.askToYield(e.ask, job.title);
      }
      return; // tried again at the next tick
    }
    const channel = lease.channel;
    const file = recordingPath(this.storage.recordDir(), job); // network storage, or this computer if it's not answering
    const rec = {
      id: newId(), jobId: job.id, ruleId: job.ruleId, channelId: job.channelId, channelNumber: job.channelNumber, channelName: job.channelName,
      title: job.title, subtitle: job.subtitle, desc: job.desc, season: job.season, episode: job.episode, categories: job.categories,
      episodeKey: job.episodeKey, start: job.start, end: job.end, recordedAt: Date.now(), file, size: 0, status: 'recording', error: null,
      position: 0, watched: false, simulated: (this.sources.find((x) => x.id === channel.sourceId) || src).type === 'demo',
    };
    this.store.write('recordings', [rec, ...this.recordings]);
    const handle = startRecording({
      url: channel.streamUrl, file, until: job.recEnd, simulated: rec.simulated, ffmpeg: findFfmpeg(this.settings),
      log: (m) => this.note(`${job.title}: ${m}`),
    });
    this.active.set(job.id, { handle, recId: rec.id, ruleId: job.ruleId, until: job.recEnd });
    const why = preferred && preferred === channel.id && check.switched ? "the usual feed didn't answer the stream check" : 'the usual plan was busy';
    this.note(`recording started: ${job.title} on ${channel.number} ${channel.name}${channel.id !== job.channelId ? ` (${(this.sources.find((x) => x.id === channel.sourceId) || {}).name}, ${why})` : ''}`);
    this.changed('recordings');
    handle.done.then((result) => {
      this.active.delete(job.id);
      this.tuners.release(lease.id);
      let size = 0;
      try { size = fs.statSync(file).size; } catch (_) {}
      this.patchRecording(rec.id, { status: result.status, error: result.error, size, finishedAt: Date.now() });
      this.note(`recording ${result.status}: ${job.title}${result.error ? ` (${result.error})` : ''}`);
      this.applyKeepLimit(job.ruleId);
      this.changed('recordings');
      if (size && !rec.simulated) this.queueCommercials(rec.id);
      if (size && !rec.simulated && this.captions) this.captions.add(rec.id); // read its captions out now, ready for watching
    });
  }

  // ---------- commercials ----------
  // Recordings are checked one at a time, at low priority, after they finish.
  queueCommercials(recId) {
    if (this.settings.commercialSkip === 'off') return;
    (this.comQueue ||= []).push(recId);
    if (!this.comBusy) this.nextCommercials();
  }

  async nextCommercials() {
    const id = (this.comQueue || []).shift();
    this.comBusy = !!id;
    if (!id) return;
    const rec = this.recordings.find((r) => r.id === id);
    const ffmpeg = findFfmpeg(this.settings);
    if (rec && ffmpeg && fs.existsSync(rec.file)) {
      try {
        const breaks = await commercials.analyze(rec.file, ffmpeg, (proc) => { this.comProc = proc; });
        if (this.recordings.some((r) => r.id === id)) this.patchRecording(id, { commercials: breaks });
        this.note(`commercials: ${breaks.length} break(s) found in ${rec.title}`);
      } catch (e) {
        this.note(`commercials: couldn't check ${rec.title}: ${e.message}`);
        if (this.recordings.some((r) => r.id === id)) this.patchRecording(id, { commercials: [] });
      }
    }
    this.nextCommercials();
  }

  stopJob(jobId) {
    const a = this.active.get(jobId);
    if (a) a.handle.stop();
  }

  // A rule with keep: N deletes the oldest recordings of that series beyond N.
  applyKeepLimit(ruleId) {
    const rule = this.rules.find((r) => r.id === ruleId);
    if (!rule || !rule.keep) return;
    const mine = this.recordings.filter((r) => r.ruleId === ruleId && r.status !== 'recording').sort((a, b) => b.start - a.start);
    for (const old of mine.slice(rule.keep)) if (!old.saved) this.deleteRecording(old.id); // saved ones stay
  }

  patchRecording(id, patch) {
    patch = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    this.store.write('recordings', this.recordings.map((r) => (r.id === id ? { ...r, ...patch } : r)));
    this.changed('recordings');
  }

  async deleteRecording(id) {
    const rec = this.recordings.find((r) => r.id === id);
    if (!rec) return;
    // Deleting a show that is still recording stops it (and keeps it from restarting).
    for (const [jobId, a] of this.active) {
      if (a.recId === id) { this.skipJob(jobId); await a.handle.done; }
    }
    if (rec.status === 'importing' || (rec.imported && rec.status === 'failed')) await this.importer.cancel(id); // a failed download has pieces saved
    try { fs.unlinkSync(rec.file); } catch (_) {}
    try { fs.rmdirSync(path.dirname(rec.file)); } catch (_) { /* folder not empty */ }
    if (this.captions) this.captions.remove(id);
    this.store.write('recordings', this.recordings.filter((r) => r.id !== id));
    this.changed('recordings');
  }

  getRecordings() {
    const live = new Map([...this.active.values()].map((a) => [a.recId, a.handle.bytes]));
    return this.recordings.map((r) => (live.has(r.id) ? { ...r, size: live.get(r.id) } : r));
  }

  status() {
    const ff = findFfmpeg(this.settings);
    const vlc = findVlc(this.settings);
    return {
      recordingNow: [...this.active.keys()].length,
      plans: this.tuners.overview(),
      ffmpeg: ff, vlc,
      // A share that isn't answering can take a long time to say so: don't ask it here.
      diskFree: (() => { if (this.storage.network && this.storage.reachable !== true) return null; try { const s = fs.statfsSync(fs.existsSync(this.settings.recordingsDir) ? this.settings.recordingsDir : os.homedir()); return s.bavail * s.bsize; } catch (_) { return null; } })(),
      storage: this.storage.status(),
      log: this.log.slice(0, 50),
    };
  }

  describeTypes() {
    return { sources: sources.describe(), guides: GUIDES.map(({ type, label, fields, needsSource }) => ({ type, label, fields, needsSource })) };
  }
}

// A channel number you give a channel ("" puts the provider's back): digits, maybe one dot (5.1).
function channelAlias(v) {
  const n = String(v ?? '').trim();
  if (n && !/^\d{1,5}(\.\d{1,3})?$/.test(n)) throw new Error('A channel number is digits, like 205 or 5.1.');
  return n.replace(/^0+(?=\d)/, '');
}
// Channels saved before numbers could be changed have only "number": that's the provider's.
function withAlias(c, alias) {
  const sourceNumber = c.sourceNumber ?? c.number;
  return { ...c, sourceNumber, alias, number: alias || sourceNumber };
}

module.exports = { DvrCore, episodeKey };
