// Two logins to one IPTV service: favorites, Continue watching and watched episodes belong to the
// service, so changing logins loses none of them.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { DvrCore } = require('../src/core');
const { Vod } = require('../src/core/vod');
const sources = require('../src/core/sources');

const login = (id, servers, more = {}) => ({ id, type: 'xtream', name: `Login ${id}`, enabled: true, tunerCount: 1, config: { servers, username: `u-${id}`, password: 'p' }, ...more });
const ch = (src, key, more = {}) => ({ id: `${src}:${key}`, sourceId: src, number: key, name: `Ch ${key}`, streamUrl: 'x', mapMode: 'auto', favorite: false, ...more });

function make(srcs, channels = [], stores = {}) {
  const core = new DvrCore({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'gtv-services-')) });
  core.store.write('sources', srcs);
  core.store.write('channels', channels);
  for (const [k, v] of Object.entries(stores)) core.store.write(k, v);
  core.vod = new Vod(core);
  core.on('changed', () => core.vod.unify());
  return core;
}
const AB = () => [login('a', 'http://line.one.example http://backup.one.example'), login('b', 'http://LINE.one.example:80/'), login('c', 'http://two.example')];

test('logins sharing a server address are one service, named by the first', () => {
  const s = make(AB()).services;
  assert.equal(s.home('b'), 'a');
  assert.equal(s.home('c'), 'c');
  assert.deepEqual(s.on('b').map((x) => x.id), ['b', 'a']);
  assert.equal(s.item('m~b~5~mp4'), 'm~a~5~mp4');
  assert.equal(s.item('w|e~b~5~mp4'), 'w|e~a~5~mp4');
  assert.equal(s.item('c~b~5~1-2'), 'c~b~5~1-2'); // Start over stays with its own login
});

test('a movie or show saved from one login is the same one from the other', async () => {
  const core = make(AB());
  core.vod.setFavorite('m~b~5~mp4', true, { name: 'Heat' });
  await core.vod.saveProgress('m~b~7~mp4', { position: 600, duration: 6000, title: 'Ronin' });
  assert.deepEqual(Object.keys(core.vod.favorites), ['m~a~5~mp4']);
  assert.equal(core.vod.toItems('movies', core.sources[1], [{ stream_id: 5, name: 'Heat', container_extension: 'mp4' }])[0].id, 'm~a~5~mp4');
  await core.vod.saveProgress('m~a~7~mp4', { position: 900, duration: 6000, title: 'Ronin' });
  assert.deepEqual(core.vod.continueList().map((x) => [x.id, x.position]), [['m~a~7~mp4', 900]]);
  // The first login off, or removed: played with the other.
  await core.updateSource('a', { enabled: false });
  assert.equal(core.vod.provider('a').id, 'b');
  core.removeSource('a');
  assert.deepEqual(Object.keys(core.vod.favorites), ['m~b~5~mp4']);
  assert.equal(core.vod.continueList()[0].id, 'm~b~7~mp4');
});

test('saved on two logins before this: carried over as one', () => {
  const now = Date.now();
  const core = make(AB(), [], {
    vodfavs: { 'm~a~5~mp4': { name: 'Heat', at: now - 9 }, 'm~b~5~mp4': { name: 'Heat', at: now - 5 }, 's~b~9': { name: 'Stick', at: 3 }, 'm~c~5~mp4': { name: 'Other', at: 4 } },
    vodwatched: { 's~a~9': { eps: { 'e~a~1~mkv': now - 50 }, last: 'e~a~1~mkv', at: now - 50 }, 's~b~9': { eps: { 'e~b~2~mkv': now - 20 }, last: 'e~b~2~mkv', at: now - 20, caughtUp: true } },
    vodprogress: { 'e~a~2~mkv': { showId: 's~a~9', next: true, position: 0, at: now - 50 }, 'm~b~7~mp4': { position: 60, at: now - 2 }, 'm~a~7~mp4': { position: 30, at: now - 8 } },
    vodgone: { 'f|m~b~5~mp4': now - 7, 'f|m~b~8~mp4': now - 6 },
  });
  assert.deepEqual(Object.keys(core.vod.favorites).sort(), ['m~a~5~mp4', 'm~c~5~mp4', 's~a~9']);
  assert.deepEqual(core.vod.watched, { 's~a~9': { eps: { 'e~a~1~mkv': now - 50, 'e~a~2~mkv': now - 20 }, last: 'e~a~2~mkv', at: now - 20, caughtUp: true } });
  assert.deepEqual(Object.entries(core.vod.progress).map(([k, p]) => [k, p.position]), [['m~a~7~mp4', 60]]); // episode 2 was watched on the other login
  assert.deepEqual(Object.keys(core.vod.gone), ['f|m~a~8~mp4']);
});

test('favorite channels follow when their login is turned off, and back', async () => {
  const core = make(AB(), [ch('a', '1', { favorite: true }), ch('a', '2'), ch('b', '1'), ch('b', '2'), ch('c', '1')]);
  const l = core.addFavList({ name: 'Gary' });
  core.updateFavList(l.id, { channelIds: ['a:1', 'c:1', 'a:2', 'a:99'] });
  await core.updateSource('a', { enabled: false });
  assert.deepEqual(core.favLists[0].channelIds, ['b:1', 'c:1', 'b:2', 'a:99']); // 99 isn't on the other login: kept as it was
  assert.deepEqual(core.channels.filter((c) => c.favorite).map((c) => c.id), ['b:1']);
  await core.updateSource('a', { enabled: true });
  await core.updateSource('b', { enabled: false });
  assert.deepEqual(core.favLists[0].channelIds, ['a:1', 'c:1', 'a:2', 'a:99']);
  assert.deepEqual(core.channels.filter((c) => c.favorite).map((c) => c.id), ['a:1']);
});

test('a login removed, then another to that service added: favorites come back', async () => {
  const core = make([login('a', 'http://line.one.example')], [ch('a', '1', { favorite: true }), ch('a', '2')], { vodfavs: { 'm~a~5~mp4': { name: 'Heat', at: 1 } } });
  const l = core.addFavList({ name: 'Gary' });
  core.updateFavList(l.id, { channelIds: ['a:2', 'a:1'] });
  core.removeSource('a');
  assert.doesNotMatch(JSON.stringify(core.store.read('oldlogins')), /u-a/); // no login kept
  const type = sources.get('xtream'), scan = type.scan;
  type.scan = async (config) => ({ config, tunerCount: 1, info: '', channels: ['1', '2'].map((key) => ({ key, name: `Ch ${key}`, streamUrl: 'x' })) });
  try {
    const b = await core.addSource({ type: 'xtream', name: 'New', config: { servers: 'http://line.one.example/', username: 'new', password: 'p' } });
    core.vod.unify();
    assert.deepEqual(core.favLists[0].channelIds, [`${b.id}:2`, `${b.id}:1`]);
    assert.deepEqual(core.channels.filter((c) => c.favorite).map((c) => c.id), [`${b.id}:1`]);
    assert.deepEqual(Object.keys(core.vod.favorites), [`m~${b.id}~5~mp4`]);
  } finally { type.scan = scan; await core.shutdown(); }
});

test('sharing: the other place has a different login to the same service', () => {
  const { Sharing } = require('../src/core/sharing');
  const peers = { list: [], me: { id: 'x', name: 'x' } };
  const home = make([login('h', 'http://line.one.example')], [ch('h', '1')]);
  const work = make([login('w', 'http://line.one.example')], [ch('w', '1')]);
  const hs = new Sharing(home, peers), ws = new Sharing(work, peers);
  try {
    home.vod.setFavorite('m~h~5~mp4', true, { name: 'Heat' });
    ws.mergeVod(hs.sharedVod());
    assert.deepEqual(Object.keys(work.vod.favorites), ['m~w~5~mp4']);
    const l = home.addFavList({ name: 'Gary' });
    home.updateFavList(l.id, { channelIds: ['h:1'] });
    ws.stamp('favlistsAt', 1);
    peers.call = async () => hs.shared();
    return ws.pull({ name: 'Home' }).then(() => assert.deepEqual(work.favLists[0].channelIds, ['w:1']));
  } finally { hs.stop(); ws.stop(); }
});
