const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const EventEmitter = require('events');
const { Vod } = require('../src/core/vod');
const { Store } = require('../src/core/store');
const { TapperSync, mergeOne, toTapper } = require('../src/core/tapper-sync');

// A GarysTV with one IPTV plan (provider "src1"): a show with two episodes and a movie.
function setup() {
  const core = new EventEmitter();
  core.store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'gtv-tapper-')));
  core.settings = { serverName: 'Fort Madison' };
  core.sources = [{ id: 'src1', type: 'xtream', enabled: true, name: 'Plan', config: {} }];
  core.note = () => {};
  core.changed = () => {};
  const vod = core.vod = new Vod(core);
  vod.show = async (id) => {
    if (id !== 's~src1~44') throw new Error('Not found');
    const eps = [{ id: 'e~src1~801~mkv', season: 1, episode: 1, title: 'One' }, { id: 'e~src1~802~mp4', season: 1, episode: 2, title: 'Two' }];
    const w = vod.watched[id] || {};
    const seen = w.eps || {};
    const next = Object.keys(seen).length ? (eps.find((e) => !seen[e.id]) || {}).id || null : null;
    return { id, name: 'A Show', poster: 'p.jpg', seasons: [{ season: 1, episodes: eps }], watched: Object.keys(seen), next };
  };
  vod.movieByStream = async (src, streamId) => {
    if (src !== 'src1' || streamId !== '7') throw new Error('Not found');
    return { id: 'm~src1~7~mkv', name: 'Movie', poster: 'm.jpg', duration: 5400 };
  };
  const ts = new TapperSync(core, { timers: false, env: () => ({ GOOGLE_OAUTH_CLIENT_ID: 'cid', GOOGLE_OAUTH_CLIENT_SECRET: 'sec' }) });
  return { core, vod, ts };
}

// A pretend Google: token endpoint and a Drive folder with Tapper's files in it.
function fakeGoogle(files) {
  const calls = [];
  const ids = new Map(Object.keys(files).map((n, i) => [n, `id${i}`]));
  const byId = () => new Map([...ids].map(([n, id]) => [id, n]));
  const reply = (body, status = 200) => ({ ok: status < 300, status, json: async () => body, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });
  const fetchImpl = async (url, opt = {}) => {
    calls.push({ url, method: opt.method || 'GET' });
    if (url.startsWith('https://oauth2.googleapis.com/token')) return reply({ access_token: 'at', expires_in: 3600 });
    if (/\/drive\/v3\/files\?q=name/.test(url)) return reply({ files: [{ id: 'folder' }] });
    if (/\/drive\/v3\/files\?q=/.test(url)) return reply({ files: [...ids].map(([name, id]) => ({ name, id })) });
    const media = /\/drive\/v3\/files\/([^?]+)\?alt=media/.exec(url);
    if (media) return reply(files[byId().get(media[1])]);
    const patch = /\/upload\/drive\/v3\/files\/([^?]+)\?uploadType=media/.exec(url);
    if (patch) { files[byId().get(patch[1])] = opt.body; return reply({}); }
    if (/uploadType=multipart/.test(url)) {
      const name = /"name":"([^"]+)"/.exec(opt.body)[1];
      const body = opt.body.split('\r\n\r\n')[2].split('\r\n--')[0];
      files[name] = body;
      ids.set(name, `id${ids.size}`);
      return reply({ id: ids.get(name) });
    }
    return reply({ error: { message: 'unexpected' } }, 500);
  };
  return { fetchImpl, calls, files };
}

const shard = (device, entries) => JSON.stringify({ version: 1, device, label: 'Fire TV', written: 1, entries });

test('Tapper\'s merge rule: newest wins, watched sticks unless a newer reset', () => {
  const a = { item: 'ep-1', pos: 5000, dur: 100000, watched: true, clock: 10 };
  assert.strictEqual(mergeOne(a, { ...a, watched: false, pos: 9000, clock: 20 }).watched, true);
  assert.strictEqual(mergeOne(a, { ...a, watched: false, pos: 0, clock: 20, reset: true }).watched, false);
  assert.strictEqual(mergeOne(a, { ...a, watched: false, clock: 5, reset: true }).watched, true);
  assert.deepStrictEqual(toTapper('m~src1~7~mkv'), { item: 'vod-7', src: 'src1' });
  assert.deepStrictEqual(toTapper('e~src1~801~mkv'), { item: 'ep-801', src: 'src1' });
  assert.strictEqual(toTapper('s~src1~44'), null);
});

test('what was watched at Tapper shows up here: Continue watching, watched episodes and Up next', async () => {
  const { vod, ts, core } = setup();
  const now = Date.now();
  const g = fakeGoogle({ 'tapper-watch-ab12cd34.json': shard('ab12cd34', [
    { item: 'ep-801', source: 'tsrc', series: '44', season: 1, number: 1, title: 'S1E1 One', pos: 0, dur: 1800000, watched: true, clock: now - 5000, device: 'ab12cd34' },
    { item: 'vod-7', source: 'tsrc', series: null, season: 0, number: 0, title: 'Movie', pos: 1200000, dur: 5400000, watched: false, clock: now - 4000, device: 'ab12cd34' },
    { item: 'vod-999', source: 'other', pos: 60000, dur: 100000, watched: false, clock: now - 3000, device: 'ab12cd34' },
  ]) });
  ts.fetch = g.fetchImpl;
  core.store.write('tappersync', { refresh: 'r', deviceId: 'gtvaaaaa' });
  const r = await ts.sync();
  assert.strictEqual(r.devices, 1);
  assert.ok(vod.watched['s~src1~44'].eps['e~src1~801~mkv'], 'episode 1 is watched here');
  assert.strictEqual(vod.progress['e~src1~802~mp4'].next, true, 'episode 2 is Up next');
  assert.strictEqual(vod.progress['m~src1~7~mkv'].position, 1200, 'the movie resumes where Tapper stopped');
  assert.strictEqual(ts.saved.sources.tsrc, 'src1', 'Tapper\'s source is this plan');
  // Nothing of Tapper's goes back out as ours.
  const mine = JSON.parse(g.files['tapper-watch-gtvaaaaa.json']);
  assert.strictEqual(mine.device, 'gtvaaaaa');
  assert.deepStrictEqual(mine.entries, []);
});

test('what was watched here goes to Tapper, with Tapper\'s names, and a second sync sends nothing new', async () => {
  const { vod, ts, core } = setup();
  const g = fakeGoogle({ 'tapper-watch-ab12cd34.json': shard('ab12cd34', [{ item: 'vod-7', source: 'tsrc', pos: 60000, dur: 5400000, watched: false, clock: Date.now() - 100000, device: 'ab12cd34' }]) });
  ts.fetch = g.fetchImpl;
  core.store.write('tappersync', { refresh: 'r', deviceId: 'gtvaaaaa' });
  await vod.saveProgress('e~src1~802~mp4', { position: 600, duration: 1800, title: 'A Show', subtitle: 'S1 E2 · Two', showId: 's~src1~44' });
  vod.setWatched('e~src1~801~mkv', 's~src1~44', true);
  await ts.sync();
  const mine = JSON.parse(g.files['tapper-watch-gtvaaaaa.json']);
  const by = Object.fromEntries(mine.entries.map((e) => [e.item, e]));
  assert.deepStrictEqual([by['ep-802'].pos, by['ep-802'].dur, by['ep-802'].series, by['ep-802'].season, by['ep-802'].number, by['ep-802'].watched], [600000, 1800000, '44', 1, 2, false]);
  assert.strictEqual(by['ep-801'].watched, true);
  assert.ok(!('local' in by['ep-801']), 'nothing of GarysTV\'s own goes in the file');
  // The movie at Tapper (vod-7) is now resumed here, then finished here: Tapper hears it's watched.
  await vod.saveProgress('m~src1~7~mkv', { position: 5300, duration: 5400, title: 'Movie' });
  const second = await ts.sync();
  assert.strictEqual(second.out, 1);
  const after = Object.fromEntries(JSON.parse(g.files['tapper-watch-gtvaaaaa.json']).entries.map((e) => [e.item, e]));
  assert.strictEqual(after['vod-7'].watched, true);
  assert.strictEqual(after['vod-7'].source, 'tsrc', 'under Tapper\'s own source id');
  assert.strictEqual((await ts.sync()).out, 0);
});

test('an episode marked not watched here is taken back at Tapper too', async () => {
  const { vod, ts, core } = setup();
  const g = fakeGoogle({});
  ts.fetch = g.fetchImpl;
  core.store.write('tappersync', { refresh: 'r', deviceId: 'gtvaaaaa' });
  vod.setWatched('e~src1~801~mkv', 's~src1~44', true);
  await ts.sync();
  await new Promise((r) => setTimeout(r, 5));
  vod.setWatched('e~src1~801~mkv', 's~src1~44', false);
  await ts.sync();
  const e = JSON.parse(g.files['tapper-watch-gtvaaaaa.json']).entries.find((x) => x.item === 'ep-801');
  assert.deepStrictEqual([e.watched, e.reset], [false, true]);
});

test('without the Google client, sign-in says what\'s missing', async () => {
  const { ts } = setup();
  ts.envOf = () => ({});
  assert.strictEqual(ts.overview().configured, false);
  await assert.rejects(ts.startSignIn(), /client id and secret/);
});

test('favorites: My List at Tapper and Favorites here follow each other, newest decision winning', async () => {
  const { vod, ts, core } = setup();
  const now = Date.now();
  const g = fakeGoogle({
    'tapper-favs-ab12cd34.json': JSON.stringify({ version: 1, device: 'ab12cd34', entries: [
      { item: 'series-44', source: 'tsrc', on: true, clock: now - 5000, device: 'ab12cd34', title: 'A Show' },
      { item: 'vod-7', source: 'tsrc', on: true, clock: now - 4000, device: 'ab12cd34' },
      { item: 'vod-555', source: 'tsrc', on: true, clock: now - 4000, device: 'ab12cd34' }, // not on this plan
    ] }),
  });
  ts.fetch = g.fetchImpl;
  core.store.write('tappersync', { refresh: 'r', deviceId: 'gtvaaaaa' });
  await ts.sync();
  assert.deepStrictEqual(Object.keys(vod.favorites).sort(), ['m~src1~7~mkv', 's~src1~44']);
  assert.strictEqual(vod.favorites['s~src1~44'].name, 'A Show');
  assert.deepStrictEqual(JSON.parse(g.files['tapper-favs-gtvaaaaa.json']).entries, [], 'nothing of Tapper\'s goes back as ours');

  // Taken off here: Tapper hears it, under its own source id.
  await new Promise((r) => setTimeout(r, 5));
  vod.setFavorite('m~src1~7~mkv', false);
  const r = await ts.sync();
  assert.strictEqual(r.out, 1);
  const mine = JSON.parse(g.files['tapper-favs-gtvaaaaa.json']).entries;
  assert.deepStrictEqual(mine.map((e) => [e.item, e.on, e.source]), [['vod-7', false, 'tsrc']]);
  assert.ok(!('local' in mine[0]));

  // Then taken off at Tapper (newer): off here too. An older "on" from another device doesn't bring it back.
  g.files['tapper-favs-ab12cd34.json'] = JSON.stringify({ version: 1, device: 'ab12cd34', entries: [
    { item: 'series-44', source: 'tsrc', on: false, clock: Date.now() + 1000, device: 'ab12cd34' },
    { item: 'vod-7', source: 'tsrc', on: true, clock: now - 4000, device: 'ab12cd34' },
  ] });
  await ts.sync();
  assert.deepStrictEqual(Object.keys(vod.favorites), []);
  assert.strictEqual((await ts.sync()).out, 0);
});
