// Pictures for the screens (TMDb and provider posters, channel logos, guide pictures), kept on
// this server so every TV gets them from here instead of each one fetching them from the
// internet. The screens ask for /img?u=<the picture's address>; the first ask downloads it,
// later ones (from any TV) are a file read. The library and guide also send theirs ahead of
// time (prefetch), a few at a time, so they're usually here before a TV scrolls to them.
//
// Kept in data/images, named by a hash of the address. When the folder passes MAX_BYTES the
// least recently used ones go. A picture that can't be had is not asked for again for a while.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const MAX_BYTES = 600 * 1024 * 1024, MAX_ONE = 8 * 1024 * 1024;
const SHRINK_OVER = 100 * 1024, WIDTH = 400; // posters bigger than this are made smaller for the TVs
const RETRY_FAILED = 6 * 3600000, AT_ONCE = 3, QUEUE_MAX = 3000;
const TYPES = { jpg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp' };

class Images {
  // ffmpeg: a function giving ffmpeg's path (or null); used to shrink big pictures.
  constructor(dir, { fetchImpl = fetch, ffmpeg = () => null } = {}) {
    this.dir = dir;
    this.ffmpeg = ffmpeg;
    this.fetch = fetchImpl;
    this.pending = new Map(); // url -> Promise<file>
    this.failed = new Map(); // url -> when
    this.known = new Set(); // urls already kept (saves looking on disk for each prefetch)
    this.queue = []; this.queued = new Set(); this.running = 0;
    fs.mkdirSync(dir, { recursive: true });
    this.bytes = null; // counted on first save
  }

  static ok(url) { return /^https?:\/\/[^\s]+$/i.test(String(url || '')) && String(url).length < 2000; }
  name(url) { return crypto.createHash('sha1').update(url).digest('hex'); }

  // The kept file for a picture, if there is one: { file, type }.
  have(url) {
    const base = path.join(this.dir, this.name(url));
    for (const ext of Object.keys(TYPES)) {
      const file = `${base}.${ext}`;
      if (fs.existsSync(file)) return { file, type: TYPES[ext] };
    }
    return null;
  }

  // The picture's file, downloading it first if needed. Throws if it can't be had.
  async get(url) {
    if (!Images.ok(url)) throw new Error('Not a picture address');
    const hit = this.have(url);
    if (hit) { this.known.add(url); touch(hit.file); return hit; }
    const failedAt = this.failed.get(url);
    if (failedAt && Date.now() - failedAt < RETRY_FAILED) throw new Error('Picture not available');
    if (!this.pending.has(url)) this.pending.set(url, this.download(url).finally(() => this.pending.delete(url)));
    return this.pending.get(url);
  }

  async download(url) {
    try {
      const res = await this.fetch(url, { headers: { 'User-Agent': 'GarysTV', Accept: 'image/*' }, redirect: 'follow', signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw new Error(`answered ${res.status}`);
      let buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length || buf.length > MAX_ONE) throw new Error('wrong size');
      let ext = sniff(buf) || fromType(res.headers.get('content-type'));
      if (!ext) throw new Error('not a picture');
      // Provider posters can be several hundred KB, slow on a TV's Wi-Fi: made 400 wide.
      if (buf.length > SHRINK_OVER && ['jpg', 'png', 'webp', 'bmp'].includes(ext)) {
        const small = await this.shrink(buf).catch(() => null);
        if (small && small.length < buf.length && sniff(small) === 'jpg') { buf = small; ext = 'jpg'; }
      }
      const file = path.join(this.dir, `${this.name(url)}.${ext}`);
      fs.writeFileSync(`${file}.tmp`, buf);
      fs.renameSync(`${file}.tmp`, file);
      this.failed.delete(url);
      this.known.add(url);
      this.grew(buf.length);
      return { file, type: TYPES[ext] };
    } catch (e) {
      this.failed.set(url, Date.now());
      if (this.failed.size > 5000) this.failed.clear();
      throw e;
    }
  }

  shrink(buf) {
    const ff = this.ffmpeg();
    if (!ff) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const proc = spawn(ff, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-threads', '1', '-i', 'pipe:0',
        '-vf', `scale='min(${WIDTH},iw)':-2`, '-frames:v', '1', '-q:v', '4', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1'], { windowsHide: true });
      const out = [];
      const t = setTimeout(() => proc.kill(), 15000);
      proc.stdout.on('data', (d) => out.push(d));
      proc.on('error', reject);
      proc.on('close', (code) => { clearTimeout(t); code === 0 ? resolve(Buffer.concat(out)) : reject(new Error('ffmpeg failed')); });
      proc.stdin.on('error', () => {});
      proc.stdin.end(buf);
    });
  }

  // Get these ahead of time, a few at a time, in the background.
  prefetch(urls) {
    for (const u of urls) {
      if (!Images.ok(u) || this.known.has(u) || this.failed.has(u) || this.queued.has(u) || this.queue.length >= QUEUE_MAX) continue;
      this.queued.add(u); this.queue.push(u);
    }
    this.pump();
  }

  pump() {
    while (this.running < AT_ONCE && this.queue.length) {
      const u = this.queue.shift();
      this.running++;
      this.get(u).catch(() => {}).finally(() => { this.running--; this.queued.delete(u); this.pump(); });
    }
  }

  // Keeps the folder under MAX_BYTES, oldest-used first.
  grew(n) {
    if (this.bytes == null) this.bytes = this.list().reduce((s, f) => s + f.size, 0);
    else this.bytes += n;
    if (this.bytes <= MAX_BYTES) return;
    const files = this.list().sort((a, b) => a.at - b.at);
    let total = files.reduce((s, f) => s + f.size, 0);
    for (const f of files) {
      if (total <= MAX_BYTES * 0.85) break;
      try { fs.unlinkSync(f.file); total -= f.size; } catch (_) { /* gone already */ }
      this.known.clear(); // which ones went isn't tracked by address; they're found again on disk
    }
    this.bytes = total;
  }

  list() {
    let names = [];
    try { names = fs.readdirSync(this.dir); } catch (_) { /* no folder */ }
    return names.filter((n) => !n.endsWith('.tmp')).map((n) => {
      const file = path.join(this.dir, n);
      try { const st = fs.statSync(file); return { file, size: st.size, at: st.mtimeMs }; } catch (_) { return null; }
    }).filter(Boolean);
  }

  stats() { const l = this.list(); return { count: l.length, bytes: l.reduce((s, f) => s + f.size, 0), waiting: this.queue.length }; }

  clear() {
    for (const f of this.list()) try { fs.unlinkSync(f.file); } catch (_) { /* gone */ }
    this.bytes = 0; this.failed.clear(); this.known.clear();
    return { cleared: true };
  }
}

// Marks a picture as just used (for the oldest-first clean-up), at most once an hour.
function touch(file) {
  try {
    const st = fs.statSync(file);
    if (Date.now() - st.mtimeMs > 3600000) { const now = new Date(); fs.utimesSync(file, now, now); }
  } catch (_) { /* gone */ }
}

function sniff(b) {
  if (b[0] === 0xff && b[1] === 0xd8) return 'jpg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b.slice(0, 3).toString() === 'GIF') return 'gif';
  if (b.slice(0, 4).toString() === 'RIFF' && b.slice(8, 12).toString() === 'WEBP') return 'webp';
  if (b[0] === 0x42 && b[1] === 0x4d) return 'bmp';
  const head = b.slice(0, 300).toString('utf8').trimStart();
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(head)) return 'svg';
  return null;
}

function fromType(t) {
  const m = /image\/(jpeg|jpg|png|gif|webp|bmp)/i.exec(String(t || ''));
  return m ? (m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase()) : null;
}

module.exports = { Images };
