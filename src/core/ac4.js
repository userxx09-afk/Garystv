// ATSC 3.0 (NextGen TV) antenna channels send Dolby AC-4 sound, which regular ffmpeg can't decode.
// ffmpeg-ac4 (tools/ffmpeg-ac4) is a small ffmpeg with an AC-4 decoder, shipped with the app. On
// those channels it runs in front of the normal ffmpeg: it copies the picture, turns the sound
// into AC-3 and pipes the stream on. If it keeps failing on a channel, that channel goes back to
// playing without sound (and the live buffer then looks for an internet feed with sound).
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { RECONNECT } = require('./hls');

const EXE = process.platform === 'win32' ? 'ffmpeg-ac4.exe' : 'ffmpeg-ac4';

function findAc4(settings = {}) {
  if (process.env.GTV_NO_AC4) return null;
  const places = [
    settings.ffmpegAc4Path,
    process.resourcesPath && path.join(process.resourcesPath, 'ffmpeg-ac4', EXE), // Windows app (electron-builder extraResources)
    path.join(__dirname, '..', '..', 'bin', EXE), // home server (/opt/garystv/bin)
    path.join(__dirname, '..', '..', 'build', 'ffmpeg-ac4', process.platform === 'win32' ? 'win' : 'linux', EXE), // a local build
  ];
  return places.find((p) => p && fs.existsSync(p)) || null;
}

// The helper's command line: input (as ffmpeg would open it) -> MPEG-TS on stdout, picture copied, sound AC-3.
function helperArgs(url, { live = false, seek = 0, growing = false } = {}) {
  return ['-hide_banner', '-loglevel', 'error', '-nostats',
    ...(seek > 0 ? ['-ss', String(seek)] : []),
    // AC-4 needs a little more of the stream than AC-3 to know its layout; 1 MB is about half a second.
    ...(live ? ['-probesize', '1000000', '-analyzeduration', '1000000', '-fflags', '+nobuffer'] : []),
    ...(growing ? ['-follow', '1', '-rw_timeout', '20000000'] : []),
    ...(/^https?:/i.test(url) ? RECONNECT : []), // as the normal ffmpeg does for a channel
    '-i', url, '-map', '0:v:0', '-map', '0:a:0', '-c:v', 'copy', '-c:a', 'ac3', '-b:a', '384k', '-f', 'mpegts', 'pipe:1'];
}

// A helper that stopped with an AC-4 decoding problem, or before sending anything (not just a dropped tuner stream).
// The tuner saying no ("Server returned 5XX": ATSC 3.0 channels often fail to tune for a while) is
// never the decoder's fault, so it doesn't count, however early.
const TUNER = /server returned|connection (refused|reset|timed out)|timed out|i\/o error|end of file|network is unreachable/i;
const decoderTrouble = (stderr, { early = false } = {}) => {
  const e = String(stderr || '');
  if (TUNER.test(e)) return false;
  return early || /ac-?4|assertion|decod|protocol not found/i.test(e);
};

// Per channel: AC-4 decoding failures; 2 within 3 minutes and the channel plays silent until restart.
const FAILS = 2, FAILS_MS = 3 * 60000;
const failures = new Map(); // key -> [time]
const broken = new Set();
function failed(key, now = Date.now()) {
  const list = [...(failures.get(key) || []).filter((t) => now - t < FAILS_MS), now];
  failures.set(key, list);
  if (list.length >= FAILS) broken.add(key);
  return broken.has(key);
}
const isBroken = (key) => broken.has(key);

// Starts ffmpeg; with pre ({ cmd, args }), the helper first, its output piped into ffmpeg's input.
// The two live and die together. onHelperFailed(stderr, { early }): the helper stopped by itself with an error.
function spawnPiped(cmd, args, pre, { onHelperFailed = () => {} } = {}) {
  if (!pre) return spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const helper = spawn(pre.cmd, pre.args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const proc = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let err = '', ended = false, sent = false;
  helper.stderr.on('data', (d) => { err = (err + d).slice(-1000); });
  helper.stdout.once('data', () => { sent = true; });
  helper.stdout.on('error', () => {});
  proc.stdin.on('error', () => {}); // ffmpeg quit first (EPIPE)
  helper.stdout.pipe(proc.stdin);
  helper.on('error', (e) => { err = e.message; });
  helper.on('close', (code) => {
    // early: it never sent anything (couldn't open the channel at all), which retrying won't fix.
    if (!ended && code !== 0) onHelperFailed(err.trim().split('\n').pop() || `exit ${code}`, { early: !sent });
    // Its output ending is the end of ffmpeg's input, so ffmpeg finishes up and stops by itself.
  });
  proc.on('close', () => { ended = true; helper.kill('SIGKILL'); });
  proc.helper = helper;
  return proc;
}

module.exports = { spawnPiped, findAc4, helperArgs, decoderTrouble, failed, isBroken, _reset: () => { failures.clear(); broken.clear(); } };
