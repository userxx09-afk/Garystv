// Home and work: two GarysTVs linked with sharing on (peers.js), using the same IPTV plans.
//   - Plans: every 30 seconds (and as soon as something starts or stops) each tells the other
//     which plans it's using and what it's about to record, so they never both use a
//     one-stream plan (tuners.js counts the other's streams; the scheduler its timers).
//     A recording that needs a plan someone is watching at the other place asks it to let go.
//   - Lists and channel choices (favorites lists; your numbers, hidden, pinned, guide listing):
//     whichever place changed them last, the other copies.
//   - Recordings: each lists the other's too, played through this GarysTV.
//   - Movies and shows (vod.js): favorites, Continue watching (where you stopped, and each show's
//     Up next) and watched episodes. These are merged item by item, newest change winning, so
//     watching at both places at once loses nothing: finish an episode at one and the next one
//     is Up next at the other.
// Timers stay with the place that set them (each records its own).
const crypto = require('crypto');
const { planKey } = require('./tuners');
const { hostsOf } = require('./services');
const { oneUpNext } = require('./vod');

const BEAT_MS = 30000;
const RECS_MS = 30000; // how long the other place's recordings list is kept before asking again
const CHOICES = ['alias', 'hidden', 'favorite', 'mapMode', 'guideId'];

// A channel or guide listing as both places know it: by plan (provider + login), not by this
// GarysTV's own ids for them.
const sha = (s) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 16);

class Sharing {
  constructor(core, peers) {
    this.core = core;
    this.peers = peers;
    this.recs = new Map(); // peer id -> { at, list }
    this.vodSeen = new Map(); // peer id -> its vodAt last merged here
    this.applying = false;
    core.on('tuners', () => this.soon());
    core.on('changed', (what) => {
      if (what === 'favlists' && !this.applying) { this.stamp('favlistsAt'); this.soon(); }
      if (what === 'rules') this.soon(); // what's about to record changed
    });
    core.on('choices', () => { if (!this.applying) { this.stamp('choicesAt'); this.soon(); } });
    // Progress is saved every few seconds while playing: tell the other place a few seconds after it settles.
    core.on('vod', () => {
      if (this.applying) return;
      this.stamp('vodAt');
      clearTimeout(this.vodTimer);
      this.vodTimer = setTimeout(() => this.beat(), 3000);
      this.vodTimer.unref();
    });
    if (!this.stamps.vodAt) this.stamp('vodAt'); // first start with this: the other place merges what's here
    this.timer = setInterval(() => this.beat(), BEAT_MS);
    this.timer.unref();
    setTimeout(() => this.beat(), 5000).unref();
  }

  get partners() { return this.peers.list.filter((p) => p.share); }
  get stamps() { return this.core.store.read('syncstamps', { favlistsAt: 0, choicesAt: 0 }); }
  stamp(k, at = Date.now()) { this.core.store.write('syncstamps', { ...this.stamps, [k]: at }); }

  // Just linked with sharing: this place's lists and choices go over to the other.
  linked() { this.stamp('favlistsAt'); this.stamp('choicesAt'); this.stamp('vodAt'); this.soon(); }

  soon() {
    clearTimeout(this.soonTimer);
    this.soonTimer = setTimeout(() => this.beat(), 500);
    this.soonTimer.unref();
  }

  stop() { clearInterval(this.timer); clearTimeout(this.soonTimer); clearTimeout(this.vodTimer); }

  // ---------- plans ----------
  // Timers here for the next week, by plan, for the other place's scheduler.
  reservations() {
    const src = new Map(this.core.sources.map((s) => [s.id, s]));
    return this.core.getSchedule().filter((j) => j.status === 'scheduled' || j.status === 'recording').map((j) => {
      const s = src.get(j.viaSourceId || j.sourceId);
      return s ? { plan: planKey(s), recStart: j.recStart, recEnd: j.recEnd, active: j.status === 'recording', title: j.title } : null;
    }).filter(Boolean);
  }

  // The other place's timers that this one makes way for: ones recording now, and (so that two
  // places don't both give way, or both not) all of them from the place with the lower id.
  reserved(sourceId) {
    const s = this.core.sources.find((x) => x.id === sourceId);
    if (!s) return [];
    const key = planKey(s);
    const me = this.peers.me.id;
    const out = [];
    for (const [id, r] of this.core.tuners.remote) {
      for (const j of r.jobs || []) if (j.plan === key && (j.active || id < me)) out.push({ recStart: j.recStart, recEnd: j.recEnd, remote: true });
    }
    return out;
  }

  async beat() {
    const body = { name: this.peers.me.name, uses: this.core.tuners.report(), jobs: this.reservations(), stamps: this.stamps };
    await Promise.all(this.partners.map(async (p) => {
      try {
        const them = await this.peers.call(p, 'POST', '/api/peer/beat', body);
        this.heard(p, them);
      } catch (_) { /* it's off or out of reach: its streams are forgotten after a minute and a half */ }
    }));
  }

  // From a beat (theirs, or the answer to ours): their streams, timers and what's newer there.
  heard(p, b) {
    const before = JSON.stringify((this.core.tuners.remote.get(p.id) || {}).jobs || []);
    this.core.tuners.remote.set(p.id, { at: Date.now(), name: b.name || p.name, uses: b.uses || [], jobs: b.jobs || [] });
    if (JSON.stringify(b.jobs || []) !== before) this.core.schedule = null; // re-plan with their timers
    const mine = this.stamps, theirs = b.stamps || {};
    if ((theirs.favlistsAt || 0) > (mine.favlistsAt || 0) || (theirs.choicesAt || 0) > (mine.choicesAt || 0)) {
      this.pull(p).catch((e) => this.core.note(`sharing with ${p.name}: ${e.message}`));
    }
    // Movies and shows: merged whenever they changed there since the last merge (and once after a start).
    if (theirs.vodAt && theirs.vodAt !== this.vodSeen.get(p.id) && !this.vodPulling) {
      this.vodPulling = true;
      this.pullVod(p).then(() => this.vodSeen.set(p.id, theirs.vodAt))
        .catch((e) => this.core.note(`sharing movies and shows with ${p.name}: ${e.message}`))
        .finally(() => { this.vodPulling = false; });
    }
  }

  // A beat from the other place. -> ours, in answer.
  receive(p, b) {
    if (b.name && b.name !== p.name) this.peers.save(this.peers.list.map((x) => (x.id === p.id ? { ...x, name: String(b.name).slice(0, 40) } : x)));
    this.heard(p, b);
    return { name: this.peers.me.name, uses: this.core.tuners.report(), jobs: this.reservations(), stamps: this.stamps };
  }

  // A recording here needs a plan someone is watching at the other place: ask them to stop.
  askToYield(ask, what) {
    for (const { peerId, plan } of ask) {
      const p = this.partners.find((x) => x.id === peerId);
      if (p) this.peers.call(p, 'POST', '/api/peer/yield', { plan, what }).catch(() => {});
    }
  }

  // The other place asks: stop watching on that plan here (a recording there needs it).
  yieldPlan(p, { plan, what }) {
    for (const u of [...this.core.tuners.uses.values()]) {
      const s = this.core.sources.find((x) => x.id === u.sourceId);
      if (u.kind !== 'rec' && s && planKey(s) === plan) this.core.tuners.bump(u, `Stopped so "${what}" could record at ${p.name}`);
    }
  }

  // The other place may have a different login to the same service: it gets each plan's service
  // (its server addresses, scrambled), and finds its own login to it.
  services() { return Object.fromEntries(this.core.sources.map((s) => [planKey(s), hostsOf(s).map(sha)]).filter(([, h]) => h.length)); }
  // plan -> the source id here: that plan's, or another login to the same service (one that's on first).
  planHere(services = {}) {
    const srcOf = new Map(this.core.sources.map((s) => [planKey(s), s.id]));
    return (plan) => {
      if (srcOf.has(plan)) return srcOf.get(plan);
      const hosts = Array.isArray(services[plan]) ? services[plan] : [];
      const mates = this.core.sources.filter((s) => hostsOf(s).some((h) => hosts.includes(sha(h))));
      return (mates.find((s) => s.enabled) || mates[0] || {}).id;
    };
  }

  // ---------- lists and channel choices ----------
  maps() {
    const keyOf = new Map(this.core.sources.map((s) => [s.id, planKey(s)]));
    const srcOf = new Map(this.core.sources.map((s) => [planKey(s), s.id]));
    const guideKey = (g) => sha(`${g.type}|${(g.config && g.config.url) || ''}|${g.sourceId ? keyOf.get(g.sourceId) || '' : ''}`);
    const gKeyOf = new Map(this.core.guides.map((g) => [g.id, guideKey(g)]));
    const gIdOf = new Map(this.core.guides.map((g) => [guideKey(g), g.id]));
    const split = (id, sep) => { const i = String(id).indexOf(sep); return i < 0 ? [id, ''] : [id.slice(0, i), id.slice(i + 1)]; };
    return {
      out: (cid) => { const [s, k] = split(cid, ':'); return keyOf.has(s) ? `${keyOf.get(s)}:${k}` : null; },
      in: (pid) => { const [s, k] = split(pid, ':'); return srcOf.has(s) ? `${srcOf.get(s)}:${k}` : null; },
      guideOut: (gid) => { const [g, k] = split(gid, '|'); return gKeyOf.has(g) ? `${gKeyOf.get(g)}|${k}` : null; },
      guideIn: (pid) => { const [g, k] = split(pid, '|'); return gIdOf.has(g) ? `${gIdOf.get(g)}|${k}` : null; },
    };
  }

  // What the other place copies: lists and every channel's choices, by plan.
  shared() {
    const m = this.maps();
    const choices = {};
    for (const c of this.core.channels) {
      const pid = m.out(c.id);
      if (!pid) continue;
      const manual = c.mapMode === 'manual' || c.mapMode === 'none';
      choices[pid] = [c.alias || '', c.hidden ? 1 : 0, c.favorite ? 1 : 0, manual ? c.mapMode : 'auto', manual && c.guideId ? m.guideOut(c.guideId) : null];
    }
    const favlists = this.core.favLists.map((l) => ({ ...l, channelIds: l.channelIds.map(m.out).filter(Boolean) }));
    return { stamps: this.stamps, favlists, choices, services: this.services() };
  }

  async pull(p) {
    const d = await this.peers.call(p, 'GET', '/api/peer/shared', null, 30000);
    const m = this.maps();
    const mine = this.stamps;
    this.applying = true;
    try {
      if ((d.stamps.favlistsAt || 0) > (mine.favlistsAt || 0)) {
        const here = this.planHere(d.services);
        const inn = (pid) => { const i = String(pid).indexOf(':'), src = here(String(pid).slice(0, i)); return src ? `${src}:${String(pid).slice(i + 1)}` : null; };
        this.core.store.write('favlists', d.favlists.map((l) => ({ ...l, channelIds: [...new Set(l.channelIds.map(inn).filter(Boolean))] })));
        this.stamp('favlistsAt', d.stamps.favlistsAt);
        this.core.changed('favlists');
        this.core.settleFavorites();
      }
      if ((d.stamps.choicesAt || 0) > (mine.choicesAt || 0)) {
        const byId = new Map();
        for (const [pid, v] of Object.entries(d.choices || {})) { const id = m.in(pid); if (id) byId.set(id, v); }
        let n = 0;
        this.core.store.write('channels', this.core.channels.map((c) => {
          const v = byId.get(c.id);
          if (!v) return c;
          const [alias, hidden, favorite, mapMode, guide] = v;
          const next = { ...c, alias, number: alias || (c.sourceNumber ?? c.number), sourceNumber: c.sourceNumber ?? c.number, hidden: !!hidden, favorite: !!favorite };
          if (mapMode !== 'auto') Object.assign(next, { mapMode, guideId: mapMode === 'none' ? null : (guide && m.guideIn(guide)) || c.guideId });
          if (CHOICES.some((k) => next[k] !== c[k])) n++;
          return next;
        }));
        this.stamp('choicesAt', d.stamps.choicesAt);
        if (n) { this.core.note(`copied ${n} channel change${n === 1 ? '' : 's'} from ${p.name}`); this.core.changed('channels'); }
      }
    } finally {
      this.applying = false;
    }
  }

  // ---------- movies and shows ----------
  // Their ids carry this GarysTV's provider id (m~<source>~..., e~, s~); between places it's the plan.
  vodMaps(services) {
    const keyOf = new Map(this.core.sources.map((s) => [s.id, planKey(s)]));
    const here = this.planHere(services);
    const swap = (to) => (id) => {
      const m = /^([mes])~([^~]+)~(.+)$/.exec(String(id || ''));
      const src = m && to(m[2]);
      return src ? `${m[1]}~${src}~${m[3]}` : null;
    };
    const key = (fn) => (k) => { const i = String(k).indexOf('|'); const id = i > 0 ? fn(k.slice(i + 1)) : null; return id ? `${k.slice(0, i)}|${id}` : null; };
    const out = swap((id) => keyOf.get(id));
    const inn = swap((plan) => { const id = here(plan); return id && this.core.services.home(id); });
    return { out, in: inn, keyOut: key(out), keyIn: key(inn) };
  }

  // What the other place merges: this place's movies and shows, by plan.
  sharedVod() {
    const vod = this.core.vod;
    const m = this.vodMaps();
    const each = (obj, fn) => Object.fromEntries(Object.entries(obj).map(([k, v]) => fn(k, v)).filter((x) => x && x[0]));
    return {
      progress: each(vod.progress, (id, v) => [m.out(id), { ...v, showId: v.showId ? m.out(v.showId) : null }]),
      favorites: each(vod.favorites, (id, v) => [m.out(id), v]),
      watched: each(vod.watched, (sid, w) => [m.out(sid), { eps: each(w.eps || {}, (ep, at) => [m.out(ep), at]) }]),
      gone: each(vod.gone, (k, at) => [m.keyOut(k), at]),
      services: this.services(),
    };
  }

  async pullVod(p) {
    const d = await this.peers.call(p, 'GET', '/api/peer/vod', null, 30000);
    this.mergeVod(d, p.name);
  }

  // Item by item: the newer of the two wins, and something taken off at either place stays off
  // unless it came back after that.
  mergeVod(d, from = 'the other place') {
    const vod = this.core.vod;
    const m = this.vodMaps(d.services);
    const gone = { ...vod.gone };
    for (const [k, at] of Object.entries(d.gone || {})) { const key = m.keyIn(k); if (key && !((gone[key] || 0) >= at)) gone[key] = at; }
    const off = (key, at) => (gone[key] || 0) >= (at || 0);

    let progress = { ...vod.progress };
    for (const [pid, v] of Object.entries(d.progress || {})) {
      const id = m.in(pid);
      if (!id || !v || off(`p|${id}`, v.at) || (progress[id] && progress[id].at >= v.at)) continue;
      progress[id] = { ...v, showId: v.showId ? m.in(v.showId) : null };
    }
    for (const id of Object.keys(progress)) if (off(`p|${id}`, progress[id].at)) delete progress[id];

    const favorites = { ...vod.favorites };
    for (const [pid, v] of Object.entries(d.favorites || {})) {
      const id = m.in(pid);
      if (!id || !v || off(`f|${id}`, v.at) || (favorites[id] && favorites[id].at >= v.at)) continue;
      favorites[id] = v;
    }
    for (const id of Object.keys(favorites)) if (off(`f|${id}`, favorites[id].at)) delete favorites[id];

    const watched = { ...vod.watched };
    for (const [psid, w] of Object.entries(d.watched || {})) {
      const sid = m.in(psid);
      if (!sid) continue;
      const mine = { eps: {}, ...(watched[sid] || {}) };
      const eps = { ...mine.eps };
      for (const [pep, at] of Object.entries((w && w.eps) || {})) { const ep = m.in(pep); if (ep && !off(`w|${ep}`, at) && !((eps[ep] || 0) >= at)) eps[ep] = at; }
      watched[sid] = { ...mine, eps };
    }
    for (const [sid, w] of Object.entries(watched)) {
      const eps = { ...(w.eps || {}) };
      for (const ep of Object.keys(eps)) if (off(`w|${ep}`, eps[ep])) delete eps[ep];
      const latest = Object.entries(eps).sort((a, b) => b[1] - a[1])[0];
      // The last one watched (Up next counts on from it) is whichever was watched most recently, at either place.
      const changed = JSON.stringify(eps) !== JSON.stringify(w.eps || {});
      watched[sid] = { ...w, eps, ...(changed ? { last: latest ? latest[0] : undefined, at: latest ? Math.max(w.at || 0, latest[1]) : w.at } : {}) };
      if (!watched[sid].last) delete watched[sid].last;
    }

    progress = oneUpNext(progress, watched);

    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const was = { progress: vod.progress, favorites: vod.favorites, watched: vod.watched };
    this.applying = true;
    try {
      vod.writeGone(gone);
      if (!same(progress, was.progress)) vod.writeProgress(progress);
      if (!same(favorites, was.favorites)) { this.core.store.write('vodfavs', favorites); this.core.emit('vod'); }
      if (!same(watched, was.watched)) vod.writeWatched(watched);
    } finally {
      this.applying = false;
    }
    const n = ['progress', 'favorites', 'watched'].filter((k) => !same({ progress, favorites, watched }[k], was[k]));
    if (n.length) {
      // Changed here by the merge: the other place may not have all of this yet.
      this.stamp('vodAt');
      // Where you stopped changes every few seconds while something plays there: not worth a line in the log.
      const told = n.filter((k) => k !== 'progress');
      if (told.length) this.core.note(`movies and shows: copied ${told.map((k) => ({ favorites: 'favorites', watched: 'watched episodes' }[k])).join(' and ')} from ${from}`);
      this.core.changed('vod');
    }
  }

  // ---------- recordings ----------
  // This place's recordings and the other's (ids "~<their id>~<recording id>", at: where).
  async withShared(local) {
    const lists = await Promise.all(this.partners.map(async (p) => {
      const cached = this.recs.get(p.id);
      if (cached && Date.now() - cached.at < RECS_MS) return cached.list;
      try {
        const list = (await this.peers.call(p, 'GET', '/api/recordings', null, 4000))
          .map(({ file, ...r }) => ({ ...r, id: `~${p.id}~${r.id}`, at: p.name }));
        this.recs.set(p.id, { at: Date.now(), list });
        return list;
      } catch (_) {
        return cached ? cached.list : [];
      }
    }));
    const theirs = lists.flat();
    return theirs.length ? [...local, ...theirs].sort((a, b) => (b.start || 0) - (a.start || 0)) : local;
  }

  forget(peerId) { this.recs.delete(peerId); }
}

// "~<peer id>~<recording id>": a recording at the other place.
function remoteRecording(id) {
  const m = /^~([a-f0-9]+)~(.+)$/.exec(String(id));
  return m ? { peerId: m[1], recId: m[2] } : null;
}

module.exports = { Sharing, remoteRecording };
