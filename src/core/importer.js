// Adding your own videos to My Recordings: a DVD in this computer's drive, a video file on
// this computer (or a folder of them), or one sent from a browser (My Recordings >
// Add a video or DVD). Each is converted to one standard file (H.264 video, AAC stereo sound,
// MP4) in the recordings folder, one at a time, at low priority, and listed like a recording.
//
// Downloads: a movie, an episode or a show from the IPTV provider's archive (Download in
// Movies, Shows or the Guide) is saved the same way, so it can be watched later without the
// provider. It only uses a stream when one is free on its plan, and gives it up to anyone who
// wants to watch (tuners.js); then it carries on once the plan is free. It's saved in short pieces
// (<file>.part/, see Pieces), put together at the end, so after a pause, a restart or a failure
// Resume carries on from the last whole piece. When the disk is nearly full it stops, keeps what it
// has and waits for room. Deleting it stops it and throws away what was saved so far.
//
// DVDs: the main title is the largest set of VTS_nn_1..n.VOB files in VIDEO_TS. Home-made and
// other unprotected discs work; copy-protected (CSS) discs aren't supported.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { findFfmpeg } = require('./tools');
const { RECONNECT } = require('./hls');

const WAIT_MS = 60000; // a download waiting for a free stream (or disk room) looks again this often
const CUT_MS = 5000; // one the provider cut off partway carries on after this long
const PIECE_SECS = 30; // a download is saved in pieces about this long
const TS_SHIFT = 10; // seconds added to the pieces' times, so none is ever below zero
const KEEP_FREE = 1e9; // a download stops when the disk has less than this left, and waits for twice as much
const FULL = /No space left on device|ENOSPC|disk full|not enough space/i;
const rm = (f) => { try { fs.rmSync(f, { recursive: true, force: true }); } catch (_) { /* in use: tried again later */ } };

const VIDEO_EXT = /\.(mp4|m4v|mkv|avi|mov|wmv|mpg|mpeg|ts|m2ts|mts|vob|webm|flv|3gp|dv|divx|ogv)$/i;
const safe = (s) => String(s || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Video';
const newId = () => crypto.randomBytes(5).toString('hex');

// "MY_HOME_VIDEOS_2004" / "my.home.video.mkv" -> "My Home Videos 2004" / "My Home Video"
function niceTitle(name) {
  const base = String(name || '').replace(VIDEO_EXT, '').replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!base) return 'Video';
  return base === base.toUpperCase() || base === base.toLowerCase()
    ? base.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase())
    : base;
}

// A VIDEO_TS folder -> the main title's VOB files, in order (or null).
function dvdTitle(videoTs) {
  let names;
  try { names = fs.readdirSync(videoTs); } catch (_) { return null; }
  const sets = new Map();
  for (const n of names) {
    const m = /^VTS_(\d\d)_([1-9]\d*)\.VOB$/i.exec(n); // _0 is the title's menu
    if (!m) continue;
    const size = (() => { try { return fs.statSync(path.join(videoTs, n)).size; } catch (_) { return 0; } })();
    if (!sets.has(m[1])) sets.set(m[1], { files: [], size: 0 });
    const s = sets.get(m[1]);
    s.files.push({ file: path.join(videoTs, n), part: +m[2], size });
    s.size += size;
  }
  const best = [...sets.values()].sort((a, b) => b.size - a.size)[0];
  if (!best || !best.size) return null;
  return { files: best.files.sort((a, b) => a.part - b.part).map((f) => f.file), size: best.size };
}

// The VIDEO_TS folder for a path that's a disc, its VIDEO_TS folder, or a copy of one.
function videoTsOf(p) {
  if (/^VIDEO_TS$/i.test(path.basename(p))) return p;
  for (const n of ['VIDEO_TS', 'video_ts']) {
    const d = path.join(p, n);
    try { if (fs.statSync(d).isDirectory()) return d; } catch (_) { /* not there */ }
  }
  return null;
}

// DVDs in this computer's drives (or mounted on the home server): [{ path, label }].
async function findDvds() {
  const roots = [];
  if (process.platform === 'win32') {
    for (const l of 'DEFGHIJKLMNOPQRSTUVWXYZ') roots.push(`${l}:\\`);
  } else {
    for (const base of ['/media', '/run/media', '/mnt']) {
      for (const a of ls(base)) { roots.push(path.join(base, a)); for (const b of ls(path.join(base, a))) roots.push(path.join(base, a, b)); }
    }
  }
  const found = [];
  for (const r of roots) {
    const vts = videoTsOf(r);
    if (!vts || !dvdTitle(vts)) continue;
    found.push({ path: r, label: niceTitle(await volumeLabel(r)) });
  }
  return found;
}
function ls(d) { try { return fs.readdirSync(d).filter((n) => !n.startsWith('.')); } catch (_) { return []; } }
function volumeLabel(root) {
  if (process.platform !== 'win32') return Promise.resolve(path.basename(root));
  return new Promise((resolve) => execFile('cmd.exe', ['/c', 'vol', root.slice(0, 2)], { timeout: 4000, windowsHide: true }, (err, out) => {
    const m = /drive \w is (.+)/i.exec(String(out || ''));
    resolve(m ? m[1].trim() : `DVD ${root.slice(0, 2)}`);
  }));
}

function ffprobeFor(ffmpeg) {
  const p = ffmpeg && path.join(path.dirname(ffmpeg), path.basename(ffmpeg).replace(/ffmpeg/i, 'ffprobe'));
  return p && fs.existsSync(p) ? p : null;
}
// -> { duration (s), video: { codec, pixFmt }, audio: { codec } } or null
function probe(ffmpeg, file) {
  const p = ffprobeFor(ffmpeg);
  if (!p) return Promise.resolve(null);
  return new Promise((resolve) => execFile(p, ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,pix_fmt', '-of', 'json', file],
    { timeout: 30000, windowsHide: true, maxBuffer: 4e6 }, (err, out) => {
      if (err) return resolve(null);
      try {
        const j = JSON.parse(out);
        const v = (j.streams || []).find((s) => s.codec_type === 'video');
        const a = (j.streams || []).find((s) => s.codec_type === 'audio');
        resolve({ duration: +((j.format || {}).duration) || 0, video: v ? { codec: v.codec_name, pixFmt: v.pix_fmt } : null, audio: a ? { codec: a.codec_name } : null });
      } catch (_) { resolve(null); }
    }));
}

// The ffmpeg command for one conversion. input: a file path, or 'pipe:0' for a DVD's VOBs fed in.
// H.264 (8-bit) video is kept as it is; anything else is converted. Interlaced video (DVDs, camcorders)
// is deinterlaced, and stretched DVD pictures are made square-pixel so every player shows them right.
// net: input is the provider's address (a download): reconnect after a blip, and when what's in it
// couldn't be read beforehand, keep the picture as it is (provider video is almost always H.264).
// pieces: { from (s), out, list, secs }: save it from there on as pieces, instead of one file.
function convertArgs({ input, dvd, info, out, net, pieces }) {
  const known = info && info.video;
  const copyVideo = !dvd && (known ? info.video.codec === 'h264' && /^yuv(j)?420p$/.test(info.video.pixFmt || '') : !!net);
  // Carrying on: a picture that's kept as it is can only start at a key frame, and the last piece
  // ended at one. ffmpeg may look for it up to 0.13 s early, so ask a little after it and take what's there.
  const from = pieces && pieces.from > 0 ? pieces.from + (copyVideo ? 0.2 : 0) : 0;
  return [
    '-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-y',
    ...(dvd ? ['-f', 'mpeg', '-probesize', '50M', '-analyzeduration', '30M'] : []),
    ...(net ? ['-user_agent', 'Mozilla/5.0', ...RECONNECT] : []),
    ...(from ? [...(copyVideo ? ['-noaccurate_seek'] : []), '-ss', from.toFixed(3)] : []),
    '-fflags', '+genpts', '-i', input,
    '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn', '-map_metadata', '-1',
    ...(copyVideo ? ['-c:v', 'copy'] : ['-vf', 'yadif=deint=interlaced,scale=trunc(ih*dar/2)*2:ih,setsar=1,scale=-2:min(ih\\,1080)',
      '-c:v', 'libx264', '-preset', 'fast', '-crf', '21', '-pix_fmt', 'yuv420p', '-profile:v', 'high',
      ...(pieces ? ['-force_key_frames', `expr:gte(t,n_forced*${pieces.secs})`] : [])]), // a piece can only end at one
    '-c:a', 'aac', '-ac', '2', '-b:a', '192k',
    ...(pieces ? ['-output_ts_offset', (from + TS_SHIFT).toFixed(3), '-muxdelay', '0', '-muxpreload', '0', '-f', 'segment', '-segment_format', 'mpegts',
      '-segment_time', String(pieces.secs), '-segment_list', pieces.list, '-segment_list_type', 'csv', '-segment_list_size', '0', pieces.out]
      : ['-movflags', '+faststart', '-f', 'mp4', out]),
  ];
}

// When a piece's picture starts (s), read from its first video packet; null if there's none. (ffmpeg's
// list always says 0 for the first piece of a run.)
function pieceStart(file) {
  let b;
  try { const fd = fs.openSync(file, 'r'); try { b = Buffer.alloc(188 * 20000); b = b.subarray(0, fs.readSync(fd, b, 0, b.length, 0)); } finally { fs.closeSync(fd); } } catch (_) { return null; }
  for (let i = 0; i + 188 <= b.length; i += 188) {
    if (b[i] !== 0x47 || !(b[i + 1] & 0x40)) continue; // only where a packet starts
    const p = i + 4 + (b[i + 3] & 0x20 ? 1 + b[i + 4] : 0);
    if (p + 14 > i + 188 || b.readUIntBE(p, 3) !== 1 || (b[p + 3] & 0xf0) !== 0xe0 || !(b[p + 7] & 0x80)) continue;
    return (((b[p + 9] >> 1) & 7) * 2 ** 30 + (b[p + 10] << 22) + ((b[p + 11] >> 1) << 15) + (b[p + 12] << 7) + (b[p + 13] >> 1)) / 90000;
  }
  return null;
}

// What a download has saved so far: <file>.part/, holding the pieces (MPEG-TS, with times counted from
// the start of the video, so they follow on from each other whichever run saved them) and state.json:
// { info, pieces: [{ f, start }], run, from, done }. Each run writes r<run>-<n>.ts and lists the ones
// it finished in r<run>.csv, which take() adds to the pieces before the next run.
class Pieces {
  constructor(dir) {
    this.dir = dir;
    this.s = { info: null, pieces: [], run: 0, from: 0, done: false };
    try { if (!fs.statSync(dir).isDirectory()) rm(dir); } catch (_) { /* nothing yet */ } // a half file from an older version
    try { this.s = { ...this.s, ...JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')) }; } catch (_) { /* a new one */ }
  }

  save() {
    fs.mkdirSync(this.dir, { recursive: true });
    const f = path.join(this.dir, 'state.json');
    fs.writeFileSync(`${f}.tmp`, JSON.stringify(this.s));
    fs.renameSync(`${f}.tmp`, f);
  }

  // The pieces the last run finished: [{ f, start }] (start in seconds of the video).
  listed() {
    let text = '';
    try { text = fs.readFileSync(path.join(this.dir, `r${this.s.run}.csv`), 'utf8'); } catch (_) { return []; }
    return text.slice(0, text.lastIndexOf('\n') + 1).split(/\r?\n/).map((l) => /^(r\d+-\d+\.ts),([\d.]+),([\d.]+)/.exec(l)).filter(Boolean)
      .map((m) => ({ f: m[1], start: +m[2] - TS_SHIFT, end: +m[3] - TS_SHIFT }));
  }

  // Adds what the last run saved. whole: it got to the end. Otherwise its last piece is left out and
  // saved again: its start is exactly where to carry on, and it may not be all there (a full disk).
  take(whole) {
    const s = this.s;
    if (!s.done) {
      const got = this.listed();
      if (got.length) {
        const at = pieceStart(path.join(this.dir, got[0].f));
        const start = at == null ? -1 : at - TS_SHIFT;
        got[0].start = s.from;
        if (!s.from || Math.abs(start - s.from) <= 0.3) { /* follows on */ } else if (start >= 0 && start < 1) { s.pieces = []; got[0].start = 0; } // the provider can't skip ahead: it sent it all again
        else { s.pieces = []; got.length = 0; s.from = 0; whole = false; } // it doesn't fit on: start over
      }
      if (got.length && !whole) s.from = got.pop().start;
      s.pieces.push(...got);
      s.done = !!whole && s.pieces.length > 0;
      s.run++;
    }
    const gone = s.pieces.findIndex((p) => !fs.existsSync(path.join(this.dir, p.f)));
    if (gone >= 0) { s.from = s.pieces[gone].start; s.pieces.length = gone; s.done = false; s.run++; }
    if (!s.pieces.length) s.from = 0;
    this.save();
    const keep = new Set(['state.json', ...s.pieces.map((p) => p.f)]);
    for (const n of fs.readdirSync(this.dir)) if (!keep.has(n)) rm(path.join(this.dir, n));
  }

  // How far the last run got, in seconds of the video.
  reached() { const l = this.listed(); return l.length ? l[l.length - 1].end : this.s.from; }

  startOver() { Object.assign(this.s, { pieces: [], from: 0, done: false, info: null, run: this.s.run + 1 }); this.take(false); }

  files() { return this.s.pieces.map((p) => path.join(this.dir, p.f)); }
}

class Importer {
  constructor(core) {
    this.core = core;
    this.queue = []; // rec ids waiting
    this.busy = null; // { id, proc, feed }
    this.pieceSecs = PIECE_SECS;
    this.keepFree = KEEP_FREE;
  }

  get tmpDir() { return path.join(this.core.storage.localDir, '.import'); }

  async overview() {
    return { ffmpeg: !!findFfmpeg(this.core.settings), dvds: await findDvds(), working: this.busy ? this.busy.id : null, waiting: this.queue.length, platform: process.platform };
  }

  // { path, title } from My Recordings: a DVD, a video file, or a folder of video files.
  async addPath({ path: p, title }) {
    p = String(p || '').trim().replace(/^"(.*)"$/, '$1');
    if (!p) throw new Error('Choose a DVD, or type where the video is.');
    let st;
    try { st = fs.statSync(p); } catch (_) { throw new Error(`Nothing found at ${p}.`); }
    if (st.isDirectory()) {
      const vts = videoTsOf(p);
      if (vts) {
        const t = dvdTitle(vts);
        if (!t) throw new Error('That DVD has no video on it.');
        return [this.add({ source: { dvd: t.files, size: t.size }, title: title || niceTitle(await volumeLabel(p)), kind: 'dvd' })];
      }
      const files = ls(p).filter((n) => VIDEO_EXT.test(n)).map((n) => path.join(p, n)).filter((f) => fs.statSync(f).isFile());
      if (!files.length) throw new Error('No video files in that folder.');
      return files.map((f) => this.add({ source: { file: f }, title: files.length === 1 && title ? title : niceTitle(path.basename(f)), kind: 'file' }));
    }
    if (!VIDEO_EXT.test(p)) throw new Error("That doesn't look like a video file.");
    return [this.add({ source: { file: p }, title: title || niceTitle(path.basename(p)), kind: 'file' })];
  }

  // A video sent from a browser: saved to a temporary file, then converted (and the copy removed).
  async addUpload(req, name, title) {
    name = path.basename(String(name || ''));
    if (!VIDEO_EXT.test(name)) throw new Error("That doesn't look like a video file.");
    fs.mkdirSync(this.tmpDir, { recursive: true });
    const tmp = path.join(this.tmpDir, `${newId()}-${safe(name)}`);
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(tmp);
      req.pipe(out);
      req.on('aborted', () => { out.destroy(); reject(new Error('The upload was cut off.')); });
      out.on('finish', resolve);
      out.on('error', reject);
    }).catch((e) => { try { fs.unlinkSync(tmp); } catch (_) {} throw e; });
    return [this.add({ source: { file: tmp, temp: true }, title: title || niceTitle(name), kind: 'file' })];
  }

  // Download from Movies, Shows or the Guide. id: a movie (m~), an episode (e~) or a show in the
  // provider's archive (c~), as core/vod.js names them; the login is looked up when it starts, never kept here.
  // item: { title, subtitle, season, episode, desc, poster, year, duration (s) } for My Recordings.
  addDownload(id, item = {}) {
    id = String(id || '');
    if (!/^[mec]~[^~]+~[^~]+~[^~]+$/.test(id)) throw new Error('Only a movie, an episode or a show from your IPTV provider can be downloaded.');
    if (!this.core.vod) throw new Error('Downloads need an IPTV provider.');
    this.core.vod.provider(id.split('~')[1]); // still set up?
    const same = this.core.recordings.filter((r) => r.source && r.source.vod === id);
    const had = same.find((r) => r.status !== 'failed');
    if (!had && same.length) { this.unhold(same[0].id); return { id: same[0].id, title: same[0].title, resumed: true }; } // it failed before: carry on with that one
    if (had) return { id: had.id, title: had.title, already: true, status: had.status };
    const title = safe(item.title || 'Download');
    const season = Number.isInteger(+item.season) && item.season !== '' && item.season != null ? +item.season : null;
    const episode = Number.isInteger(+item.episode) && item.episode !== '' && item.episode != null ? +item.episode : null;
    const se = season != null && episode != null ? ` - S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}` : '';
    const sub = String(item.subtitle || '').trim();
    const year = /^\d{4}$/.test(String(item.year || '')) ? ` (${item.year})` : '';
    const name = id.startsWith('m~') ? `${title}${year}` : `${title}${se}${sub && !se ? ` - ${safe(sub)}` : ''}`;
    return this.add({
      source: { vod: id, duration: +item.duration > 0 ? +item.duration : 0 }, title, kind: 'download', name,
      extra: { subtitle: sub.slice(0, 200), desc: String(item.desc || '').slice(0, 2000), poster: String(item.poster || '').slice(0, 1000), season, episode },
    });
  }

  add({ source, title, kind, name, extra = {} }) {
    const now = Date.now();
    title = safe(title);
    name = safe(name || title);
    const dir = path.join(this.core.storage.recordDir(), title);
    let file = path.join(dir, `${name}.mp4`);
    for (let i = 2; fs.existsSync(file) || this.core.recordings.some((r) => r.file === file); i++) file = path.join(dir, `${name} (${i}).mp4`);
    const rec = {
      id: newId(), imported: kind, source, title, subtitle: '', desc: '', channelNumber: '', channelName: { dvd: 'DVD', download: 'Download' }[kind] || 'Video file',
      start: now, end: now, recordedAt: now, file, size: 0, status: 'importing', progress: 0, error: null, position: 0, watched: false, commercials: [], ...extra,
    };
    this.core.store.write('recordings', [rec, ...this.core.recordings]);
    this.core.note(`${kind === 'download' ? 'downloading' : `importing ${kind === 'dvd' ? 'a DVD' : 'a video'}`}: ${title}${extra.subtitle ? ` - ${extra.subtitle}` : ''}`);
    this.core.changed('recordings');
    this.queue.push(rec.id);
    this.next();
    return { id: rec.id, title };
  }

  // At startup: imports the app was closed during start again (if what they came from is still there).
  resume() {
    for (const r of this.core.recordings.filter((x) => x.status === 'importing' && !x.paused)) {
      if (this.sourceThere(r)) { this.core.patchRecording(r.id, { waiting: null, ...(r.source.vod ? {} : { progress: 0 }) }); this.queue.push(r.id); } else this.core.patchRecording(r.id, { status: 'failed', waiting: null, error: r.source && r.source.vod ? 'The app was closed during this download, and that IPTV provider is no longer set up.' : 'The app was closed while this was being added, and the video is no longer there.' });
    }
    this.next();
  }

  sourceThere(r) { return !!r.source && (r.source.vod ? this.hasProvider(r.source.vod) : r.source.dvd ? r.source.dvd.every((f) => fs.existsSync(f)) : fs.existsSync(r.source.file)); }

  hasProvider(vodId) { try { return !!(this.core.vod && this.core.vod.provider(String(vodId).split('~')[1])); } catch (_) { return false; } }

  async next() {
    if (this.busy) return;
    const id = this.queue.shift();
    if (!id) return;
    const rec = this.core.recordings.find((r) => r.id === id);
    if (!rec) return this.next();
    this.busy = { id };
    try {
      await this.convert(rec);
    } catch (e) {
      const dl = !!(rec.source && rec.source.vod);
      if (!dl || (this.busy && this.busy.deleted)) rm(`${rec.file}.part`); // a download keeps its pieces for Resume
      if (this.busy && this.busy.paused && !this.busy.cancelled) {
        this.core.patchRecording(id, { waiting: null, ...(dl ? {} : { progress: 0 }) });
      } else if (this.core.recordings.some((r) => r.id === id) && !(this.busy && this.busy.cancelled)) {
        this.core.patchRecording(id, { status: 'failed', error: e.message, waiting: null, ...(dl ? {} : { progress: null }) });
        this.core.note(`${rec.source && rec.source.vod ? 'download' : 'import'} failed: ${rec.title}: ${e.message}`);
      }
    }
    this.busy = null;
    this.next();
  }

  async convert(rec) {
    const ffmpeg = findFfmpeg(this.core.settings);
    if (!ffmpeg) throw new Error('ffmpeg is not installed (Settings > Status), so videos can\'t be converted.');
    if (rec.source.vod) return this.download(rec, ffmpeg);
    const dvd = !!rec.source.dvd;
    const info = dvd ? null : await probe(ffmpeg, rec.source.file);
    if (!dvd && info && !info.video) throw new Error('That file has no video in it.');
    await this.run(rec, ffmpeg, { input: dvd ? 'pipe:0' : rec.source.file, dvd, info });
    await this.finish(rec, ffmpeg, info);
  }

  // A download: waits for a free stream on its plan (and room on the disk), then saves it. When
  // someone wants that stream to watch, it lets go and carries on once the plan is free again.
  async download(rec, ffmpeg) {
    const id = rec.source.vod, srcId = this.core.vod.provider(id.split('~')[1]).id;
    const busy = this.busy;
    const saved = new Pieces(`${rec.file}.part`);
    let needRoom = this.keepFree;
    let cuts = 0, cutAt = null;
    for (;;) {
      if (busy.cancelled || busy.paused) throw new Error('stopped');
      let lease = null, why = null;
      busy.bumped = false;
      busy.full = false;
      let cut = false;
      const free = this.diskFree(rec);
      if (free != null && free < needRoom) why = 'The recordings disk is full. Make some room and this carries on by itself';
      else if (this.core.recordingRoom && !this.core.recordingRoom(rec.title)) why = 'Waiting for room on the recordings disk';
      else {
        saved.take(false);
        if (saved.s.done) break; // all here already: it was stopped while being put together
        try {
          lease = this.core.tuners.acquireDownload(srcId, rec.title, () => { busy.bumped = true; if (busy.proc && busy.proc.exitCode == null) busy.proc.kill(); });
        } catch (e) {
          if (e.status !== 409) throw e;
          why = `Waiting for a free stream: ${e.message}`;
        }
      }
      if (!lease) {
        if (this.core.recordings.find((r) => r.id === rec.id && r.waiting !== why)) this.core.patchRecording(rec.id, { waiting: why });
        await this.pause(WAIT_MS);
        continue;
      }
      try {
        this.core.patchRecording(rec.id, { waiting: null });
        const { url } = await this.core.vod.input(id);
        const info = await probe(ffmpeg, url);
        if (info && !info.video) throw new Error('The provider sent no video for this one.');
        const had = saved.s.info;
        // Not the same video as before (the provider replaced it): what was saved doesn't go with it.
        if (info && had && had.video && ((info.duration && had.read && Math.abs(info.duration - had.read) > 2) || info.video.codec !== had.video.codec || info.video.pixFmt !== had.video.pixFmt)) saved.startOver();
        // Kept as first read: every piece has to be made the same way.
        saved.s.info ||= { ...(info || {}), duration: (info && info.duration) || rec.source.duration || 0, read: (info && info.duration) || 0 };
        saved.save();
        if (!busy.bumped) {
          const { run, from } = saved.s;
          await this.run(rec, ffmpeg, { input: url, info: saved.s.info, net: true, pieces: { from, secs: this.pieceSecs, out: path.join(saved.dir.replace(/%/g, '%%'), `r${run}-%05d.ts`), list: path.join(saved.dir, `r${run}.csv`) } });
          // Ended early? The provider hung up (ffmpeg doesn't call that an error): carry on from there.
          // If it ends at the same spot again, that's all there is of it.
          const at = saved.reached(), length = saved.s.info.read;
          cut = length > 0 && at < length - Math.max(5, length * 0.01) && !(cutAt != null && Math.abs(at - cutAt) < 1);
          if (cut && ++cuts > 5) throw new Error('The provider keeps cutting this one off partway.');
          cutAt = at;
          saved.take(!cut);
          if (!cut && !saved.s.pieces.length && !from) throw new Error('The provider sent no video for this one.');
        }
      } catch (e) {
        if (busy.cancelled || busy.paused) throw e;
        if (!busy.bumped && !busy.full) {
          if (!FULL.test(e.message)) throw e;
          busy.full = true;
        }
      } finally {
        this.core.tuners.release(lease.id);
      }
      if (busy.cancelled || busy.paused) throw new Error('stopped');
      if (saved.s.done) break;
      if (busy.full) {
        needRoom = this.keepFree * 2; // not on and off again at the edge
        this.core.note(`download waiting: ${rec.title}: the recordings disk is full`);
      } else if (cut) await this.pause(CUT_MS);
      else if (busy.bumped) {
        this.core.patchRecording(rec.id, { waiting: 'Paused while the stream is used for watching; it carries on when the plan is free' });
        await this.pause(WAIT_MS);
      }
    }
    const info = saved.s.info;
    this.core.patchRecording(rec.id, { waiting: null, progress: 99 });
    await this.join(rec, ffmpeg, saved);
    return this.finish(rec, ffmpeg, info, path.join(saved.dir, 'whole.mp4'));
  }

  // The pieces -> one MP4. That takes as much room again; when there isn't that much, each piece is
  // deleted as soon as it has been read.
  async join(rec, ffmpeg, saved) {
    const files = saved.files();
    const size = files.reduce((n, f) => n + fs.statSync(f).size, 0);
    const free = this.diskFree(rec);
    await this.run(rec, ffmpeg, { feed: files, size, eat: free != null && free < size + this.keepFree, out: path.join(saved.dir, 'whole.mp4'), joining: true });
  }

  // Free space on the disk a download is saved on, in bytes (null if unknown).
  diskFree(rec) {
    for (let d = path.dirname(rec.file); ; d = path.dirname(d)) {
      try { const st = fs.statfsSync(d); return st.bavail * st.bsize; } catch (_) { if (d === path.dirname(d)) return null; }
    }
  }

  // A wait that deleting the download (or closing the app) cuts short.
  pause(ms) {
    return new Promise((resolve) => {
      const t = setTimeout(done, ms);
      const busy = this.busy;
      function done() { clearTimeout(t); if (busy) busy.wake = null; resolve(); }
      if (busy) busy.wake = done;
    });
  }

  // One ffmpeg run into <file>.part (a download: its pieces, or `joining` them); throws if it fails.
  // feed: files sent in one after another (a DVD's, or the pieces); eat: delete each once it's sent.
  async run(rec, ffmpeg, { input, dvd = false, info = null, net = false, pieces = null, joining = false, feed = dvd ? rec.source.dvd : null, size = dvd ? rec.source.size : 0, eat = false, out = `${rec.file}.part` }) {
    if (this.busy.cancelled || this.busy.paused) throw new Error('stopped'); // paused while it was getting ready
    fs.mkdirSync(path.dirname(rec.file), { recursive: true });
    const args = joining
      ? ['-hide_banner', '-loglevel', 'error', '-nostats', '-y', '-f', 'mpegts', '-i', 'pipe:0', '-map', '0', '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', out]
      : convertArgs({ input, dvd, info, out, net, pieces });
    const proc = spawn(ffmpeg, args, { stdio: [feed ? 'pipe' : 'ignore', 'pipe', 'pipe'], windowsHide: true });
    const busy = this.busy;
    busy.proc = proc;
    try { os.setPriority(proc.pid, 10); } catch (_) { /* fine at normal priority */ }
    let err = '';
    let fed = 0;
    let lastPct = -1;
    let lastPatch = 0;
    proc.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    const report = (pct) => {
      pct = Math.max(0, Math.min(99, Math.floor(pct)));
      if (pct === lastPct || Date.now() - lastPatch < 3000) return;
      lastPct = pct; lastPatch = Date.now();
      this.core.patchRecording(rec.id, { progress: pct });
    };
    proc.stdout.on('data', (d) => {
      if (dvd) return report((fed / size) * 100);
      const m = /out_time_us=(\d+)/.exec(String(d));
      if (m && info && info.duration) report((((pieces ? pieces.from : 0) + +m[1] / 1e6) / info.duration) * 100);
      if (pieces && !busy.full) {
        const free = this.diskFree(rec);
        if (free != null && free < this.keepFree) { busy.full = true; proc.kill(); } // before nothing else can be saved either
      }
    });
    if (feed) {
      // The files one after another, as one stream (for a DVD, the way the DVD player sees them).
      (async () => {
        for (const f of feed) {
          for await (const chunk of fs.createReadStream(f, { highWaterMark: 1 << 20 })) {
            fed += chunk.length;
            if (!proc.stdin.write(chunk)) await new Promise((r) => proc.stdin.once('drain', r));
            if (proc.exitCode != null || proc.killed) return;
          }
          if (eat) rm(f);
        }
        proc.stdin.end();
      })().catch(() => { try { proc.stdin.destroy(); } catch (_) {} });
      proc.stdin.on('error', () => { /* ffmpeg stopped early: its exit says why */ });
    }
    const code = await new Promise((resolve) => proc.on('close', resolve));
    if (this.busy && (this.busy.cancelled || this.busy.paused)) throw new Error('stopped');
    if (code !== 0 && FULL.test(err)) throw new Error('No space left on device: the recordings disk is full.');
    if (code !== 0) throw new Error((err.trim().split('\n').pop() || `ffmpeg stopped (${code})`).slice(0, 300));
  }

  async finish(rec, ffmpeg, info, part = `${rec.file}.part`) {
    fs.renameSync(part, rec.file);
    rm(`${rec.file}.part`); // a download's pieces
    const done = await probe(ffmpeg, rec.file);
    const ms = Math.round(((done && done.duration) || (info && info.duration) || 0) * 1000);
    const size = fs.statSync(rec.file).size;
    if (rec.source.temp) { try { fs.unlinkSync(rec.source.file); } catch (_) {} }
    const now = Date.now();
    // The player reads the length as finishedAt - recordedAt, as for a recording.
    this.core.patchRecording(rec.id, { status: 'complete', progress: null, waiting: null, size, recordedAt: now, finishedAt: now + ms, start: now, end: now + ms, source: rec.source.temp ? null : rec.source });
    this.core.note(`${rec.source.vod ? 'download' : 'import'} finished: ${rec.title} (${Math.round(ms / 60000)} min, ${(size / 1e9).toFixed(1)} GB)`);
  }

  // Pause (My Recordings): stops a download (or a video being added) and frees its stream until
  // Resume. A download keeps what it has saved; a video being added starts over. Kept paused across restarts.
  async hold(id) {
    const rec = this.core.recordings.find((r) => r.id === id);
    if (!rec || rec.status !== 'importing') throw Object.assign(new Error('That one isn\'t downloading any more.'), { status: 409 });
    if (rec.paused) return { paused: true };
    const dl = !!(rec.source && rec.source.vod);
    this.queue = this.queue.filter((x) => x !== id);
    this.core.patchRecording(id, { paused: true, waiting: null, ...(dl ? {} : { progress: 0 }) });
    if (this.busy && this.busy.id === id) {
      this.busy.paused = true;
      if (this.busy.wake) this.busy.wake(); // waiting for a stream: stop waiting
      const proc = this.busy.proc;
      if (proc && proc.exitCode == null && proc.signalCode == null) await new Promise((r) => { proc.once('close', r); proc.kill(); });
    }
    if (!dl) rm(`${rec.file}.part`);
    this.core.note(`${dl ? 'download' : 'import'} paused: ${rec.title}`);
    return { paused: true };
  }

  // Resume, after a pause or a failure: back in line. A download carries on from what it has saved
  // (when a stream is free); a video being added starts from the beginning.
  unhold(id) {
    const rec = this.core.recordings.find((r) => r.id === id);
    const failed = !!rec && rec.status === 'failed' && !!rec.imported;
    if (!rec || (rec.status !== 'importing' && !failed)) throw Object.assign(new Error('That one isn\'t downloading any more.'), { status: 409 });
    if (!failed && !rec.paused) return { paused: false };
    if (failed && !this.sourceThere(rec)) throw Object.assign(new Error(rec.source && rec.source.vod ? 'That IPTV provider is no longer set up.' : 'The original video is no longer there.'), { status: 409 });
    const dl = !!(rec.source && rec.source.vod);
    this.core.patchRecording(id, { status: 'importing', error: null, paused: false, waiting: null, progress: dl ? rec.progress || 0 : 0 });
    if (!this.queue.includes(id)) this.queue.push(id);
    this.core.note(`${dl ? 'download' : 'import'} resumed: ${rec.title}`);
    this.next();
    return { paused: false };
  }

  // Deleting one that's waiting, paused or being converted: what was saved so far is deleted too.
  async cancel(id) {
    this.queue = this.queue.filter((x) => x !== id);
    const rec = this.core.recordings.find((r) => r.id === id);
    if (rec && rec.source && rec.source.temp) { try { fs.unlinkSync(rec.source.file); } catch (_) {} }
    if (!this.busy || this.busy.id !== id) { if (rec) rm(`${rec.file}.part`); return; }
    this.busy.cancelled = true;
    this.busy.deleted = true;
    if (this.busy.wake) this.busy.wake(); // waiting for a stream: stop waiting
    const proc = this.busy.proc;
    if (proc && proc.exitCode == null) {
      await new Promise((r) => { proc.once('close', r); proc.kill(); });
    }
    if (rec) rm(`${rec.file}.part`);
  }

  stop() {
    this.queue = [];
    if (!this.busy) return;
    this.busy.cancelled = true;
    if (this.busy.wake) this.busy.wake();
    if (this.busy.proc) this.busy.proc.kill();
  }
}

module.exports = { Importer, convertArgs, dvdTitle, videoTsOf, niceTitle, VIDEO_EXT };
