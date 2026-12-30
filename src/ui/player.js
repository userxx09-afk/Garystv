// Built-in player for live TV and recordings. Without ffmpeg we hand off to VLC
// if it is installed.
//
// Live TV plays from the engine's live buffer (the last 30 minutes of the channel,
// see core/timeshift.js) with hls.js, so it can pause, rewind (←), fast-forward (→)
// and jump back to live (L, or fast-forward to the end). Recordings are transcoded
// by the engine and played with mpegts.js; commercial breaks the engine found are
// skipped (or offered to skip, see Settings).
/* global mpegts, Hls, App, Xfinity */
const MAX_RETRIES = 6;
const LIVE_S = 8; // this close to the live edge counts as live
const VIEWER = Math.random().toString(36).slice(2); // tells the engine which buffer viewers are still here
// Does this screen show HEVC (H.265) itself, 8-bit and 10-bit? Then movies and shows in it come as they
// are, instead of the engine converting them. HEVC_FAILED: ones that wouldn't show, converted after all.
const PLAYS_HEVC = (() => {
  try { return ['hvc1.1.6.L120.B0', 'hvc1.2.4.L120.B0'].every((c) => MediaSource.isTypeSupported(`video/mp4; codecs="${c}"`)); } catch (_) { return false; }
})();
const HEVC_FAILED = new Set();
const serverBase = () => (window.GTV_SERVER || location.origin) + (MANAGING ? `/peer/${MANAGING.id}` : '');

// Playback health: what this TV sees while playing (stutters, how long video pieces take to
// download, dropped frames, errors), sent to the engine every 15 seconds. The engine adds what it saw
// of the channel's stream and says whether a stutter came from the channel itself, the GarysTV
// computer, the network to this TV, or the player (core/diagnostics.js; Settings > Status).
const Health = {
  s: null,
  hooked: false,

  device() {
    try { if (window.GTVAndroid && GTVAndroid.deviceName) return GTVAndroid.deviceName(); } catch (_) { /* older Fire TV app */ }
    const ua = navigator.userAgent;
    if (/Tizen/i.test(ua)) return 'Samsung TV';
    if (/\bAFT/.test(ua)) return 'Fire TV';
    return window.GTV_SERVER ? 'Browser' : 'This PC';
  },

  quality() {
    const v = $('#video');
    const q = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : null;
    return q ? { dropped: q.droppedVideoFrames || 0, frames: q.totalVideoFrames || 0 } : { dropped: 0, frames: 0 };
  },

  ahead() {
    const v = $('#video'), b = v.buffered;
    for (let i = 0; i < b.length; i++) if (b.start(i) <= v.currentTime + 0.1 && b.end(i) > v.currentTime) return b.end(i) - v.currentTime;
    return 0;
  },

  hook() {
    if (this.hooked) return;
    this.hooked = true;
    const v = $('#video');
    v.addEventListener('playing', () => {
      const s = this.s;
      if (!s) return;
      if (!s.playing) {
        s.playing = true; s.c.startupMs = Date.now() - s.started;
        // Two minutes in: did it play well? (What played well goes first in Movies, Shows and Search.)
        if (s.rate) s.goodTimer = setTimeout(() => { if (s === this.s) this.verdict(s.c.stalls > 4 || s.c.stallMs > 20000 ? 'choppy' : 'good'); }, 120000);
      }
      this.endStall();
    });
    v.addEventListener('seeking', () => { if (this.s) { this.s.seekAt = Date.now(); this.s.stallAt = 0; } });
    // A recording played to the end: ask whether to delete it, save it or keep it.
    v.addEventListener('ended', () => { if (this.kind === 'rec' && this.rec) this.finished(); });
    v.addEventListener('waiting', () => {
      const s = this.s;
      // Not a stutter: still starting, paused, or jumping (rewind, back to live).
      if (!s || !s.playing || v.paused || v.seeking || Date.now() - s.seekAt < 2000 || s.stallAt) return;
      s.stallAt = Date.now();
      s.stallBuf = this.ahead();
    });
    window.addEventListener('error', () => { if (this.s) this.s.c.appErrors++; });
    window.addEventListener('unhandledrejection', () => { if (this.s) this.s.c.appErrors++; });
  },

  endStall() {
    const s = this.s;
    if (!s || !s.stallAt) return;
    const ms = Date.now() - s.stallAt;
    s.stallAt = 0;
    if (ms < 300) return; // too short to see
    s.c.stalls++;
    s.c.stallMs += ms;
    s.lastStall = Date.now();
    if (s.stallBuf >= 1.5) s.c.stallsWithBuffer++; // video was waiting on the TV, yet it still froze
  },

  // How this viewing went, once, for the engine's ranking (core/stream-quality.js).
  verdict(outcome) {
    const s = this.s;
    if (!s || !s.rate || s.verdict) return;
    s.verdict = outcome;
    api.post('/api/streams/result', { id: s.id, showId: s.showId || '', outcome }).catch(() => {});
  },

  begin(kind, id, name, showId) {
    this.end();
    this.hook();
    this.s = { rate: kind === 'vod' || kind === 'live', showId, verdict: null, busy: false, sid: Math.random().toString(36).slice(2, 14) || 'x0000', kind, id, name, started: Date.now(), playing: false, seekAt: 0, stallAt: 0, stallBuf: 0, lastStall: 0, told: null, q0: this.quality(),
      c: { stalls: 0, stallMs: 0, stallsWithBuffer: 0, fragLoads: 0, slowFrags: 0, slowWaits: 0, fragErrors: 0, fragMissing: 0, fragTiming: 0, mediaErrors: 0, fatal: 0, kbpsMin: 0, appErrors: 0, startupMs: 0 } };
    this.s.timer = setInterval(() => this.send(false), 15000);
    // Not playing after 45 seconds (reconnects and all): it didn't play. Not when every plan was busy.
    const s = this.s;
    if (s.rate) s.failTimer = setTimeout(() => { if (s === this.s && !s.playing && !s.busy) this.verdict('failed'); }, 45000);
  },

  // hls.js (live TV): how long each 2-second piece took to download, and download errors.
  watchHls(hls) {
    const s = this.s;
    hls.on(Hls.Events.FRAG_LOADED, (ev, d) => {
      if (s !== this.s || !d.frag) return;
      const st = d.frag.stats || {}, ld = st.loading || {};
      // Split the time: waiting for the engine to answer (engine busy, stream restarting) vs the
      // download itself (the network to this TV). Only a slow download is the Wi-Fi's fault.
      const first = ld.first > ld.start ? ld.first : ld.start;
      const ms = ld.end - first;
      if (!(ld.end - ld.start > 0)) return;
      s.c.fragLoads++;
      s.c.fragTiming = 1;
      if (first - ld.start > 1000) s.c.slowWaits++;
      if (ms > d.frag.duration * 1000 * 0.8) s.c.slowFrags++; // most of its playing time spent just downloading
      const kbps = ((st.loaded || st.total || 0) * 8) / Math.max(ms, 1);
      if (kbps > 0 && (!s.c.kbpsMin || kbps < s.c.kbpsMin)) s.c.kbpsMin = Math.round(kbps);
    });
    hls.on(Hls.Events.ERROR, (ev, d) => {
      if (s !== this.s) return;
      if (d.response && d.response.code === 409) { s.busy = true; return; } // 409: every plan busy, not a playback problem
      if (/^(frag|level|manifest)(Load(Error|TimeOut)|ParsingError)$/.test(d.details)) {
        s.c.fragErrors++;
        // The engine answered (not found, error) or sent bad data: it was reached, so not the network.
        if ((d.response && d.response.code >= 400) || /ParsingError$/.test(d.details)) s.c.fragMissing++;
      }
      else if (d.type === Hls.ErrorTypes.MEDIA_ERROR && d.details !== 'bufferStalledError' && d.details !== 'bufferNudgeOnStall') s.c.mediaErrors++;
      if (d.fatal) s.c.fatal++;
    });
  },

  send(final) {
    const s = this.s;
    if (!s) return;
    if (final) this.endStall();
    const q = this.quality();
    const body = { sid: s.sid, device: this.device(), kind: s.kind, channelId: s.id, name: s.name, started: s.started, final, ...s.c,
      stalls: s.c.stalls + (s.stallAt ? 1 : 0), dropped: q.dropped - s.q0.dropped, frames: q.frames - s.q0.frames };
    api.post('/api/diag/playback', body).then((r) => {
      // Stuttering now: say once what's causing it, so it's clear whether it's GarysTV or the channel.
      if (final || s !== this.s || !r || r.level !== 'problem' || r.cause === s.told || Date.now() - s.lastStall > 30000 || Player.mode !== 'full') return;
      s.told = r.cause;
      Player.showOsd(`Choppy: ${r.headline}. More in Settings > Status.`);
    }).catch(() => {});
  },

  end() {
    if (!this.s) return;
    const s = this.s, long = Date.now() - s.started;
    clearInterval(s.timer); clearTimeout(s.failTimer); clearTimeout(s.goodTimer);
    // Given up on: waited 20s+ and it never started, or it stuttered a lot before two minutes.
    if (!s.playing && long > 20000 && !s.busy) this.verdict('failed');
    else if (s.playing && long > 60000 && s.c.stalls + (s.stallAt ? 1 : 0) > 4) this.verdict('choppy');
    if (this.s.playing) this.send(true);
    this.s = null;
  },
};

const Player = {
  mode: 'off', // off | full | pip
  kind: null, id: null, offset: 0, duration: 0, rec: null, channel: null, mp: null, hls: null,
  osdTimer: null, tickTimer: null, saveTimer: null, session: 0, retries: 0, passed: new Set(), prompted: null,
  cc: (() => { try { return localStorage.getItem('gtv.cc') === '1'; } catch (_) { return false; } })(), // captions on, on this TV
  ccTrack: null, // the track recordings' captions go in (one, reused: tracks can't be removed)

  // kind: live | rec (a recording) | vod (a movie or episode from the IPTV provider; item = { title,
  // subtitle, duration, poster, showId } from the Movies / Shows screens)
  // here: play a live channel in GarysTV even when Settings > Xfinity would send it to Xfinity.
  async play(kind, id, { offset = 0, item = null, here = false } = {}) {
    const st = App.state.status;
    if (kind === 'live' && !here && typeof Xfinity !== 'undefined') {
      const ch = App.state.channels.find((c) => c.id === id);
      if (Xfinity.wants(ch) && await Xfinity.tryChannel(ch)) {
        if (this.mode !== 'off') this.stop();
        App.lastChannel = id;
        try { localStorage.setItem('gtv.lastChannel', id); } catch (_) { /* private mode */ }
        App.noteRecent(id);
        return;
      }
    }
    if (!st.ffmpeg) { // the built-in player needs ffmpeg where GarysTV runs; VLC is the backup
      if (this.canVlc()) { this.openVlc(kind, id, item); return; }
      const tools = st.tools || {};
      const choices = tools.canInstall ? [{ label: tools.ffmpeg && tools.ffmpeg.busy ? 'Installing ffmpeg...' : 'Install ffmpeg now', value: 'install', cls: 'primary' }] : [];
      const where = window.GTV_SERVER ? 'on the computer running GarysTV' : 'on this PC';
      const how = tools.canInstall ? '' : st.platform === 'linux' ? '<br><br>On the home server: <b>sudo apt install ffmpeg</b>' : '';
      const v = await Modal.menu('ffmpeg needed', `<div class="s">The built-in player needs <b>ffmpeg</b> ${where}.${how}</div>`, [...choices, { label: 'OK', value: null }]);
      if (v === 'install') { try { await api.post('/api/tools/ffmpeg/install'); toast('Installing ffmpeg. It takes a minute or two.', 6000); } catch (e) { toast(e.message); } }
      return;
    }
    if (kind === 'live' || id !== this.id) { this.passed = new Set(); this.prompted = null; } // a seek within the same recording keeps these
    this.stopStream();
    this.kind = kind; this.id = id; this.offset = offset; this.retries = 0;
    this.stillT = -1; this.stillSince = Date.now(); // the frozen-movie watch (watchFreeze)
    this.rec = kind === 'rec' ? App.recordings.find((r) => r.id === id) : kind === 'vod' ? { ...item, id } : null;
    this.channel = kind === 'live' ? App.state.channels.find((c) => c.id === id) : null;
    if (kind === 'rec' && this.rec) this.duration = ((this.rec.finishedAt || Date.now()) - this.rec.recordedAt) / 1000;
    if (kind === 'vod') this.duration = this.rec.duration || 0; // 0: the provider didn't say
    if (this.channel) { App.lastChannel = id; try { localStorage.setItem('gtv.lastChannel', id); } catch (_) { /* private mode */ } App.noteRecent(id); }
    Health.begin(kind, id, this.channel ? [this.channel.number, this.channel.name].filter(Boolean).join(' ') : this.rec ? this.rec.title : id, (this.rec && this.rec.showId) || '');
    if (kind === 'live') this.playLive(id);
    else this.playRec(kind, id, offset);
    if (this.ccTrack) for (const c of [...(this.ccTrack.cues || [])]) this.ccTrack.removeCue(c);
    if (kind === 'rec' && this.cc) this.loadRecCaptions(id, offset, this.session);
    this.setMode('full');
    this.showOsd();
    clearInterval(this.tickTimer);
    this.tickTimer = setInterval(() => this.tick(), 500);
    clearInterval(this.saveTimer);
    if (this.rec) this.saveTimer = setInterval(() => this.savePosition(), 10000);
  },

  playLive(id) {
    const video = $('#video'), session = this.session;
    const url = `${serverBase()}/timeshift/${encodeURIComponent(id)}/live.m3u8?v=${VIEWER}`;
    if (!window.Hls || !Hls.isSupported()) { video.src = url; video.play().catch(() => {}); return; } // TVs that play HLS themselves
    // Start 6s behind live: a cushion so hiccups upstream don't freeze the picture. No catching up afterwards.
    const hls = this.hls = new Hls({ liveSyncDurationCount: 3, liveDurationInfinity: true, maxBufferLength: 20, backBufferLength: 60,
      manifestLoadingTimeOut: 25000, manifestLoadingMaxRetry: 3, levelLoadingMaxRetry: 8, fragLoadingMaxRetry: 8 });
    hls.on(Hls.Events.ERROR, (ev, d) => {
      if (session !== this.session) return;
      // Every plan with this channel is in use (or a recording took this one): say what's using it.
      if (d.response && d.response.code === 409) {
        hls.stopLoad();
        fetch(url).then((r) => r.json()).then((j) => {
          if (session !== this.session) return;
          this.showOsd(j.error);
          if (!this.offerXfinity(j.error)) toast(j.error, 8000);
        }).catch(() => {});
        return;
      }
      if (!d.fatal) return;
      if (d.type === Hls.ErrorTypes.MEDIA_ERROR) { hls.recoverMediaError(); return; }
      if (this.retries++ >= MAX_RETRIES) {
        this.showOsd('Could not play this channel. Check the tuner or stream, then try again.');
        this.offerXfinity('This channel isn\'t playing in GarysTV (the stream isn\'t answering).');
        return;
      }
      this.showOsd('Signal lost. Reconnecting...');
      setTimeout(() => { if (session !== this.session) return; if (/^manifest/.test(d.details)) hls.loadSource(url); else hls.startLoad(); }, 2000);
    });
    hls.on(Hls.Events.FRAG_LOADED, () => { this.retries = 0; });
    Health.watchHls(hls);
    hls.loadSource(url);
    hls.attachMedia(video);
    video.play().catch(() => {});
  },

  // GarysTV first (Settings > Xfinity): a ticked channel that won't play here can go to Xfinity.
  // Answers whether Xfinity was offered.
  offerXfinity(why) {
    const ch = this.channel, session = this.session;
    if (typeof Xfinity === 'undefined' || !ch || !Xfinity.carries(ch)) return false;
    Xfinity.offer(ch, why).then((opened) => { if (opened && session === this.session) { this.stop(); App.render(); } });
    return true;
  },

  playRec(kind, id, offset) {
    const video = $('#video'), session = this.session;
    this.hevc = kind === 'vod' && PLAYS_HEVC && !HEVC_FAILED.has(id);
    // Absolute URL: mpegts.js fetches from a worker, which can't resolve relative paths.
    this.mp = mpegts.createPlayer({ type: 'mpegts', isLive: true, url: `${serverBase()}/stream/${kind}/${encodeURIComponent(id)}?t=${Math.floor(offset)}&v=${VIEWER}${this.hevc ? '&hevc=1' : ''}` },
      { enableWorker: true, liveBufferLatencyChasing: false, lazyLoad: false, autoCleanupSourceBuffer: true });
    // The whole recording has arrived: once the picture reaches the end of it, it has finished.
    // A show's episode: the end can start the next one (Settings > Autoplay the next episode).
    if (kind === 'rec' || this.isEpisode()) this.mp.on(mpegts.Events.LOADING_COMPLETE, () => { if (session === this.session) this.watchEnd(session); });
    this.mp.on(mpegts.Events.ERROR, (type) => {
      if (session !== this.session) return;
      if (type === mpegts.ErrorTypes.MEDIA_ERROR && this.convertInstead()) return;
      if (kind === 'vod' && this.reconnectVod()) return;
      this.showOsd(kind === 'vod' ? 'Could not play this. The provider may be busy; try again in a moment.' : 'Could not play this recording.');
    });
    this.mp.attachMediaElement(video);
    this.mp.load();
    video.play().catch(() => {});
  },

  watchEnd(session) {
    const video = $('#video');
    let still = 0;
    const t = setInterval(() => {
      if (session !== this.session || !['rec', 'vod'].includes(this.kind)) return clearInterval(t);
      const b = video.buffered, end = b.length ? b.end(b.length - 1) : 0;
      still = !video.paused && end && video.currentTime >= end - 0.6 ? still + 1 : 0;
      if (!video.ended && still < 3) return;
      clearInterval(t);
      if (this.kind === 'rec') this.finished(); else this.episodeEnded();
    }, 500);
  },

  isEpisode() { return this.kind === 'vod' && /^e~/.test(String(this.id)) && !!(this.rec && this.rec.showId); },

  // A show's episode played to its end. With Settings > Autoplay the next episode ticked, the
  // next one (the show's Up next, after this one is marked watched) starts after a 10-second
  // countdown; OK plays it now, Back stops. Off: nothing changes.
  async episodeEnded() {
    const r = this.rec, id = this.id, session = this.session;
    if (!App.state.settings.autoplayNext || !this.isEpisode()) return;
    const pos = this.position();
    // The provider's stream stopped short (it does): not the end. The freeze watch picks it up again.
    if (this.duration ? pos < Math.min(this.duration * 0.9, this.duration - 60) : pos < 600) return;
    const len = Math.max(this.duration || 0, pos);
    // Watched: the engine marks it and works out the show's Up next.
    await api.put(`/api/vod/progress/${encodeURIComponent(id)}`, { position: len, duration: len, title: r.title, subtitle: r.subtitle, poster: r.poster, showId: r.showId }).catch(() => {});
    const show = await api.get(`/api/vod/show/${encodeURIComponent(r.showId)}`).catch(() => null);
    if (session !== this.session) return; // they moved on meanwhile
    const ep = show && show.next && show.seasons.flatMap((x) => x.episodes).find((e) => e.id === show.next);
    this.stop();
    App.render();
    if (!ep) { toast(show ? `That was the last episode of ${show.name || r.title} out so far.` : 'Could not find the next episode. The provider may be busy.', 6000); return; }
    const label = `S${ep.season} E${ep.episode}${ep.title && !/^episode \d+$/i.test(ep.title) ? ` · ${ep.title}` : ''}`;
    const item = { title: show.name || r.title, subtitle: label, duration: ep.duration, poster: show.poster || r.poster, showId: r.showId };
    let left = 10;
    const ask = Modal.menu('Up next', `<div class="s">${esc(label)}</div><div class="s">Starts in <b id="upNextIn">${left}</b> seconds</div>`,
      [{ label: '▶ Play now', value: 'play', cls: 'primary' }, { label: '■ Stop', value: null }]);
    const box = Modal.top();
    const tick = setInterval(() => {
      left -= 1;
      const el = $('#upNextIn');
      if (el) el.textContent = left;
      if (left <= 0) { clearInterval(tick); if (Modal.stack.includes(box)) box.close('play'); }
    }, 1000);
    const v = await ask;
    clearInterval(tick);
    if (v === 'play') this.play('vod', ep.id, { item });
  },

  stopStream() {
    this.session++; // anything still pending for the old stream (reconnects) is now ignored
    Health.end();
    if (this.hls) { try { this.hls.destroy(); } catch (_) {} this.hls = null; }
    if (this.mp) {
      try { this.mp.pause(); this.mp.unload(); this.mp.detachMediaElement(); this.mp.destroy(); } catch (_) {}
      this.mp = null;
    }
    const video = $('#video');
    if (video.getAttribute('src')) { video.removeAttribute('src'); video.load(); }
    if (this.kind === 'live' && this.id) api.post('/api/timeshift/release', { channelId: this.id, viewer: VIEWER }).catch(() => {});
  },

  stop() {
    if (this.mode === 'off') return;
    if (this.rec) this.savePosition();
    clearInterval(this.saveTimer);
    clearInterval(this.tickTimer);
    this.stopStream();
    this.setMode('off');
    this.kind = this.id = this.rec = this.channel = null;
  },

  async finished() {
    const r = App.recordings.find((x) => x.id === this.rec.id) || this.rec;
    if (r.status === 'recording' || this.endAsked === r.id) return; // still coming in: nothing to ask yet
    this.endAsked = r.id;
    this.stop();
    App.render();
    const label = `${r.title}${r.subtitle ? ` - ${r.subtitle}` : ''}`;
    const choices = [{ label: '🗑  Delete it', value: 'delete', cls: 'danger' }];
    if (!r.at && !r.saved) choices.push({ label: '★  Save it (never deleted automatically)', value: 'save' });
    choices.push({ label: r.saved ? 'Keep it (saved ★)' : 'Keep it', value: 'keep', cls: 'primary' }, { label: '⟲  Watch again', value: 'again' });
    const v = await Modal.menu('Finished', `<div class="s">${esc(label)}</div>`, choices);
    this.endAsked = null;
    try {
      if (v === 'delete' && await Modal.confirm('Delete recording?', `${label} will be permanently deleted.`, 'Delete')) {
        await api.del(`/api/recordings/${r.id}`);
        toast('Recording deleted');
      } else if (v === 'save') {
        await api.put(`/api/recordings/${r.id}`, { saved: true });
        toast('Saved: this recording won\'t be deleted automatically');
      } else if (v === 'again') this.play('rec', r.id);
    } catch (e) { toast(e.message); }
  },

  togglePause() {
    const v = $('#video');
    if (v.paused) v.play().catch(() => {}); else v.pause();
    this.showOsd(v.paused ? (this.channel ? 'Paused. The channel keeps recording in the background.' : 'Paused') : '');
  },

  // ---------- live buffer ----------
  // { start, edge } of what can be watched, in video time; edge is "live".
  liveRange() {
    const v = $('#video'), s = v.seekable;
    if (!s.length) return null;
    const edge = this.hls && this.hls.liveSyncPosition != null ? this.hls.liveSyncPosition : s.end(s.length - 1);
    return { start: s.start(0), edge: Math.max(edge, s.start(0)) };
  },
  behind() {
    const r = this.liveRange();
    return r ? Math.max(0, r.edge - $('#video').currentTime) : 0;
  },
  seekLive(delta) {
    const r = this.liveRange(), v = $('#video');
    if (!r) return;
    const to = Math.max(r.start + 1, Math.min(r.edge, v.currentTime + delta));
    if (delta > 0 && to >= r.edge - 1) { this.goLive(); return; }
    v.currentTime = to;
    this.showOsd(delta < 0 && to <= r.start + 1 ? `This is as far back as the live buffer goes.${this.startOverChoice() ? ' Hold OK > Start over for the beginning of the show.' : ''}` : '');
  },
  // ⟲ Start over: the show on now (or the one being watched in the buffer), from its beginning.
  // In order: the live buffer if it reaches back that far, a recording of it, the provider's
  // archive (catch-up). ch, p: a channel and show from the guide instead of what's playing.
  startOverChoice(ch = this.channel, p = null) {
    if (!ch) return null;
    ch = (App.state.channels || []).find((c) => c.id === ch.id) || ch; // a guide row: the channel itself has archiveDays
    const watchingIt = this.channel && this.channel.id === ch.id && this.mode !== 'off';
    p = p || (watchingIt ? this.currentProgram(Date.now() - this.behind() * 1000) : null);
    const now = Date.now();
    if (!p || p.filler || p.start > now - 30000) return null;
    const r = watchingIt ? this.liveRange() : null;
    if (r) {
      const at = r.edge - (now - p.start) / 1000 + 6; // the player sits ~6s behind live
      if (at >= r.start - 10) return { how: 'buffer', p, at: Math.max(r.start + 1, at) };
    }
    const rec = (App.recordings || []).find((x) => x.channelId === ch.id && x.start === p.start && ['recording', 'complete', 'partial'].includes(x.status));
    if (rec) return { how: 'rec', p, rec };
    if (ch.archiveDays && p.start > now - ch.archiveDays * 86400000) return { how: 'catchup', p, ch };
    return null;
  },

  startOver(ch = this.channel, p = null) {
    const c = this.startOverChoice(ch, p);
    if (!c) {
      const r = this.channel && this.liveRange();
      this.showOsd(r ? 'Can\'t start over: this channel has no recording or catch-up of this show, and the live buffer starts after it began.' : 'Can\'t start over this show.');
      return;
    }
    if (c.how === 'buffer') {
      const v = $('#video');
      v.currentTime = c.at;
      v.play().catch(() => {});
      if (this.mode === 'pip') this.full();
      this.showOsd(`From the start: ${c.p.title}`);
    } else if (c.how === 'rec') {
      this.play('rec', c.rec.id, { offset: Math.max(0, (c.p.start - c.rec.recordedAt) / 1000) });
    } else {
      const key = c.ch.id.slice(c.ch.sourceId.length + 1);
      const end = c.p.end;
      this.play('vod', `c~${c.ch.sourceId}~${key}~${c.p.start}-${end}`, {
        item: { title: c.p.title, subtitle: `${c.ch.number} ${c.ch.name} · from the start`, duration: (Math.min(end, Date.now()) - c.p.start) / 1000, liveChannelId: c.ch.id, catchup: true },
      });
    }
  },

  // ---------- closed captions ----------
  // Live TV: the captions come inside the video and hls.js makes a text track of them.
  // Recordings: the engine reads them out into WebVTT (core/captions.js), added as cues here.
  captionTracks() { return [...$('#video').textTracks].filter((t) => t.kind === 'captions' || t.kind === 'subtitles'); },
  applyCaptions() {
    const tracks = this.captionTracks();
    // Only one showing: the first that has captions (CC1), or the recording's own.
    const pick = this.kind === 'live' ? tracks.find((t) => t !== this.ccTrack) : this.ccTrack;
    for (const t of tracks) {
      const want = this.cc && t === pick ? 'showing' : 'disabled';
      if (t.mode !== want) t.mode = want;
    }
  },
  toggleCaptions() {
    this.cc = !this.cc;
    try { localStorage.setItem('gtv.cc', this.cc ? '1' : '0'); } catch (_) { /* private mode */ }
    if (this.cc && this.kind === 'rec' && this.rec) this.loadRecCaptions(this.rec.id, this.offset, this.session);
    this.applyCaptions();
    const none = this.cc && this.kind === 'live' && !this.captionTracks().some((t) => t !== this.ccTrack);
    this.showOsd(!this.cc ? 'Captions off' : none ? 'Captions on. This channel hasn\'t sent any yet (not every channel has them).' : 'Captions on');
  },
  async loadRecCaptions(id, offset, session) {
    const v = $('#video');
    if (!this.ccTrack) this.ccTrack = v.addTextTrack('captions', 'English', 'en');
    const track = this.ccTrack;
    for (const c of [...(track.cues || [])]) track.removeCue(c);
    if (String(id).startsWith('~')) return; // a recording at the other place: none here
    try {
      const res = await fetch(server(`/captions/rec/${encodeURIComponent(id)}`));
      if (session !== this.session) return;
      if (res.status === 202) { if (this.cc) this.showOsd('Captions for this recording are still being read from it. Try again in a few minutes.'); return; }
      const cues = parseVtt(await res.text());
      if (session !== this.session) return;
      if (!cues.length && this.cc) this.showOsd('This recording has no captions.');
      for (const c of cues) {
        const start = c.start - offset, end = c.end - offset;
        if (end > 0) try { track.addCue(new VTTCue(Math.max(0, start), end, c.text)); } catch (_) { /* odd cue */ }
      }
      this.applyCaptions();
    } catch (_) { /* no captions this time */ }
  },

  goLive() {
    const r = this.liveRange(), v = $('#video');
    if (!r) return;
    v.currentTime = r.edge;
    v.play().catch(() => {});
    this.showOsd('Live');
  },

  // ---------- recordings ----------
  position() { return this.offset + ($('#video').currentTime || 0); },

  savePosition() {
    if (!this.rec) return;
    const pos = this.position();
    if (this.kind === 'vod') {
      const r = this.rec;
      if (r.catchup) return; // Start over from the provider's archive: not a movie to resume
      api.put(`/api/vod/progress/${encodeURIComponent(r.id)}`, { position: pos, duration: this.duration, title: r.title, subtitle: r.subtitle, poster: r.poster, showId: r.showId }).catch(() => {});
      return;
    }
    const watched = this.duration > 0 && pos / this.duration > 0.9;
    api.put(`/api/recordings/${this.rec.id}`, { position: pos, watched: watched || this.rec.watched }).catch(() => {});
  },

  // Movies and shows: the provider's server sometimes stops sending, and the picture froze for good
  // (once for 5 minutes). Picture stuck while playing for 12s (25s before it first starts): pick up
  // again from the same spot, up to MAX_RETRIES times in a row.
  watchFreeze(v) {
    const t = v.currentTime || 0;
    if (this.hevcStuck(v, t) && this.convertInstead()) return;
    if (v.paused || v.seeking || t !== this.stillT) {
      if (t - this.stillT > 0 && t > 120) this.retries = 0; // playing fine again for a while
      this.stillT = t; this.stillSince = Date.now();
      return;
    }
    if (Date.now() - this.stillSince > (t > 0 ? 12000 : 25000)) this.reconnectVod();
  },
  // HEVC sent as it is, but no picture: the player gave up on it, sound plays with no frames, or plenty
  // has arrived and it still won't move. (Nothing arriving is the provider pausing: reconnectVod.)
  hevcStuck(v, t) {
    if (!this.hevc) return false;
    if (v.error) return true;
    if (v.paused || v.seeking) return false;
    if (t > 5 && v.getVideoPlaybackQuality && v.videoWidth === 0) return true;
    return t === this.stillT && Date.now() - this.stillSince > 8000 && Health.ahead() > 5;
  },
  // -> whether it starts this movie or episode again from the same spot, converted by the engine.
  convertInstead() {
    if (this.kind !== 'vod' || !this.rec || !this.hevc) return false;
    HEVC_FAILED.add(this.id);
    this.play('vod', this.id, { offset: this.position(), item: this.rec });
    this.showOsd('This TV can\'t show this one as it is. Converting it...');
    return true;
  },
  // -> whether it reconnects (false once it has tried MAX_RETRIES times in a row).
  reconnectVod() {
    if (this.kind !== 'vod' || !this.rec || this.retries >= MAX_RETRIES) return false;
    if (this.duration && this.position() > this.duration - 10) return false; // it reached the end
    const tries = this.retries + 1;
    this.play('vod', this.id, { offset: this.position(), item: this.rec });
    this.retries = tries;
    this.showOsd('The provider paused. Picking up where it stopped...');
    return true;
  },

  seek(delta) { if (this.rec) this.seekTo(this.position() + delta); },
  seekTo(to) { this.play(this.kind, this.rec.id, { offset: Math.max(0, this.duration ? Math.min(this.duration - 5, to) : to), item: this.rec }); },

  // The commercial break playback is in, if any.
  breakNow() {
    const rec = this.rec && (App.recordings.find((r) => r.id === this.rec.id) || this.rec); // breaks may have been found since we started
    const pos = this.position();
    return ((rec && rec.commercials) || []).find((b) => pos >= b.start - 0.5 && pos < b.end - 1) || null;
  },
  skipBreak(b) {
    this.passed.add(b.start);
    this.seekTo(b.end);
    setTimeout(() => this.showOsd(`Skipped a ${fmt.clock(b.end - b.start)} commercial break. Press ← to go back.`), 300);
  },

  // Twice a second: keep the live picture inside the buffer; skip or offer to skip commercials.
  tick() {
    if (this.mode === 'off') return;
    const v = $('#video');
    this.applyCaptions();
    if (this.kind === 'live') {
      const r = this.liveRange();
      if (r && v.currentTime < r.start + 0.5 && r.edge - r.start > 5) v.currentTime = r.start + 3; // paused so long the oldest part was dropped
      if (!$('#osd').classList.contains('hide')) this.paintBar();
      return;
    }
    if (this.kind === 'vod') this.watchFreeze(v);
    const b = this.breakNow();
    const how = App.state.settings.commercialSkip || 'auto';
    if (!b || how === 'off' || v.paused) return;
    if (how === 'auto' && !this.passed.has(b.start)) this.skipBreak(b);
    else if (how === 'button' && this.prompted !== b.start) { this.prompted = b.start; this.showOsd(`Commercial break (${fmt.clock(b.end - b.start)}). Press OK to skip it.`); }
  },

  setMode(mode) {
    this.mode = mode;
    if (mode !== 'full') MotionPopup.hide();
    const scr = $('#screen');
    scr.className = mode === 'off' ? '' : mode;
    scr.style.cssText = '';
    if (mode === 'pip') {
      this.placePip();
      // Some TV web views keep the picture where it was until the video is redrawn.
      const v = $('#video');
      requestAnimationFrame(() => { v.style.visibility = 'hidden'; requestAnimationFrame(() => { v.style.visibility = ''; }); });
    }
  },

  // OK, Back or G while watching live: the guide, on this channel, with it still playing in the
  // corner above. The corner picture or Full screen there brings it back; Back again goes Home.
  toGuide() {
    const id = this.channel.id;
    this.setMode('pip');
    GuideView.inBar = false;
    GuideView.setList(GuideView.listId, id);
    if (GuideView.rows[GuideView.row] && GuideView.rows[GuideView.row].id === id) GuideView.t = Date.now();
    App.go('guide');
  },
  full() { this.setMode('full'); this.showOsd(); },

  placePip() {
    const box = $('.preview');
    if (!box || this.mode !== 'pip') return;
    const r = box.getBoundingClientRect();
    Object.assign($('#screen').style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
  },

  currentProgram(at = Date.now()) {
    if (!this.channel) return null;
    const row = (App.guideRows || []).find((r) => r.id === this.channel.id);
    return row && row.programs.find((p) => p.start <= at && at < p.end);
  },

  showOsd(msg) {
    if (this.mode === 'pip') { if (msg) toast(msg); GuideView.paintWatch(); return; } // the corner has no room for it
    const osd = $('#osd');
    let title = '', sub = '';
    if (this.rec) {
      title = this.rec.title;
      sub = [fmt.se(this.rec), this.rec.subtitle].filter(Boolean).join('  ·  ');
    } else if (this.channel) {
      const p = this.currentProgram(Date.now() - this.behind() * 1000); // what was on at the moment you're watching
      title = p ? p.title : this.channel.name;
      sub = `${this.channel.number} ${this.channel.name}${p && p.subtitle ? `  ·  ${p.subtitle}` : ''}`;
    }
    const keys = this.rec ? '← back 10s · → skip 30s · Space pause · Esc stop' : (window.GTV_SERVER ? '← back 10s · → ahead 30s · ↑↓ channel · OK channel # · hold OK for options · BACK stop' : '← back 10s · → ahead 30s · L live · ↑↓ channel · G guide · R record · Esc stop');
    // With a mouse or touch the picture covers the top bar, so these are the way out too.
    const out = [['guide', this.rec ? '‹ My Recordings' : '▦ Guide'], ['menu', '☰ Menu'], ['stop', '■ Stop']];
    const btns = this.rec
      ? [['back', '⏪ 10s'], ['pause', '⏯'], ['fwd', '30s ⏩'], ...(this.breakNow() ? [['skip', 'Skip commercial ⏭']] : []), ...out]
      : [['back', '⏪ 10s'], ['pause', '⏯'], ['fwd', '30s ⏩'], ['live', 'Go Live ⏭'], ['pad', '🔢 Channel #'], ...out];
    const rec = this.recording() ? '<span class="rec-badge">● REC</span>' : '';
    osd.innerHTML = `<div class="t">${rec}<span id="osdTag"></span>${esc(title)}</div><div class="s">${esc(sub)}</div>
      <div class="bar" id="osdBar"></div><div class="row"><span id="osdL"></span><span>${keys}</span><span id="osdR"></span></div>
      <div class="osd-btns">${btns.map(([a, l]) => `<span class="osd-btn" data-a="${a}">${l}</span>`).join('')}</div>
      ${msg ? `<div class="msg">${esc(msg)}</div>` : ''}`;
    $$('.osd-btn', osd).forEach((b) => { b.onclick = (e) => { e.stopPropagation(); this.act(b.dataset.a); }; });
    this.paintBar();
    osd.classList.remove('hide');
    clearTimeout(this.osdTimer);
    const hide = () => { if ($('#video').paused) this.osdTimer = setTimeout(hide, 1000); else osd.classList.add('hide'); }; // stays up while paused
    this.osdTimer = setTimeout(hide, msg ? 8000 : 4000);
  },
  osdMessage(m) { this.showOsd(m); },

  // The progress bar: the recording (with its commercial breaks), or the live buffer up to "now".
  paintBar() {
    const bar = $('#osdBar'), L = $('#osdL'), R = $('#osdR'), tag = $('#osdTag');
    if (!bar) return;
    const v = $('#video');
    if (this.rec) {
      const pos = this.position(), d = this.duration || 1;
      const rec = App.recordings.find((r) => r.id === this.rec.id) || this.rec;
      const ads = (rec.commercials || []).map((b) => `<b class="ad" style="left:${(b.start / d) * 100}%;width:${((b.end - b.start) / d) * 100}%"></b>`).join('');
      bar.innerHTML = `<i style="width:${Math.min(100, (pos / d) * 100)}%"></i>${ads}`;
      L.textContent = fmt.clock(pos); R.textContent = this.duration ? fmt.clock(this.duration) : '';
      return;
    }
    const r = this.liveRange();
    if (!r) { bar.innerHTML = ''; L.textContent = R.textContent = ''; tag.innerHTML = ''; return; }
    const span = Math.max(1, r.edge - r.start), behind = this.behind(), live = behind < LIVE_S;
    bar.innerHTML = `<i style="width:${Math.min(100, ((v.currentTime - r.start) / span) * 100)}%"></i>`;
    L.textContent = `Buffer from ${fmt.time(Date.now() - span * 1000)}`;
    R.textContent = live ? 'LIVE' : `−${fmt.clock(behind)}`;
    tag.innerHTML = live ? '<span class="live-badge">LIVE</span>' : `<span class="behind-badge">⏪ ${fmt.clock(behind)} behind</span>`;
  },

  // On-screen buttons and keys share these.
  act(a) {
    if (a === 'pause') this.togglePause();
    else if (a === 'back') { if (this.rec) this.seek(-10); else this.seekLive(-10); }
    else if (a === 'fwd') { if (this.rec) this.seek(30); else this.seekLive(30); }
    else if (a === 'live') this.goLive();
    else if (a === 'pad') this.pad();
    else if (a === 'skip') { const b = this.breakNow(); if (b) this.skipBreak(b); }
    else if (a === 'guide') { if (this.channel && !this.rec) this.toGuide(); else { this.stop(); App.go('dvr'); } }
    else if (a === 'menu') App.menu();
    else if (a === 'stop') { this.stop(); App.render(); }
  },

  // This channel's recording in progress, if any.
  recording() {
    return this.channel && (App.recordings || []).find((r) => r.status === 'recording' && r.channelId === this.channel.id);
  },

  // R / red button while watching: record now, DISH-style.
  async recordMenu() {
    const ch = this.channel, p = this.currentProgram(), now = Date.now();
    const active = this.recording();
    const choices = [];
    const prev = App.previousChannel();
    if (prev) choices.push({ label: `↩ Previous channel: ${prev.number} ${prev.name}`, value: 'prev', cls: 'primary' });
    if (active) choices.push({ label: `■ Stop recording "${active.title}"`, value: 'stop', cls: 'danger' });
    if (p && !p.filler && !(active && active.title === p.title)) choices.push({ label: `● This show: ${p.title} (until ${fmt.time(p.end)})`, value: 'show' });
    for (const [min, label] of [[30, '30 minutes'], [60, '1 hour'], [120, '2 hours'], [180, '3 hours']]) choices.push({ label: `● Record now for ${label}`, value: min });
    choices.push({ label: '● Record now until I stop it (up to 4 hours)', value: 240 });
    choices.push({ label: 'Cancel', value: null });
    const v = await Modal.menu(`Record ${ch.number} ${ch.name}`, active ? `<div class="s">Recording now: ${esc(active.title)}</div>` : '', choices);
    try {
      if (v === 'stop') await this.stopRecording(active);
      else if (v === 'show') {
        await App.recordOnce(ch, p);
        this.showOsd(`Recording ${p.title}`);
      } else if (typeof v === 'number') {
        // Starts now and ends exactly when chosen: no early/late padding.
        const title = p && !p.filler ? p.title : ch.name;
        await api.post('/api/rules', { type: 'once', channelId: ch.id, start: now, end: now + v * 60000, title, prePad: 0, postPad: 0, categories: [] });
        await App.loadAll();
        this.showOsd(v === 240 ? 'Recording until you stop it. Press R again to stop.' : `Recording for the next ${v < 60 ? `${v} minutes` : `${v / 60} hour${v > 60 ? 's' : ''}`}`);
      }
    } catch (e) { toast(e.message); }
  },

  async stopRecording(active) {
    const rule = App.state.rules.find((r) => r.id === active.ruleId);
    if (rule && rule.type === 'once') await api.del(`/api/rules/${rule.id}`);
    else await api.post('/api/jobs/skip', { id: active.jobId });
    await App.loadAll();
    this.showOsd('Recording stopped. It is saved in My Recordings.');
  },

  // Hold OK (TV remote) / menu key while watching live: what you can do from here. Record now is
  // first, so hold OK then OK starts recording straight away: the rest of this show when the guide
  // knows it, else until stopped.
  async optionsMenu() {
    const ch = this.channel, p = this.currentProgram(), active = this.recording();
    const choices = [];
    const prev = App.previousChannel();
    if (prev) choices.push({ label: `↩ Previous channel: ${prev.number} ${prev.name}`, value: 'prev', cls: 'primary' });
    if (active) choices.push({ label: `■ Stop recording "${active.title}"`, value: 'stop', cls: 'danger' });
    else choices.push({ label: p && !p.filler ? `● Record now: ${p.title} (until ${fmt.time(p.end)})` : '● Record now (until I stop it)', value: 'record' });
    choices.push({ label: '● More ways to record...', value: 'recordMenu' });
    if (this.behind() >= LIVE_S) choices.push({ label: '⏩ Back to live', value: 'live' });
    const over = this.startOverChoice();
    if (over) choices.push({ label: `⟲ Start over: ${over.p.title}`, value: 'over' });
    choices.push({ label: $('#video').paused ? '▶ Play' : '❚❚ Pause', value: 'pause' });
    const favs = App.channelFavItems(ch);
    favs.forEach((f, i) => choices.push({ label: f.label, value: `fav${i}` }));
    const num = App.numberItem(ch, async (n) => { ch.number = n; await App.loadAll(); this.showOsd(`${n} ${ch.name}`); });
    if (num.length) choices.push({ label: num[0].label, value: 'num' });
    const gl = App.guideItem(ch);
    if (gl.length) choices.push({ label: gl[0].label, value: 'guideListing' });
    choices.push({ label: this.cc ? '㏄ Captions: on (turn off)' : '㏄ Captions: off (turn on)', value: 'cc' });
    choices.push({ label: '▦ Multiview: watch up to 4 channels', value: 'multi' });
    choices.push({ label: '🔢 Go to a channel number', value: 'pad' });
    if (App.recentChannelList().length > 1) choices.push({ label: '🕘 Recent channels...', value: 'recent' });
    choices.push({ label: '▦ Guide', value: 'guide' });
    choices.push({ label: '■ Stop watching', value: 'stopWatching' });
    if (this.canVlc()) choices.push({ label: '▶ Play in VLC instead', value: 'vlc' });
    if (typeof Xfinity !== 'undefined' && Xfinity.carries(ch)) choices.push({ label: '▶ Watch in Xfinity instead', value: 'xfinity' });
    choices.push({ label: '⌂ Home', value: 'home' });
    choices.push({ label: 'Cancel', value: null });
    const v = await Modal.menu(`${ch.number} ${ch.name}`, p && !p.filler ? `<div class="s">${esc(p.title)} · until ${fmt.time(p.end)}</div>` : '', choices);
    try {
      if (v === 'record') {
        if (p && !p.filler) { await App.recordOnce(ch, p); this.showOsd(`Recording ${p.title}`); }
        else {
          const now = Date.now();
          await api.post('/api/rules', { type: 'once', channelId: ch.id, start: now, end: now + 240 * 60000, title: ch.name, prePad: 0, postPad: 0, categories: [] });
          await App.loadAll();
          this.showOsd('Recording until you stop it. Hold OK to stop.');
        }
      } else if (v === 'prev') this.previousChannel();
      else if (v === 'recent') await this.recentMenu();
      else if (v === 'stop') await this.stopRecording(active);
      else if (v === 'recordMenu') this.recordMenu();
      else if (v === 'live') this.goLive();
      else if (v === 'over') this.startOver();
      else if (v === 'multi') Multiview.start(ch.id);
      else if (v === 'cc') this.toggleCaptions();
      else if (v === 'pause') this.togglePause();
      else if (v === 'guide') this.toGuide();
      else if (v === 'stopWatching') { this.stop(); App.render(); }
      else if (v === 'home') App.home();
      else if (v === 'pad') this.pad();
      else if (v === 'num') await num[0].run();
      else if (v === 'guideListing') await gl[0].run();
      else if (typeof v === 'string' && v.startsWith('fav')) await favs[+v.slice(3)].run();
      else if (v === 'vlc') this.openVlc('live', ch.id);
      else if (v === 'xfinity' && await Xfinity.tryChannel(ch, true)) { this.stop(); App.render(); }
    } catch (e) { toast(e.message); }
  },

  // Type a channel number to change to it (OK while watching live brings this up).
  async pad(first) {
    const c = await App.channelPad(first, 'Change channel');
    if (c && (!this.channel || c.id !== this.channel.id)) this.play('live', c.id);
  },

  // VLC as the backup player: the VLC app on a Fire TV or Android phone (the video comes from
  // GarysTV's /direct/ address), or VLC on the PC that runs GarysTV.
  // Not while managing the other location: VLC would open on that location's computer, out of sight.
  // (Fire TV / Android VLC still works: it plays here, through this GarysTV.)
  canVlc() {
    if (window.GTVAndroid && GTVAndroid.openVlc) return true;
    return !window.GTV_SERVER && !MANAGING && !!App.state.status.vlc;
  },
  async openVlc(kind, id, item) {
    const title = (item && item.title) || (kind === 'live' && (App.state.channels.find((c) => c.id === id) || {}).name) || (App.recordings.find((r) => r.id === id) || {}).title || 'GarysTV';
    if (this.mode !== 'off') this.stop();
    try {
      if (window.GTVAndroid && GTVAndroid.openVlc) {
        GTVAndroid.openVlc(server(`/direct/${kind}/${encodeURIComponent(id)}`), title);
      } else if (MANAGING) {
        toast(`VLC would open on the computer at ${MANAGING.name}. Go back to this GarysTV to use VLC here.`);
      } else {
        await api.post('/api/external-play', { kind, id });
        toast('Opening in VLC...');
      }
    } catch (e) { toast(e.message); }
  },

  // Hold OK / menu key while watching a recording, movie or episode.
  async playbackMenu() {
    const r = this.rec || {};
    const choices = [{ label: $('#video').paused ? '▶ Play' : '❚❚ Pause', value: 'pause', cls: 'primary' }];
    const liveCh = r.liveChannelId || (this.kind === 'rec' && r.status === 'recording' ? r.channelId : null);
    if (liveCh) choices.push({ label: '⏩ Back to live TV', value: 'backLive' });
    if (this.position() > 30) choices.push({ label: '⟲ Start over', value: 'over' });
    choices.push({ label: '↺ Back 5 minutes', value: 'back5' });
    if (this.kind === 'rec') choices.push({ label: this.cc ? '㏄ Captions: on (turn off)' : '㏄ Captions: off (turn on)', value: 'cc' });
    if (this.canVlc()) choices.push({ label: '▶ Play in VLC instead', value: 'vlc' });
    choices.push({ label: '■ Stop watching', value: 'stop' }, { label: '⌂ Home', value: 'home' }, { label: 'Cancel', value: null });
    const v = await Modal.menu(r.title || 'Playing', r.subtitle ? `<div class="s">${esc(r.subtitle)}</div>` : '', choices);
    if (v === 'pause') this.togglePause();
    if (v === 'over') this.seekTo(this.kind === 'rec' && r.start && r.recordedAt < r.start ? (r.start - r.recordedAt) / 1000 : 0);
    if (v === 'backLive') this.play('live', liveCh);
    if (v === 'back5') this.seek(-300);
    if (v === 'cc') this.toggleCaptions();
    if (v === 'stop') { this.stop(); App.render(); }
    if (v === 'home') App.home();
    if (v === 'vlc') this.openVlc(this.kind, this.id, this.rec);
  },

  // The channel watched before this one (the remote's PREV CH / LAST button, or hold OK).
  previousChannel() {
    const prev = App.previousChannel();
    if (!prev) { this.showOsd('No previous channel yet'); return; }
    this.play('live', prev.id);
  },

  async recentMenu() {
    const list = App.recentChannelList().filter((c) => !this.channel || c.id !== this.channel.id);
    if (!list.length) { this.showOsd('No recent channels yet'); return; }
    const v = await Modal.menu('Recent channels', '', [...list.map((c) => ({ label: `${c.number} ${c.name}`, value: c.id })), { label: 'Cancel', value: null }]);
    if (v) this.play('live', v);
  },

  surf(delta) {
    const rows = App.guideRows || [];
    if (!rows.length || !this.channel) return;
    const i = rows.findIndex((r) => r.id === this.channel.id);
    const next = rows[(i + delta + rows.length) % rows.length];
    this.play('live', next.id);
  },

  // Keys while full screen. Returns true if handled.
  onKey(e) {
    if (this.mode !== 'full' || Modal.top()) return false; // a menu over the video gets the keys
    const k = e.key;
    if (this.channel && (k === 'Escape' || k === 'Backspace' || k === 'Enter')) { this.toGuide(); return true; }
    if ((k === 'Escape' || k === 'Backspace') && this.rec && this.rec.liveChannelId) { this.play('live', this.rec.liveChannelId); return true; } // Start over: Back is live again
    if (k === 'Escape' || k === 'Backspace') { this.stop(); App.render(); return true; }
    if (k === ' ' || k === 'MediaPlayPause') { this.togglePause(); return true; }
    if (k === 'ArrowLeft') { this.act('back'); return true; }
    if (k === 'ArrowRight') { this.act('fwd'); return true; }
    if (this.channel && ['l', 'L', 'End'].includes(k)) { this.goLive(); return true; }
    if (this.rec && k === 'Enter' && this.breakNow()) { this.act('skip'); return true; }
    if (this.channel && k === 'ArrowUp') { this.surf(-1); return true; }
    if (this.channel && k === 'ArrowDown') { this.surf(1); return true; }
    if (this.channel && k === 'ChannelUp') { this.surf(1); return true; }
    if (this.channel && k === 'ChannelDown') { this.surf(-1); return true; }
    if (k === 'PreviousChannel' || (this.channel && (k === 'p' || k === 'P'))) { this.previousChannel(); return true; }
    if (this.channel && (/^[0-9.]$/.test(k) || k === '#')) { this.pad(k === '#' ? '' : k); return true; }
    if (k === 'c' || k === 'C' || k === 'Caption') { this.toggleCaptions(); return true; }
    if (this.channel && (k === 'g' || k === 'G')) { this.toGuide(); return true; }
    if (this.channel && (k === 'r' || k === 'R')) { this.recordMenu(); return true; }
    if (k === 'ContextMenu' || k === 'm' || k === 'M') { if (this.channel) this.optionsMenu(); else this.playbackMenu(); return true; }
    this.showOsd();
    return ['Enter', 'i', 'I'].includes(k);
  },
};

// Arlo camera motion (Settings > Arlo, core/arlo.js): while live TV or a recording is playing full
// screen, the camera's clip shows muted in the lower-left corner for 10 seconds, then goes. It's
// only a picture over the video: the TV keeps playing and the remote keeps controlling it.
// Arlo cameras take ~10s to send their first picture. That happens out of sight (the box is laid
// out but invisible, so the picture still loads), and the pop-up appears with live video once
// the first picture is in; the 10 seconds start then. No picture within WAIT_MS: nothing shows.
const MotionPopup = {
  SHOW_MS: 10000, WAIT_MS: 25000, // no picture by then: give up
  timer: null, waitTimer: null, poll: null,

  show(m) {
    if (Player.mode !== 'full' || !['live', 'rec'].includes(Player.kind)) return;
    this.hide();
    const box = $('#motion'), img = $('img', box);
    $('.cam', box).innerHTML = `<b>${esc(m.camera)}</b> <span>Motion · ${fmt.time(m.time || Date.now())}</span>`;
    box.classList.add('pending');
    box.classList.remove('hide');
    img.onerror = () => this.hide();
    img.src = server(m.view);
    // A picture has arrived when the image has a size (load events are unreliable for a picture stream).
    this.poll = setInterval(() => {
      if (!img.naturalWidth) return;
      clearInterval(this.poll); this.poll = null;
      clearTimeout(this.waitTimer);
      box.classList.remove('pending');
      this.timer = setTimeout(() => this.hide(), this.SHOW_MS);
    }, 200);
    this.waitTimer = setTimeout(() => this.hide(), this.WAIT_MS);
  },

  hide() {
    clearTimeout(this.timer); clearTimeout(this.waitTimer); clearInterval(this.poll);
    this.timer = this.waitTimer = this.poll = null;
    const box = $('#motion');
    if (!box || box.classList.contains('hide')) return;
    box.classList.add('hide');
    const img = $('img', box);
    img.onerror = null;
    img.removeAttribute('src'); // ends the picture stream (and ffmpeg on the engine)
  },
};

window.addEventListener('resize', () => Player.placePip());
// Moving the mouse over the picture brings up the controls.
document.addEventListener('DOMContentLoaded', () => $('#screen').addEventListener('mousemove', () => {
  if (Player.mode === 'full' && $('#osd').classList.contains('hide')) Player.showOsd();
}));
// Clicking the picture in the guide's corner: full screen again.
document.addEventListener('DOMContentLoaded', () => $('#screen').addEventListener('click', () => { if (Player.mode === 'pip') Player.full(); else if (Player.mode === 'full') Player.showOsd(); }));

// WebVTT text -> [{ start, end, text }] in seconds (just what the captions files hold).
function parseVtt(text) {
  const t = (h) => { const p = h.split(':').map(Number); return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1]; };
  const out = [];
  for (const block of String(text || '').replace(/\r/g, '').split(/\n\n+/)) {
    const lines = block.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const m = /([\d:.]+)\s*-->\s*([\d:.]+)/.exec(lines[i]);
    const body = lines.slice(i + 1).join('\n').trim();
    if (m && body) out.push({ start: t(m[1]), end: t(m[2]), text: body });
  }
  return out;
}
