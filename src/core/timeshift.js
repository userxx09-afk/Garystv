// Live TV pause & rewind. While you watch a channel, the engine keeps the last
// 30 minutes (Settings) of it on disk as an HLS playlist of 2-second pieces. The
// player plays from that, so it can pause, rewind, fast-forward and jump to live.
// If the stream drops, ffmpeg is restarted and the buffer carries on. If it keeps dropping, or the
// picture freezes, it carries on from a backup feed showing the same thing (backup-feed.js).
const fs = require('fs');
const path = require('path');
const { spawnPiped } = require('./ac4');

const SEG_S = 2;
const MB_PER_MIN = 45; // about 6 Mbit/s: converted video is capped there, internet channels are usually under it
const SPARE_MB = 1500; // never fill the disk: leave this much free
const GRACE_MS = 5000; // after the last viewer leaves (channel change, stop)
const STALE_MS = 60000; // a viewer that stopped asking for the playlist is gone (closed app, TV off)
// A real failure, not a brief stall: the stream dropped this many times in this long (ffmpeg has
// already tried reconnecting by itself each time), or no new video for FROZEN_MS.
const DROPS = 3;
const DROPS_MS = 3 * 60000;
const FROZEN_MS = 20000;
// Or it keeps coming in slower than real time (the picture keeps stalling): less than SLOW_RATIO of
// real time's worth of video in SLOW_WINDOWS windows of SLOW_WINDOW_MS in a row, after a start-up grace.
const SLOW_RATIO = 0.8;
const SLOW_WINDOW_MS = 30000;
const SLOW_WINDOWS = 3;
const SLOW_GRACE_MS = 20000;

class Timeshift {
  // ffmpeg(): path to ffmpeg; input(channelId, session): Promise<ffmpeg input + video options>; dir(): buffer folder; minutes(): wanted length
  // claim(channelId, onBump): a plan for the stream (tuners.js; throws when none is free); unclaim(lease)
  // health: playback health (diagnostics.js), told how well each channel's stream keeps up
  // backup(channelId, skip): a feed showing the same thing as channelId now, or null; switched(channelId, from, to, cause): told when it's used
  // refused(session, ffmpegError): whether the provider turned the login away (tuners.js marks it); otherLogin(channelId, fromSourceId, skip): the same channel on another plan
  // silent(channelId): the channel plays without sound (input() marked its args .silent) and there's no backup with sound
  constructor({ ffmpeg, input, dir, minutes, note = () => {}, claim = () => null, unclaim = () => {}, health = null, backup = () => null, switched = () => {}, silent = () => {}, refused = () => false, otherLogin = () => null }) {
    Object.assign(this, { ffmpeg, input, dir, minutes, note, claim, unclaim, health, backup, switched, silent, refused, otherLogin });
    this.sessions = new Map();
    this.timer = setInterval(() => this.reap(), GRACE_MS);
    try { fs.rmSync(this.dir(), { recursive: true, force: true }); } catch (_) { /* leftovers from a crash */ }
  }

  // Starts (or joins) the buffer for a channel; resolves once the first piece of video exists.
  async open(channelId, viewer) {
    // This viewer was on another channel: they changed channel. Let go of the old one now rather
    // than after the grace period, so a plan that allows one stream at a time is free for this one.
    // (The player's own "release" can arrive after this request, so it can't be relied on.)
    if (viewer) {
      for (const [id, o] of [...this.sessions]) {
        if (id === channelId || !o.viewers.delete(viewer)) continue;
        if (!o.viewers.size) this.stop(id);
      }
    }
    let s = this.sessions.get(channelId);
    if (!s) {
      let lease;
      try {
        lease = this.claim(channelId, () => this.stop(channelId));
      } catch (e) {
        // Still busy: a buffer nobody is watching any more (waiting out its grace period) gives way.
        if (e.status !== 409 || !this.stopIdle()) throw e;
        lease = this.claim(channelId, () => this.stop(channelId));
      }
      s = this.start(channelId, lease);
    }
    s.viewers.set(viewer || 'anon', Date.now());
    await s.ready;
    return s;
  }

  start(channelId, lease = null) {
    const root = this.dir();
    const dir = path.join(root, `ch-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`);
    fs.mkdirSync(dir, { recursive: true });
    const s = { channelId, dir, proc: null, viewers: new Map(), stopped: false, fails: 0, minutes: this.fitMinutes(root), startedAt: Date.now(), lease,
      drops: [], tried: new Set([channelId]) };
    this.sessions.set(channelId, s);
    s.ready = new Promise((resolve, reject) => {
      let t0 = Date.now();
      const check = () => {
        if (s.stopped) return reject(new Error(s.error || 'Stopped'));
        if (this.playlist(s).includes('#EXTINF')) return resolve();
        if (Date.now() - t0 > 20000) {
          if (this.switchFeed(s, 'no video')) { t0 = Date.now(); return setTimeout(check, 200); } // a dead feed: try its backup
          s.error = s.error || 'No video from this channel'; this.stop(channelId); return reject(new Error(s.error));
        }
        setTimeout(check, 200);
      };
      check();
    });
    s.ready.catch(() => {});
    this.run(s, false);
    return s;
  }

  async run(s, resume) {
    let args;
    try { args = await this.input(s.channelId, s); } catch (e) { s.error = e.message; if (this.health) this.health.bufferExited(s.channelId, e.message); return this.stop(s.channelId); }
    if (s.stopped) return;
    // ATSC 3.0 antenna channels send AC-4 sound, which ffmpeg can't decode, so they'd play silent.
    // When an internet feed of the same station or network is showing the same thing, use it instead.
    if (args.silent) {
      if (this.switchFeed(s, 'has no sound (AC-4)', 'sound')) return;
      if (!s.silentTold) { s.silentTold = true; this.silent(s.channelId); }
    }
    if (this.health) this.health.bufferStarted(s.channelId, args);
    const flags = `delete_segments+independent_segments+omit_endlist${resume ? '+append_list+discont_start' : ''}`;
    // -progress: how much video has been written, so playback health can tell when the stream falls behind.
    // aresample=async=1: the channel's ad breaks leave tiny gaps and overlaps in the audio. Filled
    // and trimmed here, the audio reaches the player seamless; left in, the Windows app's player
    // once went robotic until the channel was changed (2026-11-15, 407 Made In Hollywood).
    // args.pre: ATSC 3.0 sound goes through ffmpeg-ac4 first (ac4.js); a helper that keeps failing is reported by args.pre.failed.
    const proc = spawnPiped(this.ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', ...args, '-af', 'aresample=async=1', '-c:a', 'aac', '-ac', '2', '-b:a', '160k',
      '-f', 'hls', '-hls_time', String(SEG_S), '-hls_list_size', String(Math.round((s.minutes * 60) / SEG_S)), '-hls_flags', flags,
      '-hls_segment_filename', path.join(s.dir, 'seg%06d.ts'), path.join(s.dir, 'live.m3u8')], args.pre || null, { onHelperFailed: (e, how) => args.pre && args.pre.failed && args.pre.failed(e, how) });
    s.proc = proc;
    let err = '';
    const began = Date.now();
    const slow = { began, at: 0, out: 0, windows: 0 }; // how this run keeps up with real time (tooSlow)
    s.lastVideo = began;
    // Frozen: connected, but no new video (ffmpeg would wait for ever). Once it had been playing, a real failure.
    const watch = setInterval(() => {
      if (s.stopped || s.proc !== proc || Date.now() - s.lastVideo < FROZEN_MS) return;
      clearInterval(watch);
      if (!this.playlist(s).includes('#EXTINF')) return; // still starting: the 20s start check handles that
      if (this.switchFeed(s, 'picture froze')) return;
      s.lastVideo = Date.now();
      proc.kill('SIGKILL'); // start this feed again
    }, 2000);
    proc.stderr.on('data', (d) => { err = (err + d).slice(-1000); });
    let progress = '';
    proc.stdout.on('data', (d) => {
      progress = (progress + d).slice(-4000);
      const lines = progress.split('\n');
      progress = lines.pop();
      for (const l of lines) {
        const m = /^out_time_us=(\d+)/.exec(l);
        if (m && +m[1] !== s.lastOut) { s.lastOut = +m[1]; s.lastVideo = Date.now(); }
        if (m && this.health && !s.stopped) this.health.progress(s.channelId, +m[1]);
        if (m && s.proc === proc && this.tooSlow(slow, +m[1]) && this.switchFeed(s, 'kept falling behind real time')) return;
      }
    });
    proc.on('close', () => {
      clearInterval(watch);
      if (s.stopped) return;
      if (s.proc !== proc) return; // replaced by a backup feed (switchFeed)
      if (this.health) this.health.bufferExited(s.channelId, err.trim().split('\n').pop());
      // The provider turned the login away (most often busy on another app or device): straight to
      // the same channel on another login, rather than asking the busy one again and again.
      if (this.refused(s, err) && this.switchLogin(s, err)) return;
      // Dropped again and again: carry on from a backup feed, if one is showing the same thing.
      const now = Date.now();
      s.drops = [...s.drops.filter((t) => now - t < DROPS_MS), now];
      if (s.drops.length >= DROPS && this.switchFeed(s, `dropped ${s.drops.length} times`)) return;
      // The source dropped: carry on in the same buffer. Give up only if it keeps failing straight away.
      s.fails = Date.now() - began > 30000 ? 0 : s.fails + 1;
      if (err) s.error = err.trim().split('\n').pop();
      if (s.fails > 8) { this.note(`live buffer: gave up on ${s.channelId}: ${s.error || 'stream ended'}`); return this.stop(s.channelId); }
      setTimeout(() => !s.stopped && this.run(s, this.playlist(s).includes('#EXTINF')), Math.min(s.fails, 5) * 1000);
    });
  }

  // Whether a run has kept coming in slower than real time for long enough to call it a failing feed.
  // slow: the run's tracker; outUs: ffmpeg's out_time_us. Counts windows, and starts over after it says yes.
  tooSlow(slow, outUs, now = Date.now()) {
    if (now - slow.began < SLOW_GRACE_MS) return false;
    if (!slow.at) { Object.assign(slow, { at: now, out: outUs }); return false; }
    if (now - slow.at < SLOW_WINDOW_MS) return false;
    const ratio = (outUs - slow.out) / 1000 / (now - slow.at);
    slow.windows = ratio < SLOW_RATIO ? slow.windows + 1 : 0;
    Object.assign(slow, { at: now, out: outUs });
    if (slow.windows < SLOW_WINDOWS) return false;
    slow.windows = 0;
    return true;
  }

  // Moves a buffer to a backup feed of its channel (same show, per the guide). -> whether it did.
  // The viewer keeps watching "their" channel: the buffer carries on with a break in between.
  // cause: 'picture' (the feed failed) or 'sound' (it has no sound we can play), for the TV's message.
  // The login was refused: the same channel on another login, if a plan has it. -> whether it moved.
  switchLogin(s, err) {
    if (s.stopped) return false;
    const from = s.lease && s.lease.channel ? s.lease.channel : null;
    const pick = from && this.otherLogin(s.channelId, from.sourceId, [...s.tried]);
    if (!pick) return false;
    const code = (/(?:Server returned|HTTP error) (\d{3}[^\n]*)/i.exec(err) || [])[1];
    return this.switchFeed(s, `login refused${code ? ` (${code.trim()})` : ''}`, 'login', pick);
  }

  switchFeed(s, why, cause = 'picture', chosen = null) {
    if (s.stopped) return false;
    const from = s.lease && s.lease.channel ? s.lease.channel.id : s.channelId;
    const pick = chosen || this.backup(s.channelId, [...s.tried, from]);
    if (!pick) return false;
    s.tried.add(pick.id);
    // A one-stream plan: let go of the failing feed before asking for the backup.
    const old = s.lease;
    if (old) this.unclaim(old);
    let lease;
    try { lease = this.claim(pick.id, () => this.stop(s.channelId)); } catch (e) {
      try { s.lease = old ? this.claim(from, () => this.stop(s.channelId)) : null; } catch (_) { s.lease = null; }
      this.note(`live buffer: no backup for ${s.channelId}: ${e.message}`);
      return false;
    }
    s.lease = lease || { channel: pick };
    s.feed = pick.id;
    s.drops = []; s.fails = 0;
    this.note(`live buffer: ${from} ${why}; switched to ${cause === 'login' ? 'the same channel on another login' : 'backup'} ${pick.id}`);
    this.switched(s.channelId, from, pick.id, cause);
    const proc = s.proc;
    s.proc = null; // its close event is ignored
    if (proc) proc.kill('SIGKILL');
    setTimeout(() => !s.stopped && this.run(s, this.playlist(s).includes('#EXTINF')), 500);
    return true;
  }

  // As many minutes as asked for, but only as many as the disk has room for.
  fitMinutes(root) {
    let free = Infinity;
    try { const st = fs.statfsSync(root); free = (st.bavail * st.bsize) / 1e6; } catch (_) { /* unknown: assume room */ }
    return Math.max(2, Math.min(this.minutes(), Math.floor((free - SPARE_MB) / MB_PER_MIN)));
  }

  playlist(s) {
    try { return fs.readFileSync(path.join(s.dir, 'live.m3u8'), 'utf8'); } catch (_) { return ''; }
  }

  touch(channelId, viewer) {
    const s = this.sessions.get(channelId);
    if (s) s.viewers.set(viewer || 'anon', Date.now());
  }

  release(channelId, viewer) {
    const s = this.sessions.get(channelId);
    if (!s) return;
    s.viewers.delete(viewer || 'anon');
    if (!s.viewers.size) s.emptySince = Date.now();
  }

  // A piece of a channel's buffer, or null. Only names ffmpeg itself writes are served.
  file(channelId, name) {
    const s = this.sessions.get(channelId);
    if (!s || !/^(live\.m3u8|seg\d+\.ts)$/.test(name)) return null;
    return path.join(s.dir, name);
  }

  reap() {
    const now = Date.now();
    for (const [id, s] of this.sessions) {
      for (const [v, seen] of s.viewers) if (now - seen > STALE_MS) s.viewers.delete(v);
      if (s.viewers.size) { s.emptySince = null; continue; }
      s.emptySince = s.emptySince || now;
      if (now - s.emptySince >= GRACE_MS) this.stop(id);
    }
  }

  stop(channelId) {
    const s = this.sessions.get(channelId);
    if (!s) return;
    s.stopped = true;
    this.sessions.delete(channelId);
    if (this.health) this.health.bufferStopped(channelId);
    if (s.lease) this.unclaim(s.lease);
    if (s.proc) {
      const proc = s.proc;
      proc.kill();
      // The provider counts the stream until ffmpeg's connection closes; don't let a stuck ffmpeg hold it.
      setTimeout(() => { if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL'); }, 1500).unref();
    }
    setTimeout(() => fs.rm(s.dir, { recursive: true, force: true }, () => {}), 1000); // after ffmpeg lets go of the files
  }

  // A viewer has moved on to something else (Start over plays the provider's archive): their
  // buffers let go now, so a plan that allows one stream at a time is free. -> how many stopped.
  leave(viewer) {
    let n = 0;
    for (const [id, s] of [...this.sessions]) {
      if (!s.viewers.delete(viewer || 'anon')) continue;
      if (!s.viewers.size) { this.stop(id); n++; }
    }
    return n;
  }

  // Stops every buffer with no one watching. -> how many were stopped.
  stopIdle() {
    let n = 0;
    for (const [id, s] of [...this.sessions]) if (!s.viewers.size) { this.stop(id); n++; }
    return n;
  }

  stopAll() {
    clearInterval(this.timer);
    for (const id of [...this.sessions.keys()]) this.stop(id);
  }
}

module.exports = { Timeshift };
