// HTTP API + video streaming + the screens themselves. The Windows app window
// loads this; a TV app or a browser on the home network can load it too
// (on by default; "Allow other devices" in Settings turns it off).
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawn, execFile } = require('child_process');
const { findFfmpeg, findVlc } = require('./tools');
const { bestVariant, HLS_INPUT, RECONNECT } = require('./hls');
const { findBackup } = require('./backup-feed');
const ac4Tools = require('./ac4');
const { spawnPiped } = ac4Tools;
const { Timeshift } = require('./timeshift');
const { refusedError } = require('./tuners');
const { Captions } = require('./captions');
const { Diagnostics } = require('./diagnostics');
const { Sports } = require('./sports');
const { Family } = require('./family');
const hdhomerun = require('./sources/hdhomerun');
const sourceTypes = require('./sources');
const { Vod, topRated } = require('./vod');
const { Tmdb } = require('./tmdb');
const { Trending } = require('./trending');
const { Images } = require('./images');
const { ToolInstaller } = require('./installer');
const { Auth } = require('./auth');
const { Peers } = require('./peers');
const { Sharing, remoteRecording } = require('./sharing');
const { TapperSync } = require('./tapper-sync');
const { Arlo } = require('./arlo');
const { Alexa } = require('./alexa');
const { StreamQuality } = require('./stream-quality');

const UI_DIR = path.join(__dirname, '..', 'ui');
const VERSION = require('../../package.json').version;
const MPEGTS = require.resolve('mpegts.js/dist/mpegts.js');
const HLSJS = require.resolve('hls.js/dist/hls.min.js');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg' };

// The guide and the channel list run to megabytes with a big IPTV plan; zipped they're about a
// tenth, which a TV on Wi-Fi gets much sooner. (Zipping runs off the main thread.)
function send(res, code, body) {
  const text = JSON.stringify(body ?? null);
  const head = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  if (text.length < 8192 || !/\bgzip\b/.test((res.req && res.req.headers['accept-encoding']) || '')) {
    res.writeHead(code, head);
    return res.end(text);
  }
  zlib.gzip(text, { level: 4 }, (err, zipped) => {
    if (res.writableEnded || res.destroyed) return;
    if (err) { res.writeHead(code, head); return res.end(text); }
    res.writeHead(code, { ...head, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
    res.end(zipped);
  });
}

function readBody(req, limit = 1e6) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > limit) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
  });
}

// ffmpeg input, picture/sound selection and clean-up shared by the player stream and the live buffer.
function decodeArgs(input, { live, seek = 0, copy = false, silent = false, vod = false }) {
  const args = [];
  if (input.lavfi) args.push('-re', '-f', 'lavfi', '-i', input.lavfi, '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000');
  else {
    if (seek > 0 && !input.pre) args.push('-ss', String(seek)); // piped (ffmpeg-ac4): the helper seeks
    // Live: probe briefly instead of ffmpeg's default ~5s so channel changes feel quick.
    // HDHomeRun tuners send a clean local stream, so an even shorter probe is enough there.
    const probe = HDHR_URL.test(input.url || '') && !input.pre ? '300000' : '1000000';
    if (live) args.push('-probesize', probe, '-analyzeduration', probe, '-fflags', '+nobuffer');
    // Recordings: real-time pace, but send the first 6s at once. (-re made every jump wait ~5s after -ss.)
    // Movies and shows come over the internet from the provider, whose server can pause for several
    // seconds: send the first 30s at once so the TV keeps a 30s cushion (6s froze on every hiccup).
    else args.push('-readrate', '1', '-readrate_initial_burst', vod ? '30' : '6');
    if (input.pre) args.push('-f', 'mpegts', '-i', 'pipe:0'); // from ffmpeg-ac4 (ac4.js), which opens the channel itself
    else {
      if (input.hls) args.push(...HLS_INPUT);
      // ffmpeg otherwise introduces itself as "Lavf/...", which some IPTV providers turn away with an
      // odd 4xx ("Server returned 4XX Client Error, but not one of 40{0,1,3,4}") while other players
      // get the same movie fine. Ask the way the rest of GarysTV asks the provider (HLS already does).
      if (/^https?:/i.test(input.url) && !input.hls) args.push('-user_agent', 'Mozilla/5.0');
      if (/^https?:/i.test(input.url)) args.push(...RECONNECT);
      // A file still being written: wait at its end for more, and stop 20s after it stops growing.
      if (input.growing) args.push('-follow', '1', '-rw_timeout', '20000000');
      args.push('-i', input.url);
    }
    // Sound that can't be decoded: a silent track in its place (-shortest ends with the picture).
    if (silent) args.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo');
  }
  args.push('-map', '0:v:0', '-map', input.lavfi || silent ? '1:a:0' : '0:a:0?');
  if (silent && !input.lavfi) args.push('-shortest');
  if (!copy) args.push('-vf', 'yadif=deint=interlaced,scale=-2:min(ih\\,1080)');
  return args;
}

// Converting 1080p video in software takes about three CPU cores; on a modest PC
// that left too little for anything else and live sound broke up. So:
//  - video that's already H.264 (internet channels and their recordings) passes
//    straight through; only the sound is converted (about 10% of one core)
//  - other video (antenna TV is usually MPEG-2) uses the graphics chip's encoder
//    (Intel Quick Sync) when there is one, else the software encoder
const codecsSeen = new Map(); // channel stream or recording file -> { video, audio }
// ATSC 3.0 (NextGen TV) channels send AC-4 sound, which ffmpeg can't decode yet.
const UNDECODABLE_AUDIO = new Set(['ac4']);
// HDHomeRun channel stream, e.g. http://192.168.1.5:5004/auto/v7.1
const HDHR_URL = /^http:\/\/([^/:]+):5004\/auto\/v([^/?#]+)/i;
const HDHR_VIDEO = { MPEG2: 'mpeg2video', H264: 'h264', HEVC: 'hevc' };
// The tuner's lineup.json already says each channel's picture and sound formats, which is much
// quicker than ffprobe tuning in and reading the stream (seconds on an antenna channel).
function tunerCodecs(url) {
  const m = HDHR_URL.exec(url || '');
  if (!m) return Promise.resolve(null);
  const [, host, number] = m;
  return new Promise((resolve) => {
    const req = http.get(`http://${host}/lineup.json`, { timeout: 2000 }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return resolve(null); }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try {
          const ch = JSON.parse(data).find((c) => String(c.GuideNumber) === decodeURIComponent(number));
          const video = ch && HDHR_VIDEO[String(ch.VideoCodec || '').toUpperCase()];
          if (!video) return resolve(null);
          // HEVC is ATSC 3.0, whose sound is AC-4 even when the lineup leaves it out.
          const audio = String(ch.AudioCodec || '').toLowerCase().replace(/-/g, '') || (video === 'hevc' ? 'ac4' : '');
          resolve({ video, audio });
        } catch { resolve(null); }
      });
      res.on('error', () => resolve(null));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

async function probeCodecs(core, input, key) {
  if (input.lavfi || !input.url) return { video: '', audio: '' };
  if (codecsSeen.has(key)) return codecsSeen.get(key);
  const fromTuner = await tunerCodecs(input.url);
  if (fromTuner) { codecsSeen.set(key, fromTuner); return fromTuner; }
  const ffmpeg = findFfmpeg(core.settings);
  const probe = ffmpeg && path.join(path.dirname(ffmpeg), path.basename(ffmpeg).replace(/ffmpeg/i, 'ffprobe'));
  if (!probe || !fs.existsSync(probe)) return { video: '', audio: '' };
  const out = await new Promise((resolve) => execFile(probe, ['-v', 'error', ...(input.hls ? HLS_INPUT : []), '-probesize', '1000000', '-analyzeduration', '1000000',
    '-show_entries', 'stream=codec_type,codec_name', '-of', 'csv=p=0', input.url], { timeout: 8000, windowsHide: true },
  (err, o) => resolve(err ? '' : String(o))));
  const codecs = { video: '', audio: '' };
  for (const line of out.split(/\r?\n/)) { // e.g. "h264,video" / "ac4,audio" (ffprobe prints codec_name first)
    const [name = '', type = ''] = line.trim().split(',');
    if ((type === 'video' || type === 'audio') && !codecs[type]) codecs[type] = name;
  }
  if (codecs.video || codecs.audio) codecsSeen.set(key, codecs);
  return codecs;
}

let quickSync = null; // Promise<boolean>, checked once
function hasQuickSync(ffmpeg) {
  quickSync ||= new Promise((resolve) => execFile(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-t', '1',
    '-c:v', 'h264_qsv', '-f', 'null', '-'], { timeout: 20000, windowsHide: true }, (err) => resolve(!err)));
  return quickSync;
}

// -> { copy, video: ffmpeg video output options }. keyEvery: seconds between keyframes (live buffer pieces).
// silent: the sound can't be decoded (AC-4), so the picture plays with silence instead of failing.
const silentNoted = new Set();
// hevc: this player can show HEVC itself, so it needn't be converted.
async function videoPlan(core, input, key, keyEvery = 2, { hevc = false } = {}) {
  const codecs = await probeCodecs(core, input, key);
  // AC-4 sound: decoded by ffmpeg-ac4 in front (ac4.js) when it's here and hasn't kept failing on this channel.
  const ac4 = codecs.audio === 'ac4' && !input.lavfi && !input.hls && !ac4Tools.isBroken(key) ? ac4Tools.findAc4(core.settings) : null;
  const silent = !ac4 && UNDECODABLE_AUDIO.has(codecs.audio);
  if (ac4) return { ...(await pictureOptions(core, codecs, keyEvery, hevc)), silent: false, ac4 };
  if (silent && !silentNoted.has(key)) {
    silentNoted.add(key);
    core.note(`this channel's sound (${codecs.audio.toUpperCase()}, ATSC 3.0) can't be played yet, so it plays without sound`);
  }
  return { ...(await pictureOptions(core, codecs, keyEvery, hevc)), silent };
}

// -> { copy, video }: H.264 passes through, and so does HEVC when the player asked for it (hevc);
// anything else is converted to 8-bit H.264.
async function pictureOptions(core, codecs, keyEvery, hevc = false) {
  if (codecs.video.startsWith('h264') || (hevc && codecs.video === 'hevc')) return { copy: true, video: ['-c:v', 'copy'] };
  const keys = ['-force_key_frames', `expr:gte(t,n_forced*${keyEvery})`];
  // -pix_fmt: ATSC 3.0 sends 10-bit HEVC. Left as it is, that became 10-bit H.264 ("High 10"), which
  // TV chips can't play, and Quick Sync refused it outright ("Error opening output files: Invalid argument").
  // -a53cc 1: closed captions in the antenna video are carried into the converted picture, where the player reads them.
  if (await hasQuickSync(findFfmpeg(core.settings))) return { copy: false, video: ['-c:v', 'h264_qsv', '-pix_fmt', 'nv12', '-preset', 'veryfast', '-b:v', '6M', '-maxrate', '6M', '-a53cc', '1', ...keys] };
  return { copy: false, video: ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-crf', '22', '-maxrate', '6M', '-bufsize', '12M', '-a53cc', '1', ...keys] };
}

// A converted picture's options at 4 Mbps instead of 6 (movies and shows; see streamVideo).
function vodVideo(video) {
  return video.map((a) => (a === '6M' ? '4M' : a === '12M' ? '8M' : a));
}

// The ffmpeg-ac4 helper for a plan that needs one ({ cmd, args }), else null. input gets .pre so decodeArgs reads the pipe.
// key: the channel or file (which sound track it uses is remembered per key); note: the activity log.
function preFor(plan, input, { key, note = () => {}, ...opts } = {}) {
  if (!plan.ac4) return null;
  input.pre = true;
  const track = ac4Tools.trackFor(key);
  return { cmd: plan.ac4, args: ac4Tools.helperArgs(input.url, { ...opts, track }),
    unsupported: (e) => {
      const next = ac4Tools.nextTrack(key);
      note(next < 0 ? `AC-4: no sound track on ${input.title || key} can be decoded, so it plays without sound (${e})`
        : `AC-4: sound track ${track + 1} on ${input.title || key} can't be decoded yet (${e}); using track ${next + 1}`);
    } };
}

// Transcodes to H.264/AAC MPEG-TS that the built-in player can show. Over-the-air
// TV is usually MPEG-2 (which browsers can't decode), so this is always needed.
// hevc: the player shows HEVC itself (player.js, PLAYS_HEVC). Converting a 1080p HEVC episode took
// nearly all of a home server's CPU and still fell behind, so it stuttered all the way through.
async function streamVideo(core, req, res, input, { live, seek = 0, key, vod = false, hevc = false, onError = () => {} }) {
  const ffmpeg = findFfmpeg(core.settings);
  if (!ffmpeg) return send(res, 501, { error: 'ffmpeg is not installed, so the built-in player is unavailable.' });
  const plan = await videoPlan(core, input, key, 2, { hevc });
  const pre = preFor(plan, input, { live, seek, growing: input.growing, key, note: (m) => core.note(m) });
  // Converted movies and shows (often small HEVC files, ~2 Mbps): 4 Mbps is plenty, and lighter on the TV's Wi-Fi than 6.
  const video = vod && !plan.copy ? vodVideo(plan.video) : plan.video;
  const args = ['-hide_banner', '-loglevel', 'error', ...decodeArgs(input, { live, seek, copy: plan.copy, silent: plan.silent, vod }), ...video,
    ...(live ? ['-af', 'aresample=async=1'] : []), '-c:a', 'aac', '-ac', '2', '-b:a', '160k', '-f', 'mpegts', 'pipe:1']; // seamless audio, as in timeshift.js
  const proc = spawnPiped(ffmpeg, args, pre, { onHelperFailed: (e, how) => { if (ac4Tools.decoderTrouble(e, how) && ac4Tools.failed(key)) core.note(`AC-4 sound kept failing on ${input.title || key}, so it plays without sound: ${e}`); } });
  let err = '';
  proc.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
  res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Cache-Control': 'no-store' });
  proc.stdout.pipe(res);
  proc.on('close', (code) => { if (code && err) { core.note(`player: ${err.trim().split('\n').pop()}`); onError(err); } res.end(); });
  req.on('close', () => proc.kill());
}

// This PC's home-network addresses (what you'd type into the TV app). Skips VPNs, VMware and VirtualBox
// (Windows often names VirtualBox's just "Ethernet 2", so its default 192.168.56.x range is skipped too).
// Hyper-V is judged by address, not name: an *external* switch ("vEthernet (HA-External)") carries the
// PC's real home-network address, while the Default Switch and WSL use private 172.16-31.x ranges.
function lanAddresses() {
  return Object.entries(require('os').networkInterfaces())
    .filter(([name]) => !/vmware|virtualbox|loopback|vpn|tailscale|tapper|zerotier/i.test(name))
    .flatMap(([name, list]) => list.filter((a) => a.family === 'IPv4' && !a.internal
      && !/^(169\.254|192\.168\.56|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(a.address)
      && !(/vethernet|hyper-v|virtual|wsl/i.test(name) && /^172\.(1[6-9]|2\d|3[01])\./.test(a.address))).map((a) => a.address));
}

// ffmpeg's drawtext can't find fonts on Windows without fontconfig, so point it at one directly.
const FONT = ['C:\\Windows\\Fonts\\segoeui.ttf', 'C:\\Windows\\Fonts\\arial.ttf'].find((f) => fs.existsSync(f));
const label = (text) => FONT
  ? `,drawtext=fontfile='${FONT.replace(/\\/g, '/').replace(':', '\\:')}':text='${text.replace(/[':\\]/g, '')}':fontsize=48:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=12:x=(w-tw)/2:y=h-120`
  : '';

// Only this PC, the home network and the TV app may use the engine. A website open
// in a browser on the PC must not be able to set timers or delete recordings, so:
//  - Host must be an IP, localhost, a bare machine name or *.local (stops DNS rebinding)
//  - a web page's Origin must be on the home network; the TV app's file:// / null origin is allowed
const HOME_HOST = /^(localhost|127(\.\d+){3}|10(\.\d+){3}|192\.168(\.\d+){2}|172\.(1[6-9]|2\d|3[01])(\.\d+){2}|169\.254(\.\d+){2}|\[[0-9a-f:.]+\]|[a-z0-9-]+|[a-z0-9-]+\.local)$/i;
function checkCaller(req) {
  const host = String(req.headers.host || '').replace(/:\d+$/, '');
  if (!HOME_HOST.test(host)) return { ok: false };
  const origin = req.headers.origin;
  if (!origin) return { ok: true };
  if (origin === 'null') return { ok: true, cors: 'null' }; // packaged TV app pages can report a null origin
  let u;
  try { u = new URL(origin); } catch (_) { return { ok: false }; }
  if (!/^https?:$/.test(u.protocol)) return { ok: true, cors: origin }; // file://, app:// (TV app)
  return HOME_HOST.test(u.hostname) ? { ok: true, cors: origin } : { ok: false };
}

function playerInput(core, kind, id) {
  if (kind === 'live') {
    const ch = core.channels.find((c) => c.id === id);
    if (!ch) throw new Error('Channel not found');
    if (!ch.streamUrl) return { lavfi: `testsrc2=size=1280x720:rate=30${label(`${ch.number} ${ch.name}  (practice)`)}`, title: ch.name };
    return { url: ch.streamUrl, title: `${ch.number} ${ch.name}` };
  }
  const rec = core.recordings.find((r) => r.id === id);
  if (!rec) throw new Error('Recording not found');
  if (rec.simulated) return { lavfi: `testsrc2=size=1280x720:rate=30`, title: rec.title };
  // Still recording (Start over on a show being recorded): keep reading as the file grows.
  return { url: rec.file, title: rec.title, growing: rec.status === 'recording' };
}

// The video as it comes, without ffmpeg, for VLC on a TV (the backup player). A recording is
// the file itself (VLC can skip around in it); a channel or movie is passed through from the
// provider, so its address (with the IPTV login in it) stays on this machine. HLS streams are
// lists of pieces at other addresses, so VLC is sent to the real one instead.
// onStatus(code): the provider's answer, when it isn't a redirect (a refused login is set aside).
function relay(req, res, url, hops = 0, onStatus = () => {}) {
  const lib = url.startsWith('https:') ? require('https') : http;
  const up = lib.get(url, { headers: { 'User-Agent': 'VLC/3.0' } }, (r) => {
    if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location && hops < 5) {
      r.resume();
      return relay(req, res, new URL(r.headers.location, url).href, hops + 1, onStatus);
    }
    onStatus(r.statusCode);
    res.writeHead(r.statusCode, { 'Content-Type': r.headers['content-type'] || 'video/mp2t', 'Cache-Control': 'no-store' });
    r.pipe(res);
  });
  up.on('error', (e) => send(res, 502, { error: e.message }));
  req.on('close', () => up.destroy());
}

function sendFile(req, res, file) {
  fs.stat(file, (err, st) => {
    if (err) return send(res, 404, { error: 'Not found' });
    const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    const start = m && m[1] ? +m[1] : 0;
    const end = m && m[2] ? Math.min(+m[2], st.size - 1) : st.size - 1;
    if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
    res.writeHead(m ? 206 : 200, { 'Content-Type': /.mp4$/i.test(file) ? 'video/mp4' : 'video/mp2t', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, ...(m ? { 'Content-Range': `bytes ${start}-${end}/${st.size}` } : {}) });
    fs.createReadStream(file, { start, end }).pipe(res);
  });
}

function createServer(core) {
  const clients = new Set();
  // Check for Quick Sync now, so the first antenna channel doesn't wait on it (skipped under tests).
  if (!process.env.NODE_TEST_CONTEXT) { const ffmpeg = findFfmpeg(core.settings); if (ffmpeg) hasQuickSync(ffmpeg); }
  const tools = core.tools = new ToolInstaller(core);
  const auth = core.auth = new Auth(core);
  const peers = core.peers = new Peers(core, auth);
  // Family IPTV accounts (Settings > Status, 12 taps). The home server's secrets file is read on
  // each ask, so accounts added to it work without a restart.
  const family = core.family = new Family(core, { secretsFile: process.env.GTV_SECRETS_FILE || (process.platform === 'linux' ? '/etc/garystv/secrets.env' : null) });
  const sharing = core.sharing = new Sharing(core, peers);
  const alexa = core.alexa = new Alexa(core);
  const peerOnly = (req) => { if (!req.who.peer) throw new Error('Only for a linked GarysTV.'); return req.who.peer; };
  // A recording at the other place (sharing.js): changes go to it.
  const atPeer = (id, method, body) => {
    const at = remoteRecording(decodeURIComponent(id));
    if (!at) return null;
    sharing.forget(at.peerId);
    return peers.call(peers.find(at.peerId), method, `/api/recordings/${encodeURIComponent(at.recId)}`, body);
  };
  const diag = core.diag = new Diagnostics(core); // playback health: why live TV stuttered
  // Closed captions read out of finished recordings (live TV keeps them in the stream).
  core.captions = new Captions({
    ffmpeg: () => findFfmpeg(core.settings),
    dir: () => path.join(core.storage.localDir, '.captions'),
    find: (id) => core.recordings.find((r) => r.id === id),
    note: (m) => core.note(m),
  });
  const timeshift = core.timeshift = new Timeshift({
    health: diag,
    ffmpeg: () => findFfmpeg(core.settings),
    dir: () => path.join(core.storage.localDir, '.live-buffer'), // always this computer, even when recordings go to network storage
    minutes: () => core.settings.timeshiftMinutes || 30,
    note: (m) => core.note(m),
    // Watching uses a plan like recording does; the same channel on another plan if this one is busy.
    claim: (channelId, onBump) => {
      const ch = core.channels.find((c) => c.id === channelId);
      return ch && ch.streamUrl ? core.tuners.acquire(channelId, 'live', ch.name, onBump) : null;
    },
    unclaim: (lease) => core.tuners.release(lease.id),
    // A feed that keeps failing: the same network's feed on a favorites list showing the same thing now,
    // or for a cable channel the same channel under another listing or on another source.
    backup: (channelId, skip) => { const b = findBackup(core, channelId, skip); return b && b.channel; },
    switched: (channelId, from, to, cause) => {
      const name = (id) => { const c = core.channels.find((x) => x.id === id); return c ? `${c.number} ${c.name}` : id; };
      broadcast({ what: 'feed', channelId, from: name(from), to: name(to), cause }); // the TV says so (app.js)
    },
    silent: (channelId) => broadcast({ what: 'nosound', channelId }),
    // The provider turned the login away (busy on another app or device, which GarysTV can't see):
    // that login goes last for a few minutes, and the same channel on another login is tried.
    refused: (s, err) => {
      const ch = s.lease && s.lease.channel;
      if (!ch || !refusedError(err)) return false;
      core.tuners.refuse(ch.sourceId, (/(?:Server returned|HTTP error) (\d{3}[^\n]*)/i.exec(err) || [])[1] || '');
      return true;
    },
    otherLogin: (channelId, fromSourceId, skip) => core.tuners.otherLogin(channelId, fromSourceId, skip),
    input: async (channelId, s) => {
      if (!findFfmpeg(core.settings)) throw new Error('ffmpeg is not installed, so the built-in player is unavailable.');
      const input = playerInput(core, 'live', s && s.lease ? s.lease.channel.id : channelId);
      const key = input.url;
      if (input.url && /\.m3u8(\?|$)/i.test(input.url)) Object.assign(input, { url: await bestVariant(input.url), hls: true });
      const plan = await videoPlan(core, input, key);
      const pre = preFor(plan, input, { live: true, key, note: (m) => core.note(m) });
      const args = [...decodeArgs(input, { live: true, copy: plan.copy, silent: plan.silent }), ...plan.video];
      args.silent = plan.silent; // timeshift.js looks for a backup feed with sound
      if (pre) args.pre = { ...pre, failed: (e, how) => {
        if (!ac4Tools.decoderTrouble(e, how)) return; // the tuner stream dropped: retried as usual
        if (ac4Tools.failed(key)) core.note(`AC-4 sound kept failing on ${input.title || channelId}, so it plays without sound (or from a backup feed): ${e}`);
      } };
      return args;
    },
  });
  const broadcast = (msg) => { for (const c of clients) c.write(`data: ${JSON.stringify(msg)}\n\n`); };
  core.on('changed', (what) => broadcast({ what }));
  const arlo = core.arlo = new Arlo(core, broadcast);
  const vod = core.vod = new Vod(core);
  core.on('changed', (what) => { if (what === 'sources' || what === 'channels') vod.unify(); }); // does nothing unless the logins changed
  // Tapper IPTV sync (tapper-sync.js): where you stopped and watched episodes, through Google Drive.
  const tapperSync = core.tapperSync = new TapperSync(core, { env: () => family.env, timers: !process.env.NODE_TEST_CONTEXT });
  const tmdb = core.tmdb = new Tmdb(core);
  const trending = core.trending = new Trending(core, tmdb); // Movies/Shows > Trending, Home > Popular right now
  const quality = core.quality = new StreamQuality(core.store); // what played well here goes first
  const images = core.images = new Images(path.join(core.store.dir, 'images'), { ffmpeg: () => findFfmpeg(core.settings) });
  // Every few hours, the first screenful of every Movies and Shows category is looked up and its
  // posters kept, so a TV opening any category finds them already here. Gently: one category
  // every few seconds, and only while the lookups and downloads have caught up.
  const crawl = async () => {
    for (const kind of ['movies', 'shows']) {
      const cats = await vod.categories(kind).catch(() => []);
      for (const c of cats) {
        if (/adult|xxx|porn|18\s*\+/i.test(c.name)) continue;
        while (tmdb.warmQueue.length > 100 || images.queue.length > 200) await new Promise((r) => setTimeout(r, 5000));
        const list = await vod.items(kind, c.id).catch(() => null);
        if (list) withDetails(kind, list.slice(0, 60));
        await new Promise((r) => setTimeout(r, 4000));
      }
    }
  };
  let crawling = false;
  const crawlSoon = () => { if (crawling || !vod.providers().length) return; crawling = true; crawl().catch(() => {}).finally(() => { crawling = false; }); };
  if (!process.env.GTV_NO_CRAWL && !core.demo) {
    setTimeout(crawlSoon, 3 * 60000).unref();
    setInterval(crawlSoon, 12 * 3600000).unref();
    // What's trending, fetched again every few hours (it's only kept when it worked), with its posters.
    const trendSoon = () => trending.lists().then((l) => images.prefetch([...(l.tvDay || []), ...(l.movieDay || [])].map((e) => e.poster))).catch(() => {});
    setTimeout(trendSoon, 2 * 60000).unref();
    setInterval(trendSoon, 4 * 3600000 + 60000).unref();
    // Shows watched to the end: back on Continue watching when a new episode comes out.
    let checking = false;
    const newEpsSoon = () => { if (checking || !vod.providers().length) return; checking = true; vod.newEpisodes().then((r) => { if (r.added) core.note(`movies and shows: ${r.added} show${r.added > 1 ? 's have' : ' has'} a new episode`); }).catch(() => {}).finally(() => { checking = false; }); };
    setTimeout(newEpsSoon, 5 * 60000).unref();
    setInterval(newEpsSoon, 6 * 3600000).unref();
  }
  // Movies and shows as the TVs get them: what TMDb already told this server filled in (a
  // poster the provider didn't have, the rating, the year), and the rest of the list looked
  // up in the background with its posters, so every TV app has the same details ready.
  const filled = (kind, v) => {
    const t = tmdb.peek(kind, v.lookup || v.name, v.year);
    // TMDb's rating over the provider's: providers often round up or make them up (a 7.8 listed as 9).
    return t && t.status === 'found' ? { ...v, poster: v.poster || t.poster, rating: t.rating || v.rating, ratingFrom: t.rating ? 'tmdb' : v.rating ? 'provider' : '', year: v.year || t.year, ...(t.votes != null ? { votes: t.votes } : {}) } : v;
  };
  const withDetails = (kind, list, { rank = true } = {}) => {
    if (!Array.isArray(list)) return list;
    let out = list.map((v) => filled(kind, v));
    if (rank) out = quality.rank(out);
    tmdb.warm(kind, out.slice(0, 300).map((v) => ({ name: v.lookup || v.name, year: v.year })));
    images.prefetch(out.slice(0, 120).map((v) => v.poster));
    return out;
  };
  const kindOf = (id) => (String(id).startsWith('s~') ? 'shows' : 'movies');
  const sports = core.sports = new Sports(core); // My Teams (Settings, Home)
  core.on('changed', (what) => { if (what === 'sources') vod.cache.clear(); }); // new login or server: read the library again

  const routes = [
    ['GET', '/api/ping', () => ({ app: 'GarysTV', name: require('os').hostname(), platform: process.platform, addresses: lanAddresses() })], // TV app looks for this when searching the network
    ['GET', '/api/state', () => ({
      // The TMDb key itself stays on the server; screens only learn whether there is one.
      settings: { ...core.settings, tmdbKey: undefined, tmdbKeyFrom: tmdb.keySource(), alexaKey: undefined, googleClientSecret: undefined }, images: true, types: core.describeTypes(), sources: core.sources, guides: core.guides,
      // Not the stream addresses: the screens play through /stream, and IPTV ones hold the login.
      channels: core.channels.map(({ streamUrl, catchupUrl, ...c }) => c), // both hold the IPTV login
      guideChannels: core.guideData.channels.map(({ id, names, number, providerName }) => ({ id, names, number, providerName })),
      favGuides: core.store.read('favGuidesStatus', null), rules: core.rules, status: { ...core.status(), tools: tools.status(), platform: process.platform, version: VERSION, name: require('os').hostname() }, favLists: core.favLists,
    })],
    // Linked GarysTVs at other locations (peers.js).
    ['GET', '/api/peers', (q, b, p, req) => ({ ...peers.overview(), home: !!req.who.home })],
    ['POST', '/api/peers', async (q, b, p, req) => { const them = await peers.link(req, b); if (b.share) sharing.linked(); return them; }],
    ['POST', '/api/peers/allow', (q, b, p, req) => { if (!req.who.home) throw new Error('Only from this GarysTV\'s own home network.'); return peers.allowFrom(b.address); }],
    ['DELETE', '/api/peers/:id', async (q, b, p) => { await peers.unlink(p.id); core.tuners.remote.delete(p.id); sharing.forget(p.id); }],
    ['DELETE', '/api/peer/self', (q, b, p, req) => { const peer = peerOnly(req); peers.dropped(peer); core.tuners.remote.delete(peer.id); sharing.forget(peer.id); }],
    // Home and work sharing (sharing.js): plans in use and timers, lists and channel choices.
    ['POST', '/api/peer/beat', (q, b, p, req) => sharing.receive(peerOnly(req), b)],
    ['GET', '/api/peer/shared', (q, b, p, req) => { peerOnly(req); return sharing.shared(); }],
    ['POST', '/api/peer/yield', (q, b, p, req) => sharing.yieldPlan(peerOnly(req), b)],
    ['GET', '/api/peer/vod', (q, b, p, req) => { peerOnly(req); return sharing.sharedVod(); }],
    // Other locations (auth.js): the password they sign in with, and the devices signed in.
    ['GET', '/api/remote', (q, b, p, req) => ({ ...auth.overview(), home: req.who.home, me: req.who.login ? req.who.login.id : null })],
    ['PUT', '/api/remote/password', (q, b) => auth.setPassword(b.password)],
    ['DELETE', '/api/remote/logins/:id', (q, b, p) => auth.signOut(p.id)],
    ['DELETE', '/api/remote/logins', () => auth.signOut()],
    ['POST', '/api/favlists', (q, b) => core.addFavList(b)],
    ['PUT', '/api/favlists/:id', (q, b, p) => core.updateFavList(p.id, b)],
    ['DELETE', '/api/favlists/:id', (q, b, p) => core.removeFavList(p.id)],
    ['POST', '/api/favlists/:id/toggle', (q, b, p) => core.toggleFavChannel(p.id, String(b.channelId || ''), b.on)],
    // Movies and shows from IPTV providers (core/vod.js). kind: movies | shows
    // Tapper IPTV sync (Settings > Movies & Shows).
    ['GET', '/api/tapper-sync', () => tapperSync.overview()],
    ['PUT', '/api/tapper-sync/client', (q, b) => { core.updateSettings({ googleClientId: String(b.id || '').trim(), googleClientSecret: String(b.secret || '').trim() }); return tapperSync.overview(); }],
    ['POST', '/api/tapper-sync/signin', () => tapperSync.startSignIn()],
    ['POST', '/api/tapper-sync/now', () => tapperSync.sync()],
    ['DELETE', '/api/tapper-sync', () => { tapperSync.signOut(); return tapperSync.overview(); }],
    ['GET', '/api/vod', () => {
      const fav = vod.favoriteList();
      tmdb.warm('movies', fav.filter((f) => kindOf(f.id) === 'movies'));
      tmdb.warm('shows', fav.filter((f) => kindOf(f.id) === 'shows'));
      const cont = vod.continueList();
      images.prefetch([...fav, ...cont].map((v) => v.poster));
      return { providers: vod.providers().length, continue: cont, favorites: fav.map((f) => filled(kindOf(f.id), f)) };
    }],
    ['PUT', '/api/vod/favorite/:id', (q, b, p) => vod.setFavorite(decodeURIComponent(p.id), b.on !== false, b.item)],
    ['GET', '/api/vod/search', (q) => Promise.all(['movies', 'shows'].map((k) => vod.search(k, q.q))).then(([movies, shows]) => ({ movies: withDetails('movies', movies), shows: withDetails('shows', shows) }))],
    ['GET', '/api/vod/movie/:id', (q, b, p) => vod.movie(decodeURIComponent(p.id))],
    ['GET', '/api/vod/show/:id', (q, b, p) => vod.show(decodeURIComponent(p.id))],
    ['GET', '/api/tmdb', (q, b, p, req) => tmdb.lookup(q.kind, q.name, q.year, { local: !!req.who.peer && q.hop === '1' }).then((t) => { if (t.poster) images.prefetch([t.poster]); return t; })],
    ['GET', '/api/tmdb/watch', (q, b, p, req) => tmdb.watch(q.kind, q.id, { local: !!req.who.peer && q.hop === '1' })],
    ['POST', '/api/tmdb/clear', () => tmdb.clearCache()],
    ['GET', '/api/images', () => images.stats()],
    ['POST', '/api/images/clear', () => images.clear()],
    ['PUT', '/api/vod/progress/:id', (q, b, p) => vod.saveProgress(decodeURIComponent(p.id), b)],
    ['PUT', '/api/vod/watched/:id', (q, b, p) => vod.markWatched(decodeURIComponent(p.id), String(b.showId || ''), b.on !== false)],
    ['GET', '/api/vod/:kind/categories', (q, b, p) => vod.categories(p.kind)],
    // Movies/Shows > Top rated: the whole library, best rated first, within the years asked.
    ['GET', '/api/vod/:kind/top', async (q, b, p) => {
      const all = (await vod.library(p.kind)).map((x) => filled(p.kind, x.v));
      const tiers = quality.all;
      // With TMDb here, only TMDb's ratings count (the provider's are often inflated). The titles the
      // provider rates highest are looked up in the background, so the list fills in over a few minutes.
      const useTmdb = !!tmdb.keySource();
      if (useTmdb) {
        const want = all.filter((v) => v.ratingFrom !== 'tmdb' && v.rating > 0 && (!+q.from || +v.year >= +q.from) && (!+q.to || (+v.year && +v.year <= +q.to)))
          .sort((a, b) => b.rating - a.rating).slice(0, 600);
        tmdb.warm(p.kind, want.map((v) => ({ name: v.lookup || v.name, year: v.year })));
      }
      const best = topRated(useTmdb ? all.filter((v) => v.ratingFrom === 'tmdb') : all, { from: q.from, to: q.to, min: q.min, tier: (v) => quality.tier(v.id, tiers) });
      // Still best rated first, but what didn't play here drops to the bottom.
      const marked = best.map((v) => ({ ...v, q: quality.tier(v.id, tiers) }));
      return withDetails(p.kind, [...marked.filter((v) => v.q >= 0), ...marked.filter((v) => v.q < 0)], { rank: false });
    }],
    // Movies/Shows > Trending (core/trending.js): TMDb's trending titles that are in the library, then the rest.
    ['GET', '/api/vod/:kind/trending', async (q, b, p) => {
      const tiers = quality.all;
      const r = await trending.forLibrary(p.kind, await vod.library(p.kind), { pick: (l) => l.map((v) => ({ v, t: quality.tier(v.id, tiers) })).sort((x, y) => y.t - x.t)[0].v });
      const items = r.items.map((v) => (v.away ? v : { ...filled(p.kind, v), q: quality.tier(v.id, tiers) }));
      images.prefetch(items.slice(0, 60).map((v) => v.poster));
      return { ...r, items };
    }],
    ['GET', '/api/trending/lists', (q, b, p, req) => trending.lists({ local: !!req.who.peer && q.hop === '1' })],
    // Home > Popular right now: big games on national TV and trending shows on the guide now.
    ['GET', '/api/popular/now', () => trending.onNow().then((d) => { images.prefetch(d.items.map((x) => x.poster)); return d; })],
    ['GET', '/api/vod/:kind/category/:id', (q, b, p) => vod.items(p.kind, decodeURIComponent(p.id)).then((l) => withDetails(p.kind, l))],
    // With ids or start/count, part of it ({ total, rows }); without, all of it (older TV apps).
    ['GET', '/api/guide', (q) => {
      const from = +q.from || Date.now(), to = +q.to || Date.now() + 3 * 3600000;
      const g = q.ids == null && q.start == null && q.count == null ? core.getGuide(from, to)
        : core.guidePage(from, to, q.ids != null ? { ids: String(q.ids).split(',').filter(Boolean) } : { start: +q.start || 0, count: +q.count || 500 });
      const rows = Array.isArray(g) ? g : g && (g.rows || g.channels);
      if (Array.isArray(rows)) images.prefetch(rows.map((r) => r.logo)); // channel logos, kept here for every TV
      return g;
    }],
    ['GET', '/api/schedule', () => core.getSchedule()],
    ['GET', '/api/recordings', (q, b, p, req) => (req.who.peer ? core.getRecordings() : sharing.withShared(core.getRecordings()))],
    // My Recordings > Add a video or DVD (core/importer.js). Sending a file from a browser is /api/import/upload, below.
    ['GET', '/api/import', () => core.importer.overview()],
    ['POST', '/api/import', (q, b) => core.importer.addPath(b)],
    // Download a movie, an episode or a show from the provider's archive into My Recordings (importer.js).
    ['POST', '/api/download', (q, b) => core.importer.addDownload(b.id, b.item)],
    ['GET', '/api/search', (q) => {
      // Channels that played well here first; the same show on two channels, the better one first.
      const r = core.search(q.q), tiers = quality.all, t = (id) => quality.tier(id, tiers);
      return { ...r, channels: quality.rank(r.channels), programs: r.programs.sort((a, b) => a.start - b.start || t(b.channelId) - t(a.channelId)) };
    }],
    // How a viewing went (player.js): good | choppy | failed. An episode counts for its show too.
    ['POST', '/api/streams/result', (q, b) => { const r = quality.report(b.id, b.outcome); if (b.showId) quality.report(b.showId, b.outcome); return r; }],
    ['PUT', '/api/settings', (q, b) => core.updateSettings(b)],
    // Where recordings are saved (storage.js): network storage, or back to this computer.
    ['POST', '/api/storage/network', (q, b) => core.storage.connect(b)],
    ['POST', '/api/storage/local', (q, b) => core.storage.useLocal(b.dir)],
    ['GET', '/api/discover', () => hdhomerun.discover()],
    ['POST', '/api/sources', (q, b) => core.addSource(b)],
    ['PUT', '/api/sources/:id', (q, b, p) => core.updateSource(p.id, b)],
    ['DELETE', '/api/sources/:id', (q, b, p) => core.removeSource(p.id)],
    ['POST', '/api/sources/:id/scan', (q, b, p) => core.scanSource(p.id).then((r) => ({ info: r.info }))],
    ['POST', '/api/sources/:id/antenna-scan', (q, b, p) => hdhomerun.startAntennaScan(core.sources.find((s) => s.id === p.id).config)],
    ['GET', '/api/sources/:id/antenna-scan', (q, b, p) => hdhomerun.antennaScanStatus(core.sources.find((s) => s.id === p.id).config)],
    ['GET', '/api/backup', (q) => core.backup({ logins: q.logins === '1', version: VERSION })],
    ['POST', '/api/backup', (q, b) => core.restore(b)],
    ['POST', '/api/channels/renumber', (q, b) => core.renumberChannels(b)],
    ['PUT', '/api/channels/:id', (q, b, p) => core.updateChannel(decodeURIComponent(p.id), b)],
    ['POST', '/api/guides', (q, b) => core.addGuide(b)],
    ['PUT', '/api/guides/:id', (q, b, p) => { core.updateGuide(p.id, b); if (b.config) core.refreshSoon(); }],
    ['DELETE', '/api/guides/:id', (q, b, p) => core.removeGuide(p.id)],
    ['POST', '/api/guides/refresh', () => core.refreshGuides()],
    ['POST', '/api/guides/favorites', () => core.findFavGuides({ force: true })], // Settings > Guide: look again for favorites' listings
    ['POST', '/api/rules', (q, b) => core.addRule(b)],
    ['PUT', '/api/rules/:id', (q, b, p) => core.updateRule(p.id, b)],
    ['DELETE', '/api/rules/:id', (q, b, p) => core.removeRule(p.id)],
    ['POST', '/api/rules/:id/move', (q, b, p) => core.moveRule(p.id, b.delta)],
    ['POST', '/api/jobs/skip', (q, b) => core.skipJob(b.id, b.skip !== false)],
    ['POST', '/api/jobs/extend', (q, b) => core.extendJob(String(b.id || ''), b.minutes)],
    // { paused: true/false }: Pause / Resume a download (or a video being added), importer.js.
    ['PUT', '/api/recordings/:id', (q, b, p) => atPeer(p.id, 'PUT', b) || (b.paused !== undefined ? (b.paused ? core.importer.hold(p.id) : core.importer.unhold(p.id))
      : core.patchRecording(p.id, { position: b.position, watched: b.watched, saved: b.saved === undefined ? undefined : !!b.saved }))],
    ['GET', '/api/sports/leagues', () => sports.leagues()],
    ['GET', '/api/sports/teams', (q) => sports.teams(q.league)],
    ['GET', '/api/sports/games', () => sports.games()],
    // The hidden page: family IPTV accounts offered by tapper, and adding one here.
    ['POST', '/api/family/list', (q, b) => family.list(b.code)],
    ['POST', '/api/family/add', (q, b) => family.add(b.code, String(b.id || ''))],
    // The secret menu (Settings > Status, 12 taps): what's under the hood. Never a login or code.
    ['GET', '/api/secret', async () => {
      const chans = core.channels;
      return {
        name: require('os').hostname(), version: VERSION, platform: process.platform, node: process.version, uptimeS: Math.round(process.uptime()), addresses: lanAddresses(),
        sources: core.sources.map((s) => ({ name: s.name, type: s.type, enabled: s.enabled !== false, family: !!(s.config && s.config.family), firstNumber: (s.config && s.config.firstNumber) || '', streams: s.tunerCount || null,
          channels: chans.filter((c) => c.sourceId === s.id).length, info: s.info || '' })),
        update: core.appUpdater ? core.appUpdater.status() : null,
        family: await family.status(),
      };
    }],
    ['PUT', '/api/secret/family-server', (q, b) => { const v = String(b.server || '').trim(); core.updateSettings({ familyServer: v ? (/^https?:\/\//.test(v) ? v : `http://${v}${/:\d+$/.test(v) ? '' : ':5480'}`) : '' }); return { server: family.server }; }],
    ['GET', '/api/diag', () => diag.overview()], // Settings > Status > Playback health
    ['POST', '/api/diag/playback', (q, b, p, req) => diag.report(b, req.socket.remoteAddress)], // each TV, every 15s while playing
    ['POST', '/api/diag/tv-error', (q, b, p, req) => { core.note(`TV ${String(req.socket.remoteAddress || '').replace(/^::ffff:/, '')}: ${String((b && b.msg) || '').replace(/[\r\n]+/g, ' ').slice(0, 300)}`); }],
    ['POST', '/api/timeshift/release', (q, b) => timeshift.release(b.channelId, b.viewer)],
    ['POST', '/api/timeshift/leave', (q, b) => ({ stopped: timeshift.leave(String(b.viewer || '')) })], // a multiview tile closed: let go now
    // Multiview: which of these channels can be added as a tile right now. A channel already being
    // watched here (another tile) needs no new stream.
    ['GET', '/api/multiview/room', (q) => Object.fromEntries(String(q.ids || '').split(',').filter(Boolean).slice(0, 300).map((id) => {
      const r = core.tuners.room(id);
      return [id, timeshift.sessions.has(id) ? { ...r, ok: true, shared: true } : r];
    }).map(([id, r]) => [id, { ok: r.ok, paid: r.paid, shared: !!r.shared }]))],
    ['DELETE', '/api/recordings/:id', (q, b, p) => atPeer(p.id, 'DELETE') || core.deleteRecording(p.id)],
    ['POST', '/api/tools/:name/install', (q, b, p) => tools.install(p.name)],
    // Arlo cameras (core/arlo.js): Settings > Arlo, and Camera Keeper saying a motion clip has started.
    ['GET', '/api/arlo/cameras', () => arlo.cameras()],
    ['GET', '/api/arlo/clips', (q) => arlo.clips(q.camera, q.limit, q.account)], // Home > Cameras
    ['DELETE', '/api/arlo/clip', (q) => arlo.deleteClip(q.key)], // Home > Cameras > Delete
    ['POST', '/api/arlo/clip/star', (q, b) => arlo.starClip(b.key, b.on)], // Home > Cameras > Save
    ['POST', '/api/arlo/clips/bulk', (q, b) => arlo.bulkClips(b.keys, b.action)], // Home > Cameras > select several
    ['GET', '/api/arlo/storage', () => arlo.storage()], // Settings > Cameras > Storage
    ['POST', '/api/arlo/storage', (q, b) => arlo.setStorage(b)],
    ['POST', '/api/arlo/motion', (q, b) => arlo.motion(b)],
    ['POST', '/api/arlo/test', () => arlo.test()],
    ['POST', '/api/arlo/live', (q, b) => arlo.liveStart(b.camera)], // Home > Cameras > Watch live
    ['GET', '/api/arlo/live', (q) => arlo.liveState(q.camera)],
    // Updates: the Windows app's own (src/app-updates.js), or a home server's (core/server-updates.js).
    // Alexa (alexa.js): the relay is set here once; each screen passes its own relay id ({tv}).
    ['GET', '/api/alexa', () => alexa.overview()],
    ['PUT', '/api/alexa', (q, b) => alexa.save(b)],
    ['POST', '/api/alexa/pair', (q, b) => alexa.pair(b)],
    ['POST', '/api/alexa/status', (q, b) => alexa.status(b)],
    ['POST', '/api/alexa/unlink', (q, b) => alexa.unlink(b)],
    ['POST', '/api/alexa/next', (q, b) => alexa.next(b)], // long poll, up to ~25s
    // Settings > Status > Restart: stop and start GarysTV again from a TV, phone or the other location
    // (a stream that won't start, a stuck tuner). headless.js / main.js say how (core.restart).
    ['POST', '/api/restart', (q, b, p, req) => {
      if (!core.restart) throw new Error('This GarysTV can\'t restart itself. Restart it on the computer it runs on.');
      if (core.active.size && !b.force) throw new Error(`${core.active.size} recording${core.active.size === 1 ? ' is' : 's are'} in progress. Restart anyway to stop ${core.active.size === 1 ? 'it' : 'them'}.`);
      const from = req.who.peer ? `linked GarysTV ${req.who.peer.name || ''}`.trim() : String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
      core.note(`Restart asked for from ${from}${core.active.size ? ` (stopping ${core.active.size} recording${core.active.size === 1 ? '' : 's'})` : ''}.`);
      setTimeout(() => core.restart(), 500); // answer first
      return { restarting: true };
    }],
    ['GET', '/api/app-update', () =>(core.appUpdater ? core.appUpdater.status() : { supported: false })],
    ['POST', '/api/app-update/check', () => (core.appUpdater ? core.appUpdater.check() : null)],
    ['POST', '/api/app-update/install', () => { if (!core.appUpdater) throw new Error('This GarysTV has no updater.'); return core.appUpdater.install(); }],
    ['POST', '/api/external-play', async (q, b) => {
      const vlc = findVlc(core.settings);
      if (!vlc) throw new Error('VLC is not installed.');
      const input = b.kind === 'vod' ? await vod.input(b.id) : playerInput(core, b.kind, b.id);
      if (!input.url) throw new Error('Practice channels have no real video.');
      spawn(vlc, [input.url, '--fullscreen', `--meta-title=${input.title}`], { detached: true, stdio: 'ignore' }).unref();
    }],
  ];

  const compiled = routes.map(([method, pattern, fn]) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    return { method, re, keys, fn };
  });

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const q = Object.fromEntries(url.searchParams);
    // At home: as always. From another location: a linked GarysTV's key, or a device that signed in (auth.js).
    let who = (core.peers && core.peers.check(req)) || auth.check(req);
    // Camera Keeper's motion calls come from wherever it runs (another home, over the VPN):
    // let them in from its address, and only that call (core/arlo.js).
    if (!who.ok && url.pathname === '/api/arlo/motion' && req.method === 'POST' && arlo.fromKeeper(req)) who = { home: false, ok: true, keeper: true };
    req.who = who;
    // Another GarysTV linking with this one (from wherever it is): checked with this one's password (peers.js).
    if (url.pathname === '/api/peer/link' && req.method === 'POST' && !req.headers.origin) {
      try { return send(res, 200, peers.accept(req, await readBody(req))); } catch (e) { return send(res, e.status || 400, { error: e.message }); }
    }
    // Another GarysTV asking for a family IPTV account, with the family code (family.js).
    if (url.pathname === '/api/family/offer' && req.method === 'POST' && !req.headers.origin) {
      try { return send(res, 200, family.offer(req, await readBody(req))); } catch (e) { return send(res, e.status || 400, { error: e.message }); }
    }
    if (!who.home) {
      const origin = req.headers.origin;
      let sameSite = !origin;
      try { sameSite = sameSite || new URL(origin).host === req.headers.host; } catch (_) { /* odd origin */ }
      if (!sameSite) return send(res, 403, { error: 'Not allowed from this address' });
      if (url.pathname === '/api/login' && req.method === 'POST') {
        try {
          res.setHeader('Set-Cookie', auth.signIn(req, await readBody(req)));
          return send(res, 200, { ok: true });
        } catch (e) { return send(res, e.status || 400, { error: e.message }); }
      }
      if (!who.ok) {
        // The screens' own files aren't secret; the start page becomes the sign-in page.
        if (['/', '/index.html'].includes(url.pathname)) return fs.readFile(path.join(UI_DIR, 'login.html'), (err, data) => { res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' }); res.end(data); });
        if (url.pathname.startsWith('/api/') || /^\/(events|stream|direct|timeshift|peer|arlo|captions|img)\b/.test(url.pathname)) return send(res, 401, { error: 'Sign in first.', login: true });
      }
    }
    const caller = who.home ? checkCaller(req) : { ok: true };
    if (!caller.ok) return send(res, 403, { error: 'Not allowed from this address' });
    if (caller.cors) {
      res.setHeader('Access-Control-Allow-Origin', caller.cors);
      res.setHeader('Vary', 'Origin');
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '600' });
        return res.end();
      }
    }
    try {
      // Managing a linked GarysTV: everything for it is passed on (not by a linked one: no chains).
      const pm = /^\/peer\/([a-f0-9]+)(\/.*)$/.exec(url.pathname);
      if (pm) {
        if (who.peer) return send(res, 403, { error: 'Not allowed' });
        return peers.proxy(req, res, pm[1], pm[2] + url.search);
      }
      if (url.pathname === '/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        res.write(': hello\n\n');
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return;
      }
      // A poster, logo or guide picture, from this server's picture store (core/images.js).
      if (url.pathname === '/img') {
        try {
          const pic = await images.get(String(q.u || ''));
          return fs.readFile(pic.file, (err, data) => {
            if (err) return send(res, 404, { error: 'Not found' });
            res.writeHead(200, { 'Content-Type': pic.type, 'Cache-Control': 'max-age=2592000', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" });
            res.end(data);
          });
        } catch (_) { return send(res, 404, { error: 'Picture not available' }); }
      }
      // A motion clip for the pop-up, as pictures (core/arlo.js).
      if (url.pathname === '/arlo/view') return arlo.view(req, res, q.src, q.big === '1');
      if (url.pathname === '/arlo/live') return arlo.live(req, res, q.camera); // a camera live, as pictures
      if (url.pathname === '/arlo/thumb') return arlo.thumb(req, res, q.src); // a clip's picture (Home > Cameras)
      // Live TV buffer: the playlist (starts the buffer if needed) and its video pieces.
      const tsm = /^\/timeshift\/([^/]+)\/(live\.m3u8|seg\d+\.ts)$/.exec(url.pathname);
      if (tsm) {
        const channelId = decodeURIComponent(tsm[1]);
        if (tsm[2] === 'live.m3u8') await timeshift.open(channelId, q.v);
        const file = timeshift.file(channelId, tsm[2]);
        // A missing piece is the buffer restarting, not the network (playback health).
        const missing = () => { if (tsm[2] !== 'live.m3u8') diag.pieceMissing(channelId); return send(res, 404, { error: 'Not found' }); };
        if (!file) return missing();
        return fs.readFile(file, (err, data) => {
          if (err) return missing();
          res.writeHead(200, tsm[2] === 'live.m3u8'
            ? { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' }
            : { 'Content-Type': 'video/mp2t', 'Cache-Control': 'max-age=3600' });
          res.end(data);
        });
      }
      // A recording's captions, as WebVTT. 202 while they're still being read out of it.
      const cc = /^\/captions\/rec\/([^/]+)$/.exec(url.pathname);
      if (cc) {
        const r = core.captions.get(decodeURIComponent(cc[1]));
        if (r.status === 'pending') return send(res, 202, { pending: true });
        res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(r.status === 'ready' ? r.text : 'WEBVTT\n');
      }
      // A recording at the other place (sharing.js): played from there, through here.
      const far = /^\/(direct|stream)\/rec\/(~[^/]+)$/.exec(url.pathname);
      if (far) {
        const at = remoteRecording(decodeURIComponent(far[2]));
        if (!at) return send(res, 404, { error: 'Not found' });
        return peers.proxy(req, res, at.peerId, `/${far[1]}/rec/${encodeURIComponent(at.recId)}${url.search}`);
      }
      const d = /^\/direct\/(live|rec|vod)\/([^/]+)$/.exec(url.pathname);
      if (d) {
        const lease = leaseFor(core, req, d[1], decodeURIComponent(d[2]));
        const input = d[1] === 'vod' ? await vod.input(decodeURIComponent(d[2]), lease && lease.sourceId) : playerInput(core, d[1], lease && lease.channel ? lease.channel.id : decodeURIComponent(d[2]));
        if (!input.url) return send(res, 404, { error: 'Practice channels have no real video.' });
        if (d[1] === 'rec') return sendFile(req, res, input.url);
        if (/\.m3u8(\?|$)/i.test(input.url)) { res.writeHead(302, { Location: input.url }); return res.end(); }
        return relay(req, res, input.url, 0, (code) => { if (lease && refusedError(code)) core.tuners.refuse(lease.sourceId || (lease.channel && lease.channel.sourceId), `HTTP ${code}`); });
      }
      const m = /^\/stream\/(live|rec|vod)\/([^/]+)$/.exec(url.pathname);
      if (m) {
        const lease = leaseFor(core, req, m[1], decodeURIComponent(m[2]));
        const input = m[1] === 'vod' ? await vod.input(decodeURIComponent(m[2]), lease && lease.sourceId) : playerInput(core, m[1], lease && lease.channel ? lease.channel.id : decodeURIComponent(m[2]));
        const key = input.url;
        if (input.url && /\.m3u8(\?|$)/i.test(input.url)) Object.assign(input, { url: await bestVariant(input.url), hls: true });
        // A refused login is set aside, so the TV's retry (or the next try) uses another login.
        const onError = (err) => { if (lease && refusedError(err)) core.tuners.refuse(lease.sourceId || (lease.channel && lease.channel.sourceId), (/(?:Server returned|HTTP error) (\d{3}[^\n]*)/i.exec(err) || [])[1] || ''); };
        return streamVideo(core, req, res, input, { live: m[1] === 'live', vod: m[1] === 'vod', seek: +q.t || 0, key, hevc: m[1] === 'vod' && q.hevc === '1', onError });
      }

      // A video sent from a browser, as the request body (it can be gigabytes, so it isn't read into memory).
      if (url.pathname === '/api/import/upload' && req.method === 'POST') return send(res, 200, await core.importer.addUpload(req, q.name, q.title));
      if (url.pathname.startsWith('/api/')) {
        for (const r of compiled) {
          const hit = r.method === req.method && r.re.exec(url.pathname);
          if (!hit) continue;
          const params = Object.fromEntries(r.keys.map((k, i) => [k, hit[i + 1]]));
          const body = ['POST', 'PUT'].includes(req.method) ? await readBody(req, url.pathname === '/api/backup' ? 50e6 : 1e6) : {}; // a backup can be big
          return send(res, 200, await r.fn(q, body, params, req));
        }
        return send(res, 404, { error: 'Not found' });
      }

      // Static screens
      const lib = { '/lib/mpegts.js': MPEGTS, '/lib/hls.js': HLSJS }[url.pathname];
      const file = lib || path.join(UI_DIR, path.normalize(url.pathname === '/' ? 'index.html' : url.pathname).replace(/^(\.\.[\\/])+/, ''));
      if (!file.startsWith(UI_DIR) && !lib) return send(res, 403, { error: 'Forbidden' });
      fs.readFile(file, (err, data) => {
        if (err) return send(res, 404, { error: 'Not found' });
        res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
        res.end(data);
      });
    } catch (e) {
      send(res, e.status || 400, { error: e.message });
    }
  });
}

// A plan for a channel or movie that isn't through the live buffer (VLC, movies, the older
// player), given back when the stream ends. Recordings and practice channels need none.
function leaseFor(core, req, kind, id) {
  let lease = null;
  if (kind === 'vod') {
    let srcId = String(id).split('~')[1];
    if (!String(id).startsWith('c~')) srcId = core.vod.provider(srcId).id; // its login may be off or removed
    const what = String(id).startsWith('c~') ? 'Start over' : 'a movie';
    const opts = { alt: !String(id).startsWith('c~') }; // Start over plays from the channel's own login
    try {
      lease = core.tuners.acquireSource(srcId, what, () => req.destroy(), opts);
    } catch (e) {
      // The plan is busy with the live buffer this TV just left (Start over from live): let it go.
      const viewer = new URL(req.url, 'http://x').searchParams.get('v');
      if (e.status !== 409 || !core.timeshift || !(core.timeshift.leave(viewer) || core.timeshift.stopIdle())) throw e;
      lease = core.tuners.acquireSource(srcId, what, () => req.destroy(), opts);
    }
  } else if (kind === 'live') {
    const ch = core.channels.find((c) => c.id === id);
    if (!ch || !ch.streamUrl) return null;
    lease = core.tuners.acquire(id, 'live', ch.name, () => req.destroy());
  } else return null;
  req.on('close', () => core.tuners.release(lease.id));
  return lease;
}

module.exports = { createServer, sourceTypes, _test: { videoPlan, decodeArgs, preFor, vodVideo } };
