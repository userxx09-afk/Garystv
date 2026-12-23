const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Vod, clean } = require('../src/core/vod');
const { Store } = require('../src/core/store');

// A pretend provider panel with a small movie and show library.
function fakePanel() {
  const server = http.createServer((req, res) => {
    const q = new URL(req.url, 'http://x').searchParams;
    const send = (body) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (q.get('username') !== 'u1' || q.get('password') !== 'p w') return send({ user_info: { auth: 0 } });
    const a = q.get('action');
    if (!a) return send({ user_info: { auth: 1, status: 'Active', max_connections: '1' } });
    if (a === 'get_vod_categories') return send([{ category_id: '7', category_name: 'FR | Films' }, { category_id: '5', category_name: 'EN - Action' }]);
    if (a === 'get_vod_streams' && q.get('category_id') === '5') {
      return send([
        { stream_id: 1, name: 'EN - Old Movie (1999)', added: '100', container_extension: 'mkv', rating: '6.5', stream_icon: 'http://p/1.jpg' },
        { stream_id: 2, name: 'New Movie', added: '200', year: '2026' },
      ]);
    }
    if (a === 'get_vod_streams' && !q.get('category_id')) { // the whole library, for search
      return send([
        { stream_id: 3, name: 'EN - Spider-Man (2002)', added: '50' },
        { stream_id: 4, name: 'The Amazing Spider-Man', added: '300' },
        { stream_id: 5, name: 'Cars', added: '10' },
        { stream_id: 6, name: '[X][Studio] Spider Man Night', added: '900' },
        { stream_id: 7, name: 'Batman', added: '20' },
      ]);
    }
    if (a === 'get_vod_info') return send({ info: { plot: 'Things happen.', duration_secs: 5400, genre: 'Action' }, movie_data: { name: 'New Movie' } });
    if (a === 'get_series_categories') return send([{ category_id: '9', category_name: 'US Shows' }]);
    if (a === 'get_series') return send([{ series_id: 44, name: 'A Show', cover: 'http://p/s.jpg', last_modified: '5' }]);
    if (a === 'get_series_info') {
      return send({ info: { name: 'A Show', plot: 'Ongoing.' }, episodes: {
        2: [{ id: '902', episode_num: 1, title: 'Two-one', container_extension: 'mp4', info: { duration_secs: 1800 } }],
        1: [{ id: '802', episode_num: 2, title: 'One-two' }, { id: '801', episode_num: 1, title: 'One-one' }],
      } });
    }
    send(null);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('Movies and shows from an IPTV provider', async () => {
  const panel = await fakePanel();
  const base = `http://127.0.0.1:${panel.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtv-vod-'));
  const core = { store: new Store(dir), note() {}, sources: [{ id: 'src1', type: 'xtream', enabled: true, name: 'IPTV', config: { servers: base, username: 'u1', password: 'p w' } }] };
  const vod = new Vod(core);
  try {
    const cats = await vod.categories('movies');
    assert.deepEqual(cats.map((c) => c.name), ['EN - Action', 'FR | Films']); // English first
    const movies = await vod.items('movies', cats[0].id);
    assert.deepEqual(movies.map((m) => [m.name, m.year]), [['New Movie', '2026'], ['Old Movie (1999)', '1999']]); // newest first, tag removed
    assert.equal(movies[1].id, 'm~src1~1~mkv');
    assert.equal(movies[1].rating, 6.5);
    const info = await vod.movie(movies[0].id);
    assert.equal(info.duration, 5400);
    assert.equal(info.plot, 'Things happen.');
    assert.equal((await vod.input('m~src1~1~mkv')).url, `${base}/movie/u1/p%20w/1.mkv`);

    const shows = await vod.items('shows', (await vod.categories('shows'))[0].id);
    assert.equal(shows[0].id, 's~src1~44');
    const show = await vod.show(shows[0].id);
    assert.deepEqual(show.seasons.map((s) => [s.season, s.episodes.map((e) => e.title)]), [[1, ['One-one', 'One-two']], [2, ['Two-one']]]);
    assert.equal((await vod.input(show.seasons[1].episodes[0].id)).url, `${base}/series/u1/p%20w/902.mp4`);
    await assert.rejects(vod.input('m~src1~1;rm~mkv'), /Not found/);

    // Search: every word must match, punctuation doesn't matter, closest name first.
    assert.deepEqual((await vod.search('movies', 'spider man')).map((m) => m.name), ['Spider-Man (2002)', 'The Amazing Spider-Man']);
    assert.deepEqual((await vod.search('movies', 'amazing spider')).map((m) => m.id), ['m~src1~4~mp4']);
    assert.deepEqual(await vod.search('movies', '  '), []);
    assert.deepEqual((await vod.search('movies', 'man')).map((m) => m.name), ['The Amazing Spider-Man', 'Spider-Man (2002)']); // not Batman, no adult titles
    assert.deepEqual((await vod.search('shows', 'show')).map((s) => s.name), ['A Show']);

    // Favorites: kept with what a poster needs, newest first; only movies and shows.
    vod.setFavorite('m~src1~4~mp4', true, { name: 'The Amazing Spider-Man', poster: 'http://p/4.jpg' });
    vod.setFavorite('s~src1~44', true, { name: 'A Show' });
    assert.deepEqual(vod.favoriteList().map((f) => f.name), ['A Show', 'The Amazing Spider-Man']);
    vod.setFavorite('s~src1~44', false);
    assert.deepEqual(vod.favoriteList().map((f) => f.id), ['m~src1~4~mp4']);
    assert.throws(() => vod.setFavorite('e~src1~902~mp4', true), /movie or a show/);

    // Where you stopped: kept part way through, dropped near the end.
    vod.saveProgress('m~src1~2~mp4', { position: 600, duration: 5400, title: 'New Movie' });
    assert.equal(vod.continueList()[0].position, 600);
    vod.saveProgress('m~src1~2~mp4', { position: 5300, duration: 5400, title: 'New Movie' });
    assert.equal(vod.continueList().length, 0);
  } finally {
    panel.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Provider name tags are tidied', () => {
  assert.equal(clean('EN - The Film'), 'The Film');
  assert.equal(clean('USA | Show'), 'Show');
  assert.equal(clean('Up'), 'Up');
});

test('Shows: finished episodes are remembered and the next one goes on Continue watching', async () => {
  const fs2 = require('fs'), os2 = require('os'), path2 = require('path');
  const dir = fs2.mkdtempSync(path2.join(os2.tmpdir(), 'gtv-eps-'));
  const { Store } = require('../src/core/store');
  const core = { store: new Store(dir), sources: [] };
  const vod = new Vod(core);
  const ep = (n, s = 1) => ({ id: `e~src1~${s}0${n}~mp4`, season: s, episode: n, title: `Episode ${n}`, duration: 1800 });
  const seasons = [{ season: 1, episodes: [ep(1), ep(2), ep(3), ep(4)] }, { season: 2, episodes: [ep(1, 2)] }];
  vod.show = async (id) => { const w = vod.watched[id] || {}; return { id, name: 'A Show', poster: 'p.jpg', seasons, watched: Object.keys(w.eps || {}), next: require('../src/core/vod').nextEpisode(seasons, w) }; };
  try {
    const show = 's~src1~44';
    for (const n of [1, 2, 3]) await vod.saveProgress(ep(n).id, { position: 1790, duration: 1800, title: 'A Show', subtitle: `S1 E${n}`, showId: show });
    assert.deepEqual(Object.keys(vod.watched[show].eps).sort(), [ep(1).id, ep(2).id, ep(3).id]);
    let cont = vod.continueList();
    assert.equal(cont.length, 1);
    assert.deepEqual([cont[0].id, cont[0].next, cont[0].subtitle, cont[0].position], [ep(4).id, true, 'S1 E4', 0]);
    // Peeking at it for a few seconds leaves Up next there; watching part of it turns it into a normal resume point.
    await vod.saveProgress(ep(4).id, { position: 10, duration: 1800, showId: show });
    assert.equal(vod.continueList()[0].next, true);
    await vod.saveProgress(ep(4).id, { position: 600, duration: 1800, title: 'A Show', showId: show });
    cont = vod.continueList();
    assert.deepEqual([cont[0].position, !!cont[0].next], [600, false]);
    // Finishing the season's last episode moves on to the next season.
    await vod.saveProgress(ep(4).id, { position: 1795, duration: 1800, title: 'A Show', showId: show });
    assert.equal(vod.continueList()[0].id, ep(1, 2).id);
    // Marking by hand: un-watching episode 2 doesn't move Up next back (it's after the last watched).
    await vod.markWatched(ep(2).id, show, false);
    assert.equal(vod.continueList()[0].id, ep(1, 2).id);
    // Finishing the very last episode: nothing next.
    await vod.saveProgress(ep(1, 2).id, { position: 1799, duration: 1800, showId: show });
    assert.equal(vod.continueList().length, 0);
    // Taking Up next off Continue watching sticks.
    await vod.markWatched(ep(3).id, show, true); // last = S1E3 -> next unwatched after it is... S1E4 is watched, S2E1 watched -> none
    assert.equal(vod.continueList().length, 0);
  } finally { fs2.rmSync(dir, { recursive: true, force: true }); }
});

test('Top rated: best first, within the years and rating asked, no thin or repeated ones', () => {
  const { topRated } = require('../src/core/vod');
  const items = [
    { name: 'Good Old', year: '1994', rating: 8.8 },
    { name: 'Great New', year: '2025', rating: 9.1, votes: 4000 },
    { name: 'Great New', year: '2025', rating: 9.1 }, // the 4K copy
    { name: 'Tiny Cult Film', year: '2024', rating: 9.9, votes: 3 },
    { name: 'No Rating', year: '2020' },
    { name: 'Okay', year: '2011', rating: 6.2 },
    { name: 'No Year', rating: 7.5 },
  ];
  assert.deepEqual(topRated(items).map((v) => v.name), ['Great New', 'Good Old', 'No Year', 'Okay']);
  assert.deepEqual(topRated(items, { from: 1990, to: 1999 }).map((v) => v.name), ['Good Old']);
  assert.deepEqual(topRated(items, { from: 2000 }).map((v) => v.name), ['Great New', 'Okay']);
  assert.deepEqual(topRated(items, { min: 7 }).map((v) => v.name), ['Great New', 'Good Old', 'No Year']);
});

test('Shows watched to the end come back on Continue watching when a new episode is out', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtv-neweps-'));
  const core = { store: new Store(dir), sources: [{ id: 'src1', type: 'xtream', enabled: true }] };
  const vod = new Vod(core);
  const { nextEpisode } = require('../src/core/vod');
  const ep = (n) => ({ id: `e~src1~10${n}~mp4`, season: 1, episode: n, title: `Episode ${n}`, duration: 1800 });
  let out = [ep(1), ep(2)];
  vod.show = async (id) => { const seasons = [{ season: 1, episodes: out }]; const w = vod.watched[id] || {}; return { id, name: 'A Show', poster: 'p.jpg', seasons, next: nextEpisode(seasons, w) }; };
  try {
    const show = 's~src1~44', other = 's~src1~55';
    for (const n of [1, 2]) await vod.saveProgress(ep(n).id, { position: 1790, duration: 1800, title: 'A Show', showId: show });
    assert.equal(vod.continueList().length, 0);
    assert.equal(vod.watched[show].caughtUp, true);
    // Nothing new yet: stays off.
    assert.deepEqual(await vod.newEpisodes({ pause: 0 }), { checked: 1, added: 0 });
    assert.equal(vod.continueList().length, 0);
    // Episode 3 comes out: back on as Up next.
    out = [ep(1), ep(2), ep(3)];
    assert.equal((await vod.newEpisodes({ pause: 0 })).added, 1);
    let cont = vod.continueList();
    assert.deepEqual([cont.length, cont[0].id, cont[0].next, cont[0].subtitle], [1, ep(3).id, true, 'S1 E3']);
    // Taken off by hand: stays off.
    await vod.saveProgress(ep(3).id, { remove: true, showId: show });
    assert.equal(vod.continueList().length, 0);
    await vod.newEpisodes({ pause: 0 });
    assert.equal(vod.continueList().length, 0);
    // A show finished before this check existed (no note) whose Up next was taken off by hand stays off too.
    const w = { ...vod.watched };
    w[other] = { eps: { [ep(1).id]: Date.now() }, last: ep(1).id, at: Date.now() };
    vod.writeWatched(w);
    vod.forget([`p|${ep(2).id}`]);
    await vod.newEpisodes({ pause: 0 });
    assert.equal(vod.continueList().length, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
