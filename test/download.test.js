// Download (Movies, Shows, the Guide): the provider's video saved into My Recordings (importer.js),
// on a free stream only, giving way to anyone who wants to watch (tuners.js).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const { Importer } = require('../src/core/importer');
const { Tuners } = require('../src/core/tuners');
const { findFfmpeg } = require('../src/core/tools');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gtv-dl-'));
const ffmpeg = findFfmpeg();

// Just enough of the engine: one IPTV plan with one stream, and a movie at `url`.
function fakeCore(dir, url) {
  let recs = [];
  const core = {
    settings: {}, notes: [], inputs: 0,
    sources: [{ id: 'src1', type: 'xtream', name: 'Plan', enabled: true, config: { servers: 'http://p', username: 'u' } }],
    channels: [{ id: 'src1:5', sourceId: 'src1', name: 'News', streamUrl: 'http://p/live/5' }],
    get recordings() { return recs; },
    store: { read: (k, d) => d, write: (k, v) => { if (k === 'recordings') recs = v; } },
    storage: { recordDir: () => dir, localDir: dir },
    note: (m) => core.notes.push(m), changed: () => {}, emit: () => {},
    patchRecording: (id, p) => { recs = recs.map((r) => (r.id === id ? { ...r, ...p } : r)); },
    vod: {
      provider: (id) => { if (id !== 'src1') throw new Error('That IPTV provider is no longer set up.'); return core.sources[0]; },
      input: async () => { core.inputs++; return { url, title: '' }; },
    },
  };
  core.tuners = new Tuners(core);
  return core;
}
const rec = (core, id) => core.recordings.find((x) => x.id === id);
const until = async (fn, ms = 60000) => {
  for (let t = 0; t < ms; t += 100) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('timed out');
};

test('a download only takes a free stream; watching takes it back, a recording too', () => {
  const core = fakeCore(tmp(), 'http://x');
  const t = core.tuners;
  let bumped = 0;
  const dl = t.acquireDownload('src1', 'The Movie', () => bumped++);
  assert.throws(() => t.acquireDownload('src1', 'Another'), /in use.*downloading The Movie/);
  // Watching a channel on the same plan: the download lets go.
  const live = t.acquire('src1:5', 'live', 'News');
  assert.strictEqual(bumped, 1);
  assert.ok(!t.uses.has(dl.id));
  assert.throws(() => t.acquireDownload('src1', 'The Movie'), /in use/); // waits while someone watches
  t.release(live.id);
  // A movie too.
  t.acquireDownload('src1', 'The Movie', () => bumped++);
  t.acquireSource('src1', 'a movie');
  assert.strictEqual(bumped, 2);
  assert.match(t.overview()[0].using[0], /^Watching/);
});

test('only movies, episodes and archived shows can be downloaded, once each', () => {
  const core = fakeCore(tmp(), 'http://x');
  const imp = new Importer(core);
  imp.next = () => {}; // don't start it
  assert.throws(() => imp.addDownload('s~src1~9', { title: 'A show' }), /Only a movie/);
  assert.throws(() => imp.addDownload('m~gone~1~mp4', { title: 'X' }), /no longer set up/);
  const a = imp.addDownload('e~src1~77~mkv', { title: 'Some Show', subtitle: 'Pilot', season: 1, episode: 2, poster: 'http://p/i.jpg' });
  const r = rec(core, a.id);
  assert.strictEqual(path.basename(r.file), 'Some Show - S01E02.mp4');
  assert.strictEqual(path.basename(path.dirname(r.file)), 'Some Show'); // one folder per show in My Recordings
  assert.deepStrictEqual([r.imported, r.channelName, r.subtitle, r.season, r.episode, r.source.vod], ['download', 'Download', 'Pilot', 1, 2, 'e~src1~77~mkv']);
  assert.ok(!JSON.stringify(r).includes('password'));
  const again = imp.addDownload('e~src1~77~mkv', { title: 'Some Show' });
  assert.ok(again.already);
  assert.strictEqual(core.recordings.length, 1);
  const m = imp.addDownload('m~src1~5~mp4', { title: 'Big Movie', year: '1999' });
  assert.strictEqual(path.basename(rec(core, m.id).file), 'Big Movie (1999).mp4');
});

test('a movie downloads into My Recordings, waiting for the stream and starting again after giving it up', { skip: !ffmpeg && 'ffmpeg not installed', timeout: 120000 }, async () => {
  const src = tmp(), out = tmp();
  const movie = path.join(src, 'movie.mp4');
  execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=6', '-f', 'lavfi', '-i', 'sine=duration=6',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', movie]);
  // The "provider": sends the movie slowly, so the download is still going when someone starts watching.
  const data = fs.readFileSync(movie);
  const server = http.createServer((req, res) => {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const from = m ? +m[1] : 0, to = m && m[2] ? +m[2] + 1 : data.length;
    res.writeHead(m ? 206 : 200, { 'Content-Type': 'video/mp4', 'Content-Length': to - from, 'Accept-Ranges': 'bytes', ...(m ? { 'Content-Range': `bytes ${from}-${to - 1}/${data.length}` } : {}) });
    let i = from;
    const tick = setInterval(() => { if (i >= to) { clearInterval(tick); res.end(); return; } res.write(data.subarray(i, i = Math.min(to, i + 16384))); }, 20);
    req.on('close', () => clearInterval(tick));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const core = fakeCore(out, `http://127.0.0.1:${server.address().port}/movie/u/p/5.mp4`);
    const imp = new Importer(core);
    const watching = core.tuners.acquire('src1:5', 'live', 'News'); // the plan's one stream is in use
    imp.pause = (ms) => new Promise((r) => setTimeout(r, 200)); // don't wait a minute in a test
    const { id } = imp.addDownload('m~src1~5~mp4', { title: 'Test Movie', duration: 6 });
    await until(() => (rec(core, id).waiting || '').startsWith('Waiting for a free stream'));
    assert.strictEqual(core.inputs, 0);
    core.tuners.release(watching.id);
    await until(() => core.inputs === 1 && [...core.tuners.uses.values()].some((u) => u.kind === 'dl'));
    await new Promise((r) => setTimeout(r, 300));
    const again = core.tuners.acquire('src1:5', 'live', 'News'); // someone sits down to watch: it gives way
    await until(() => /Paused/.test(rec(core, id).waiting || ''));
    core.tuners.release(again.id);
    const r = await until(() => rec(core, id).status !== 'importing' && rec(core, id));
    assert.strictEqual(r.status, 'complete', r.error);
    assert.ok(core.inputs >= 2, 'started again');
    assert.ok(fs.existsSync(r.file) && !fs.existsSync(`${r.file}.part`));
    const secs = (r.finishedAt - r.recordedAt) / 1000;
    assert.ok(secs > 5 && secs < 7, `length ${secs}`);
    assert.strictEqual(r.waiting, null);
    assert.strictEqual(core.tuners.uses.size, 0, 'the stream is given back');
  } finally { server.close(); }
});

test('a download can be paused (freeing its stream), resumed, and cancelled (deleting what was saved)', { skip: !ffmpeg && 'ffmpeg not installed', timeout: 120000 }, async () => {
  const src = tmp(), out = tmp();
  const movie = path.join(src, 'movie.mp4');
  execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=6', '-f', 'lavfi', '-i', 'sine=duration=6',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', movie]);
  const data = fs.readFileSync(movie);
  const server = http.createServer((req, res) => { // sends it slowly, so it's still going when paused
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const from = m ? +m[1] : 0, to = m && m[2] ? +m[2] + 1 : data.length;
    res.writeHead(m ? 206 : 200, { 'Content-Type': 'video/mp4', 'Content-Length': to - from, 'Accept-Ranges': 'bytes', ...(m ? { 'Content-Range': `bytes ${from}-${to - 1}/${data.length}` } : {}) });
    let i = from;
    const tick = setInterval(() => { if (i >= to) { clearInterval(tick); res.end(); return; } res.write(data.subarray(i, i = Math.min(to, i + 16384))); }, 20);
    req.on('close', () => clearInterval(tick));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const core = fakeCore(out, `http://127.0.0.1:${server.address().port}/movie/u/p/5.mp4`);
    const imp = new Importer(core);
    imp.pause = () => new Promise((r) => setTimeout(r, 200));
    const downloading = () => [...core.tuners.uses.values()].some((u) => u.kind === 'dl');
    const { id } = imp.addDownload('m~src1~5~mp4', { title: 'Test Movie', duration: 6 });
    const file = rec(core, id).file;
    await until(() => downloading() && fs.existsSync(`${file}.part`));
    await imp.hold(id);
    await until(() => !imp.busy);
    assert.strictEqual(rec(core, id).paused, true);
    assert.strictEqual(rec(core, id).status, 'importing', 'paused, not failed');
    assert.ok(!downloading(), 'the stream is free while paused');
    assert.ok(fs.existsSync(`${file}.part`), 'what was saved is kept for Resume');
    // A restart keeps it paused.
    const imp2 = new Importer(core);
    imp2.resume();
    assert.ok(!imp2.busy && !imp2.queue.length);
    // Resume: it starts again and finishes.
    const inputs = core.inputs;
    imp.unhold(id);
    const r = await until(() => rec(core, id).status !== 'importing' && rec(core, id));
    assert.strictEqual(r.status, 'complete', r.error);
    assert.ok(core.inputs > inputs);
    assert.ok(fs.existsSync(r.file));
    // Cancel while downloading: the partial file goes, and the stream is given back.
    const two = imp.addDownload('e~src1~9~mp4', { title: 'Other', season: 1, episode: 1, duration: 6 });
    const file2 = rec(core, two.id).file;
    await until(() => downloading() && fs.existsSync(`${file2}.part`));
    await imp.cancel(two.id);
    await until(() => !imp.busy);
    assert.ok(!fs.existsSync(`${file2}.part`) && !fs.existsSync(file2));
    assert.ok(!downloading());
    // Cancel while paused.
    const three = imp.addDownload('e~src1~10~mp4', { title: 'Other', season: 1, episode: 2, duration: 6 });
    await until(() => downloading());
    await imp.hold(three.id);
    await until(() => !imp.busy);
    await imp.cancel(three.id);
    assert.ok(!fs.existsSync(`${rec(core, three.id).file}.part`));
  } finally { server.close(); }
});

// ---------- carrying on ----------
const probeJson = (f, args) => JSON.parse(execFileSync(ffmpeg.replace(/ffmpeg(\.exe)?$/i, (m, x) => `ffprobe${x || ''}`), ['-v', 'error', ...args, '-of', 'json', f], { maxBuffer: 5e7 }));

// A 20 s movie with key frames every second or so, and a provider that sends it slowly and can be broken.
async function provider(ext, codec = ['-c:v', 'libx264', '-preset', 'veryfast', '-bf', '2', '-pix_fmt', 'yuv420p']) {
  const movie = path.join(tmp(), `movie.${ext}`);
  execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=20', '-f', 'lavfi', '-i', 'sine=duration=20',
    ...codec, '-g', '30', '-c:a', 'aac', ...(ext === 'mp4' ? ['-movflags', '+faststart'] : []), movie]);
  const data = fs.readFileSync(movie);
  const p = { sent: 0, broken: false, movie };
  const socks = new Set();
  const server = http.createServer((req, res) => {
    if (p.broken) { res.writeHead(404); return res.end(); }
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const from = m ? +m[1] : 0, to = m && m[2] ? +m[2] + 1 : data.length;
    res.writeHead(m ? 206 : 200, { 'Content-Type': 'video/mp4', 'Content-Length': to - from, 'Accept-Ranges': 'bytes', ...(m ? { 'Content-Range': `bytes ${from}-${to - 1}/${data.length}` } : {}) });
    let i = from;
    const step = Math.ceil(data.length / 150);
    const tick = setInterval(() => { if (i >= to) { clearInterval(tick); res.end(); return; } const n = Math.min(to, i + step); res.write(data.subarray(i, n)); p.sent += n - i; i = n; }, 20);
    req.on('close', () => clearInterval(tick));
  });
  server.on('connection', (s) => { socks.add(s); s.on('close', () => socks.delete(s)); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  p.breakIt = () => { p.broken = true; for (const s of socks) s.destroy(); };
  p.close = () => { for (const s of socks) s.destroy(); server.close(); };
  p.url = `http://127.0.0.1:${server.address().port}/movie.${ext}`;
  return p;
}
const saved = (file) => { try { return fs.readdirSync(`${file}.part`).filter((n) => n.endsWith('.ts')).length; } catch (_) { return 0; } };
function whole(file) { // every frame there once, in order, with the sound all the way
  const v = probeJson(file, ['-select_streams', 'v', '-show_entries', 'frame=pts_time']).frames.map((f) => +f.pts_time);
  const gaps = v.slice(1).map((t, i) => t - v[i]);
  assert.ok(Math.abs(v.length - 500) <= 1, `${v.length} frames of 500`);
  assert.ok(gaps.every((g) => g > 0.02 && g < 0.08), `frame gaps ${Math.min(...gaps)}..${Math.max(...gaps)}`);
  const a = probeJson(file, ['-select_streams', 'a', '-show_entries', 'packet=pts_time']).packets.map((x) => +x.pts_time);
  assert.ok(a[a.length - 1] > 19.7 && a[a.length - 1] < 20.2, `sound ends at ${a[a.length - 1]}`);
  assert.ok(a.slice(1).every((t, i) => t - a[i] < 0.15), `sound gap ${Math.max(...a.slice(1).map((t, i) => t - a[i]))}`);
}
const skip = !ffmpeg && 'ffmpeg not installed';
const fast = (core) => { const imp = new Importer(core); imp.pieceSecs = 1; imp.keepFree = 0; imp.pause = () => new Promise((r) => setTimeout(r, 100)); return imp; };

for (const [name, ext, codec] of [['MP4', 'mp4'], ['MKV', 'mkv'], ['a converted video', 'mkv', ['-c:v', 'mpeg4', '-q:v', '5']]]) {
  test(`a failed download carries on from where it stopped: ${name}`, { skip, timeout: 120000 }, async () => {
    const p = await provider(ext, codec);
    try {
      const core = fakeCore(tmp(), p.url);
      const imp = fast(core);
      const { id } = imp.addDownload(`m~src1~5~${ext}`, { title: 'Test Movie', duration: 20 });
      const file = rec(core, id).file;
      // Paused twice, then the provider breaks.
      for (const n of [3, 6]) {
        await until(() => saved(file) >= n);
        await imp.hold(id);
        await until(() => !imp.busy);
        imp.unhold(id);
      }
      await until(() => saved(file) >= 9);
      p.breakIt();
      await until(() => rec(core, id).status !== 'importing');
      if (rec(core, id).status === 'complete') assert.fail(`cut off, but called complete: ${(rec(core, id).finishedAt - rec(core, id).recordedAt) / 1000} s`);
      assert.ok(saved(file) >= 8, 'the pieces are kept');
      await assert.doesNotReject(async () => imp.resume()); // a restart leaves it failed
      assert.strictEqual(rec(core, id).status, 'failed');
      p.broken = false;
      p.sent = 0;
      // Downloading it again is the same as Resume: no second copy.
      const again = imp.addDownload(`m~src1~5~${ext}`, { title: 'Test Movie' });
      assert.ok(again.resumed && again.id === id && core.recordings.length === 1);
      const r = await until(() => rec(core, id).status !== 'importing' && rec(core, id));
      assert.strictEqual(r.status, 'complete', r.error);
      assert.strictEqual(r.error, null);
      assert.ok(p.sent < fs.statSync(p.movie).size * 0.85, `only the rest is fetched (${p.sent} of ${fs.statSync(p.movie).size})`);
      whole(r.file);
      assert.ok(!fs.existsSync(`${r.file}.part`));
    } finally { p.close(); }
  });
}

test('a full disk: the download waits, keeps what it has, and carries on when there is room', { skip, timeout: 120000 }, async () => {
  const p = await provider('mp4');
  try {
    const core = fakeCore(tmp(), p.url);
    const imp = fast(core);
    let free = 100;
    imp.keepFree = 10;
    imp.diskFree = () => free;
    const { id } = imp.addDownload('m~src1~5~mp4', { title: 'Big Movie', duration: 20 });
    const file = rec(core, id).file;
    await until(() => saved(file) >= 4);
    free = 5;
    await until(() => /disk is full/.test(rec(core, id).waiting || ''));
    assert.strictEqual(rec(core, id).status, 'importing', 'not failed');
    assert.strictEqual(core.tuners.uses.size, 0, 'its stream is free meanwhile');
    assert.ok(saved(file) >= 3);
    free = 15; // room, but barely: not on and off again
    await new Promise((r) => setTimeout(r, 400));
    assert.match(rec(core, id).waiting, /disk is full/);
    free = 1000; // enough to carry on, not enough for a second copy: the pieces go as they're read
    const r = await until(() => rec(core, id).status !== 'importing' && rec(core, id));
    assert.strictEqual(r.status, 'complete', r.error);
    whole(r.file);
  } finally { p.close(); }
});

test('one that failed: Resume says why it can\'t, and an older version\'s half file is no trouble', { skip, timeout: 60000 }, async () => {
  const p = await provider('mp4');
  try {
    const core = fakeCore(tmp(), p.url);
    const imp = fast(core);
    p.broken = true;
    const { id } = imp.addDownload('m~src1~5~mp4', { title: 'Test Movie', duration: 20 });
    await until(() => rec(core, id).status === 'failed');
    const file = rec(core, id).file;
    core.vod.provider = () => { throw new Error('gone'); };
    assert.throws(() => imp.unhold(id), /no longer set up/);
    core.vod.provider = () => core.sources[0];
    fs.rmSync(`${file}.part`, { recursive: true, force: true });
    fs.writeFileSync(`${file}.part`, 'half a movie');
    p.broken = false;
    imp.unhold(id);
    const r = await until(() => rec(core, id).status !== 'importing' && rec(core, id));
    assert.strictEqual(r.status, 'complete', r.error);
    whole(r.file);
    // Deleting a failed one deletes its pieces.
    fs.mkdirSync(`${file}.part`);
    await imp.cancel(id);
    assert.ok(!fs.existsSync(`${file}.part`));
  } finally { p.close(); }
});
