const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Tmdb, parseTitle, similarity, watchList } = require('../src/core/tmdb');
const { Store } = require('../src/core/store');

test('Provider names become a title and year', () => {
  assert.deepEqual(parseTitle('EN - The Matrix (1999) [4K]'), { title: 'The Matrix', year: '1999' });
  assert.deepEqual(parseTitle('Dune Part Two 2024'), { title: 'Dune Part Two', year: '2024' });
  assert.deepEqual(parseTitle('USA | Breaking Bad'), { title: 'Breaking Bad', year: '' });
  assert.deepEqual(parseTitle('Blade.Runner.2049.HD'), { title: 'Blade Runner 2049', year: '' });
});

// A pretend TMDb: knows one movie; key "good-v3" as ?api_key=, or a long token as a Bearer header.
function fakeTmdb(calls) {
  const long = 'x'.repeat(200);
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    calls.push(u.pathname + u.search);
    const ok = u.searchParams.get('api_key') === 'good-v3' || req.headers.authorization === `Bearer ${long}`;
    if (u.searchParams.get('query') === 'Outage') { res.writeHead(503); return res.end(); }
    res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' });
    if (!ok) return res.end('{"status_message":"Invalid API key"}');
    const found = u.pathname === '/search/movie' && u.searchParams.get('query') === 'The Matrix' && u.searchParams.get('year') !== '2001';
    res.end(JSON.stringify({ results: found ? [{ id: 603, title: 'The Matrix', release_date: '1999-03-30', vote_average: 8.217, vote_count: 20000, overview: 'A hacker learns the truth.', poster_path: '/m.jpg' }] : [] }));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, long })));
}

test('TMDb lookups: either key type, kept answers, failures not kept', async () => {
  const calls = [];
  const { server, long } = await fakeTmdb(calls);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtv-tmdb-'));
  const settings = {};
  const core = { store: new Store(dir), get settings() { return settings; } };
  const tmdb = new Tmdb(core, { api: `http://127.0.0.1:${server.address().port}` });
  try {
    assert.equal((await tmdb.lookup('movies', 'The Matrix')).status, 'nokey');
    settings.tmdbKey = 'good-v3';
    const m = await tmdb.lookup('movies', 'EN - The Matrix (1999)');
    assert.equal(m.status, 'found');
    assert.equal(m.rating, 8.2);
    assert.match(m.poster, /\/w342\/m\.jpg$/);
    const before = calls.length;
    await tmdb.lookup('movies', 'The Matrix', '1999');
    assert.equal(calls.length, before); // from the cache
    assert.equal((await tmdb.lookup('movies', 'The Matrix', '2001')).status, 'found'); // wrong year: asked again without it
    assert.equal((await tmdb.lookup('shows', 'Nothing Here')).status, 'none');

    tmdb.clearCache();
    settings.tmdbKey = long; // v4 token
    assert.equal((await tmdb.lookup('movies', 'The Matrix', '1999')).status, 'found');

    const out = await tmdb.lookup('movies', 'Outage');
    assert.equal(out.status, 'error');
    assert.ok(!Object.keys(tmdb.cache).some((k) => k.includes('outage'))); // not kept
    settings.tmdbKey = 'bad';
    tmdb.clearCache();
    assert.match((await tmdb.lookup('movies', 'The Matrix')).error, /refused the key/);
  } finally {
    clearTimeout(tmdb.saveTimer);
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Quality tags never stop a match', () => {
  for (const raw of ['4K | The Matrix', '|UHD| The Matrix HDR', 'The Matrix 4K', 'The Matrix ᴴᴰ', 'The Matrix ⁴ᴷ', '4K - The Matrix',
    'HD: The Matrix', 'The Matrix FHD 2160p HEVC', 'EN | The Matrix | 4K', 'The Matrix (4K HDR)', 'The Matrix DV HDR10+ Atmos', 'The Matrix MULTI']) {
    assert.equal(parseTitle(raw).title, 'The Matrix', raw);
  }
  assert.equal(parseTitle('Sub Zero').title, 'Sub Zero'); // real words stay
  assert.equal(parseTitle('Cam').title, 'Cam');
  assert.equal(parseTitle('Spider-Man HD').title, 'Spider-Man');
});

test('Near-identical titles count as the same; sequels and others do not', () => {
  assert.ok(similarity('Spiderman', 'Spider-Man') > 0.9);
  assert.ok(similarity('Fast and Furious', 'Fast & Furious') > 0.9);
  assert.ok(similarity('Matrix', 'The Matrix') > 0.9);
  assert.ok(similarity('Harry Potter Sorcerers Stone', "Harry Potter and the Sorcerer's Stone") > 0.8);
  assert.ok(similarity('The Matrx', 'The Matrix') > 0.8);
  assert.ok(similarity('Toy Story', 'Toy Story 4') < 0.7);
  assert.ok(similarity('Breaking Bad', 'The Matrix') < 0.3);
});

test('The closest TMDb result wins, and an old "nothing found" is asked again', async () => {
  const server = http.createServer((req, res) => {
    const q = new URL(req.url, 'http://x').searchParams.get('query');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ results: q === 'Toy Story' ? [
      { id: 4, title: 'Toy Story 4', release_date: '2019-06-19' },
      { id: 1, title: 'Toy Story', release_date: '1995-10-30' },
    ] : q === 'Gladiator' ? [{ id: 98, title: 'Gladiator', release_date: '2000-05-01' }] : [] }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtv-tmdb-'));
  const core = { store: new Store(dir), settings: { tmdbKey: 'k' } };
  core.store.write('tmdbcache', { 'movie|gladiator|': { status: 'none', at: Date.now() } }); // from the old matcher
  const tmdb = new Tmdb(core, { api: `http://127.0.0.1:${server.address().port}` });
  try {
    const t = await tmdb.lookup('movies', '4K | Toy Story');
    assert.equal(t.tmdbId, 1);
    assert.equal(t.confidence >= 0.9, true);
    assert.equal((await tmdb.lookup('movies', 'Gladiator 4K')).status, 'found');
    assert.equal((await tmdb.lookup('movies', 'Nope HD')).status, 'none');
  } finally {
    clearTimeout(tmdb.saveTimer);
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('A list is looked up in the background and its answers are ready to peek at', async () => {
  const calls = [];
  const { server } = await fakeTmdb(calls);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtv-tmdb-'));
  const settings = { tmdbKey: 'good-v3' };
  const prefetched = [];
  const core = { store: new Store(dir), get settings() { return settings; }, images: { prefetch: (u) => prefetched.push(...u) } };
  const tmdb = new Tmdb(core, { api: `http://127.0.0.1:${server.address().port}` });
  try {
    assert.equal(tmdb.peek('movies', 'The Matrix (1999)'), null);
    tmdb.warm('movies', [{ name: 'EN - The Matrix (1999) [4K]' }, { name: 'The Matrix', year: '1999' }, { name: 'Nothing Here' }]);
    for (let i = 0; i < 100 && (tmdb.warming || tmdb.warmQueue.length); i++) await new Promise((r) => setTimeout(r, 20));
    const t = tmdb.peek('movies', 'The Matrix (1999)');
    assert.equal(t && t.status, 'found');
    assert.equal(t.overview, 'A hacker learns the truth.');
    assert.ok(prefetched.some((u) => u.endsWith('/m.jpg')), 'its poster goes to the picture store');
    const n = calls.length;
    tmdb.warm('movies', [{ name: 'The Matrix', year: '1999' }]);
    assert.equal(calls.length, n, 'already known: not asked again');
  } finally { clearTimeout(tmdb.saveTimer); server.close(); }
});

test('With no key, a linked GarysTV looks titles up, and a linked one never passes it on', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtv-tmdb-'));
  const asked = [];
  const peer = { id: 'abc123', name: 'FM' };
  const core = {
    store: new Store(dir), settings: {},
    peers: { list: [peer], call: async (p, m, u) => { assert.match(u, /hop=1/); asked.push(u); return { status: 'found', title: 'The Matrix', year: '1999', overview: 'A hacker.', poster: 'https://image.tmdb.org/t/p/w342/m.jpg', at: 1, v: 2 }; } },
  };
  const tmdb = new Tmdb(core);
  try {
    assert.equal(tmdb.keySource(), 'linked');
    const t = await tmdb.lookup('movies', 'The Matrix', '1999');
    assert.equal(t.status, 'found');
    assert.equal(asked.length, 1);
    await tmdb.lookup('movies', 'The Matrix', '1999');
    assert.equal(asked.length, 1, 'kept here after the first answer');
    assert.equal((await tmdb.lookup('movies', 'Other', '', { local: true })).status, 'nokey');
    assert.equal(asked.length, 1);
  } finally { clearTimeout(tmdb.saveTimer); }
});

test('Where to stream: one line per service, subscriptions first, no rent/buy', () => {
  const w = watchList({
    link: 'https://www.themoviedb.org/movie/603/watch?locale=US',
    flatrate: [
      { provider_name: 'Netflix Standard with Ads', display_priority: 5, logo_path: '/na.jpg' },
      { provider_name: 'Netflix', display_priority: 1, logo_path: '/n.jpg' },
      { provider_name: 'Starz Amazon Channel', display_priority: 3 },
      { provider_name: 'Hulu', display_priority: 2, logo_path: '/h.jpg' },
    ],
    free: [{ provider_name: 'Tubi TV', display_priority: 9 }],
    rent: [{ provider_name: 'Apple TV', display_priority: 1 }],
  });
  assert.deepEqual(w.services.map((s) => `${s.name}/${s.type}`), ['Netflix/sub', 'Hulu/sub', 'Tubi/free', 'Starz Amazon Channel/sub']);
  assert.equal(w.services[0].logo, 'https://image.tmdb.org/t/p/w92/n.jpg');
  assert.equal(w.link, 'https://www.themoviedb.org/movie/603/watch?locale=US');
  assert.deepEqual(watchList(undefined).services, []);
});

test('Where to stream is asked once and kept', async () => {
  const calls = [];
  const server = http.createServer((req, res) => {
    calls.push(req.url);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ results: { US: { flatrate: [{ provider_name: 'Hulu' }] }, CA: { flatrate: [{ provider_name: 'Crave' }] } } }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtv-tmdb-'));
  const settings = { tmdbKey: 'good-v3' };
  const tmdb = new Tmdb({ store: new Store(dir), settings }, { api: `http://127.0.0.1:${server.address().port}` });
  try {
    const a = await tmdb.watch('shows', '1396');
    assert.deepEqual(a.services.map((s) => s.name), ['Hulu']);
    assert.match(calls[0], /^\/tv\/1396\/watch\/providers\?/);
    await tmdb.watch('shows', 1396);
    assert.equal(calls.length, 1);
    assert.deepEqual((await tmdb.watch('shows', 'x')).services, []);
    settings.tmdbKey = '';
    assert.equal((await tmdb.watch('shows', 1396)).status, 'nokey');
  } finally { server.close(); clearTimeout(tmdb.saveTimer); }
});

test('Where to stream, with no key here: asked of a linked GarysTV, never passed on', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtv-tmdb-'));
  const asked = [];
  const core = {
    store: new Store(dir), settings: {},
    peers: { list: [{ id: 'abc', name: 'FM' }], call: async (p, m, u) => { assert.match(u, /hop=1/); asked.push(u); return { status: 'found', services: [{ name: 'Netflix', type: 'sub', logo: '' }], link: '', at: 1, v: 2 }; } },
  };
  const tmdb = new Tmdb(core);
  try {
    const w = await tmdb.watch('movies', 603);
    assert.deepEqual(w.services.map((s) => s.name), ['Netflix']);
    assert.deepEqual(asked, ['/api/tmdb/watch?kind=movies&id=603&hop=1']);
    await tmdb.watch('movies', 603);
    assert.equal(asked.length, 1, 'kept here');
    assert.equal((await tmdb.watch('movies', 604, { local: true })).status, 'nokey');
  } finally { clearTimeout(tmdb.saveTimer); }
});

test('Names with special characters: the part before them, then the part after', async () => {
  const { titleTries } = require('../src/core/tmdb');
  assert.deepEqual(titleTries('Mission Impossible - Dead Reckoning', '').slice(0, 4), ['Mission Impossible - Dead Reckoning', 'Mission Impossible Dead Reckoning', 'Mission Impossible', 'Dead Reckoning']);
  assert.ok(titleTries('Movie', '[US] (Top Gun) Movie').includes('Top Gun'));
  assert.ok(titleTries('Weird', 'Weird | The Matrix').includes('The Matrix'));
  const calls = [];
  const { server } = await fakeTmdb(calls);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtv-tmdb-'));
  const core = { store: new Store(dir), settings: { tmdbKey: 'good-v3' } };
  const tmdb = new Tmdb(core, { api: `http://127.0.0.1:${server.address().port}` });
  try {
    assert.equal((await tmdb.lookup('movies', 'Bonus Disc / The Matrix (1999)')).title, 'The Matrix', 'the part after');
    assert.equal((await tmdb.lookup('movies', 'The Matrix: Fan Edit!! (1999)')).title, 'The Matrix', 'the part before');
  } finally { clearTimeout(tmdb.saveTimer); server.close(); }
});
