// A login the provider refuses (busy on another app or device, which GarysTV can't see) is set
// aside, and the same channel or movie plays on another login.
const test = require('node:test');
const assert = require('assert');
const fs = require('fs'), path = require('path'), os = require('os');
const { Tuners, refusedError } = require('../src/core/tuners');
const { Timeshift } = require('../src/core/timeshift');

function fakeCore() {
  const core = {
    notes: [], emit: () => {},
    sources: [
      { id: 'a', type: 'xtream', name: 'Login A', enabled: true, tunerCount: 1, config: { servers: 'http://p.example', username: 'ua' } },
      { id: 'b', type: 'xtream', name: 'Login B', enabled: true, tunerCount: 1, config: { servers: 'http://p.example', username: 'ub' } },
      { id: 'c', type: 'xtream', name: 'Other provider', enabled: true, tunerCount: 1, config: { servers: 'http://q.example', username: 'uc' } },
    ],
    channels: [
      { id: 'a:1', sourceId: 'a', name: 'US| CBS 8 KCCI', guideId: 'kcci', streamUrl: 'x' },
      { id: 'b:1', sourceId: 'b', name: 'US| CBS 8 KCCI', guideId: 'kcci', streamUrl: 'x' },
    ],
    note: (m) => core.notes.push(m),
  };
  core.tuners = new Tuners(core);
  return core;
}

test('refusedError: provider turn-aways, not missing channels or network trouble', () => {
  assert.ok(refusedError('http://p/live/***/***/1.ts: Server returned 400 Bad Request'));
  assert.ok(refusedError('Server returned 403 Forbidden (access denied)'));
  assert.ok(refusedError('HTTP error 458 Unknown'));
  assert.ok(refusedError(401));
  assert.ok(refusedError(509));
  assert.ok(!refusedError('Server returned 404 Not Found'));
  assert.ok(!refusedError('Connection refused'));
  assert.ok(!refusedError(200));
  assert.ok(!refusedError(500));
});

test('a refused login goes last: live TV picks the same channel on the other login', () => {
  const core = fakeCore();
  const t = core.tuners;
  assert.equal(t.acquire('a:1', 'live', 'CBS').channel.id, 'a:1');
  t.uses.clear();
  t.refuse('a', '400 Bad Request');
  assert.match(core.notes[0], /Login A: the provider refused this login \(400 Bad Request\)/);
  assert.equal(t.acquire('a:1', 'live', 'CBS').channel.id, 'b:1');
  assert.ok(t.overview().find((p) => p.name === 'Login A').refused);
  // Both busy or refused: the refused one is still tried rather than nothing.
  t.uses.clear();
  t.refuse('b');
  assert.equal(t.acquire('a:1', 'live', 'CBS').channel.id, 'a:1');
  // After the few minutes, it's back to normal.
  t.uses.clear();
  t.refused.set('a', Date.now() - 1);
  t.refused.delete('b');
  assert.equal(t.acquire('a:1', 'live', 'CBS').channel.id, 'a:1');
});

test('otherLogin: the same channel on another plan, skipping ones already tried', () => {
  const t = fakeCore().tuners;
  assert.equal(t.otherLogin('a:1', 'a', ['a:1']).id, 'b:1');
  assert.equal(t.otherLogin('a:1', 'a', ['a:1', 'b:1']), null);
});

test('movies: another login to the same provider stands in when the own one is refused or busy', () => {
  const t = fakeCore().tuners;
  assert.deepStrictEqual(t.siblings('a').map((s) => s.id), ['b']); // not the other provider
  assert.equal(t.acquireSource('a', 'a movie').sourceId, 'a');
  t.uses.clear();
  t.refuse('a');
  assert.equal(t.acquireSource('a', 'a movie').sourceId, 'b');
  // Start over plays from the channel's own login.
  t.uses.clear();
  assert.equal(t.acquireSource('a', 'Start over', null, { alt: false }).sourceId, 'a');
  // Busy (not refused): the other login too.
  const t2 = fakeCore().tuners;
  t2.acquireSource('a', 'first');
  assert.equal(t2.acquireSource('a', 'second').sourceId, 'b');
});

test('live buffer: a refused login moves straight to the same channel on another login', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtv-login-'));
  // Fake ffmpeg: login A is refused at once (as a busy Xtream login is); login B plays.
  const bin = path.join(dir, 'ffmpeg.js');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs'); const a = process.argv.slice(2);
if (a.includes('a:1')) { process.stderr.write('http://p/live/***/***/1.ts: Server returned 400 Bad Request\\n'); process.exit(1); }
const out = a[a.length - 1]; const seg = a[a.indexOf('-hls_segment_filename') + 1].replace('%06d', '000001');
fs.writeFileSync(seg, 'x'); fs.writeFileSync(out, '#EXTM3U\\n#EXTINF:2,\\nseg000001.ts\\n');
let t = 0; setInterval(() => { t += 1e6; process.stdout.write('out_time_us=' + t + '\\n'); }, 100);
`);
  fs.chmodSync(bin, 0o755);
  const core = fakeCore();
  const switched = [], notes = [];
  const ts = new Timeshift({
    ffmpeg: () => bin, dir: () => path.join(dir, 'buf'), minutes: () => 5, note: (m) => notes.push(m),
    input: async (id, s) => ['-i', s.lease.channel.id],
    claim: (id, onBump) => core.tuners.acquire(id, 'live', 'CBS', onBump),
    unclaim: (lease) => core.tuners.release(lease.id),
    refused: (s, err) => { if (!refusedError(err)) return false; core.tuners.refuse(s.lease.channel.sourceId); return true; },
    otherLogin: (id, from, skip) => core.tuners.otherLogin(id, from, skip),
    switched: (id, from, to, cause) => switched.push([id, from, to, cause]),
  });
  try {
    const s = await ts.open('a:1', 'tv1');
    assert.deepStrictEqual(switched, [['a:1', 'a:1', 'b:1', 'login']]);
    assert.equal(s.lease.channel.id, 'b:1');
    assert.ok(notes.some((n) => /login refused \(400 Bad Request\); switched to the same channel on another login b:1/.test(n)), notes.join('\n'));
    assert.ok(core.tuners.isRefused(core.sources[0]));
  } finally { ts.stopAll(); }
});
