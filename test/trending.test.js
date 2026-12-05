const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Trending, key, libraryIndex, inLibrary } = require('../src/core/trending');
const { Tmdb } = require('../src/core/tmdb');
const { Store } = require('../src/core/store');

const show = (id, name, year) => ({ id, name, first_air_date: `${year}-01-01`, vote_average: 8, vote_count: 900, poster_path: `/${id}.jpg`, media_type: 'tv' });
const movie = (id, title, year) => ({ id, title, release_date: `${year}-05-01`, vote_average: 7, vote_count: 500, poster_path: `/${id}.jpg`, media_type: 'movie' });
const LISTS = {
  '/trending/tv/day': [show(1, 'Slow Horses', 2022), show(2, 'The Last of Us', 2023), show(3, 'Not Here', 2024)],
  '/trending/tv/week': [show(2, 'The Last of Us', 2023), show(4, 'Survivor', 2000)],
  '/trending/movie/day': [movie(10, 'Dune: Part Two', 2024), movie(11, 'Gladiator', 2024)],
  '/trending/movie/week': [],
  '/tv/airing_today': [show(5, 'Jeopardy!', 1984)],
  '/tv/popular': [],
};

function fakeTmdb(calls) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    calls.push(u.pathname);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ results: LISTS[u.pathname] || [], total_pages: 1 }));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('Title words for matching', () => {
  assert.equal(key('The Last of Us'), 'last of us');
  assert.equal(key('Dune: Part Two'), 'dune part two');
  assert.equal(key('Law & Order'), 'law and order');
});

test('Library matching: quality tags off, movie years must agree', () => {
  const lib = [
    { v: { id: 'm~a~1~mp4', name: '4K | Dune: Part Two (2024)', year: '2024' } },
    { v: { id: 'm~a~2~mp4', name: 'Gladiator', year: '2000' } }, // the old one, not the 2024 Gladiator II-era entry
    { v: { id: 's~a~3', name: 'EN - The Last of Us', year: '2023' } },
  ];
  const idx = libraryIndex(lib);
  assert.deepEqual(inLibrary(idx, { kind: 'movies', title: 'Dune: Part Two', orig: '', year: '2024' }).map((v) => v.id), ['m~a~1~mp4']);
  assert.deepEqual(inLibrary(idx, { kind: 'movies', title: 'Gladiator', orig: '', year: '2024' }), []);
  assert.deepEqual(inLibrary(idx, { kind: 'shows', title: 'The Last of Us', orig: '', year: '2023' }).map((v) => v.id), ['s~a~3']);
});

test('Trending lists are kept, matched to the library and to what is on now', async () => {
  const calls = [];
  const server = await fakeTmdb(calls);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtv-trend-'));
  const now = Date.now();
  const channels = [
    { id: 'c1', number: '4', name: 'NBC', guideId: 'g1' },
    { id: 'c2', number: '7', name: 'CBS', guideId: 'g2' },
    { id: 'c3', number: '8', name: 'Other', guideId: 'g3' },
  ];
  const programs = {
    g1: [{ start: now - 600e3, end: now + 1200e3, title: 'Jeopardy!' }],
    g2: [{ start: now + 600e3, end: now + 4200e3, title: 'Survivor' }],
    g3: [{ start: now - 600e3, end: now + 1200e3, title: 'Local News' }, { start: now + 3 * 3600e3, end: now + 4 * 3600e3, title: 'Slow Horses' }],
  };
  const core = {
    store: new Store(dir), settings: { tmdbKey: 'k' }, guideData: { channels: [], programs },
    visibleChannels: () => channels, programsFor: (c) => programs[c.guideId] || [],
  };
  const tmdb = new Tmdb(core, { api: `http://127.0.0.1:${server.address().port}` });
  const tr = new Trending(core, tmdb);
  try {
    const lib = [{ v: { id: 's~a~9', name: 'Slow Horses', year: '2022', poster: '' } }];
    const r = await tr.forLibrary('shows', lib);
    assert.deepEqual(r.items.map((v) => [v.id, v.trend, !!v.away]), [['s~a~9', 1, false], ['t~shows~2', 2, true], ['t~shows~3', 3, true], ['t~shows~4', 4, true]]);
    assert.ok(r.items[0].poster.endsWith('/1.jpg'), 'TMDb poster when the provider has none');
    const n = calls.length;
    await tr.forLibrary('movies', []);
    assert.equal(calls.length, n, 'kept, not asked again');

    const live = await tr.onNow();
    // Survivor (trending this week) starts in 10 minutes; Jeopardy! (airing today) is on now; Slow Horses is later tonight.
    assert.deepEqual(live.items.map((x) => [x.title, x.channels.map((c) => c.channelId), x.why]), [
      ['Survivor', ['c2'], 'Trending this week'],
      ['Jeopardy!', ['c1'], 'Popular show'],
    ]);
    assert.equal(live.items[1].channels[0].onNow, true);
    assert.equal(live.items[0].channels[0].onNow, false);
  } finally { server.close(); }
});

test('No key and nothing linked: says how to fix it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtv-trend-'));
  const core = { store: new Store(dir), settings: {}, peers: { list: [] } };
  const tr = new Trending(core, new Tmdb(core));
  await assert.rejects(tr.lists(), /TMDb key/);
});
