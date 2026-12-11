const test = require('node:test');
const assert = require('node:assert');
const { network, sameShow, findBackup } = require('../src/core/backup-feed');

const H = 3600000;
const now = Date.parse('2026-11-29T01:10:00Z'); // 7:10 PM Central
const at = (h) => Date.parse('2026-11-29T01:00:00Z') + h * H;

test('network: the broadcast network in a channel name, not lookalikes', () => {
  assert.equal(network({ name: 'US| CBS 8 DES MOINES IA (KCCI)' }), 'cbs');
  assert.equal(network({ name: 'TV| A3 NEW YORK 04 WNBC NBC ᴿᴬᵂ' }), 'nbc');
  assert.equal(network({ name: 'US| FOX 5 NEW YORK NY (WNYW)' }), 'fox');
  for (const n of ['US| FOX WEATHER', 'US| NBC SPORTS CHICAGO', 'CBS SPORTS NETWORK', 'NCAAF 05: CBS', 'ABC NEWS LIVE', 'PBS']) {
    if (n === 'PBS') { assert.equal(network({ name: n }), 'pbs'); continue; }
    assert.equal(network({ name: n }), '', n);
  }
});

test('sameShow: same title, same episode or game, same start', () => {
  const a = { title: 'Survivor', start: at(0), end: at(1) };
  assert.ok(sameShow(a, { title: 'Survivor', start: at(0), end: at(1) }));
  assert.ok(!sameShow(a, { title: 'Survivor', start: at(2), end: at(3) })); // West Coast: hours later
  assert.ok(!sameShow(a, { title: 'KCCI 8 News at 6', start: at(0), end: at(1) }));
  const game = { title: 'NFL Football', subtitle: 'Bears at Packers', start: at(0), end: at(3) };
  assert.ok(!sameShow(game, { title: 'NFL Football', subtitle: 'Giants at Eagles', start: at(0), end: at(3) }));
  assert.ok(sameShow(game, { title: 'NFL Football', subtitle: 'Bears at Packers', start: at(0), end: at(3) }));
  assert.ok(!sameShow(game, { title: 'NFL Football', start: at(0), end: at(3) })); // can't tell which game
  // As the guide really lists them (2026-11-28): no episode name, the venue in the description.
  const cfb = (desc) => ({ title: 'Live: College Football', subtitle: '', desc, start: at(0), end: at(3) });
  assert.ok(sameShow(cfb('From Ohio Stadium in Columbus, Ohio.'), cfb('From Ohio Stadium in Columbus, Ohio.')));
  assert.ok(!sameShow(cfb('From Ohio Stadium in Columbus, Ohio.'), cfb('From JMA Dome in Syracuse, N.Y.')));
  assert.ok(!sameShow(cfb('All the action from college football.'), cfb('All the action from college football.'))); // could be regional
  assert.ok(sameShow({ title: 'Survivor', subtitle: 'Blindside', start: at(0) }, { title: 'Survivor', start: at(0) })); // one guide has no episode name
  assert.ok(!sameShow({ title: 'No information', start: at(0) }, { title: 'No information', start: at(0) }));
  assert.ok(!sameShow(a, null));
});

test('findBackup: same network on the favorites list, only when showing the same thing', () => {
  const chans = [
    { id: 's:dsm', sourceId: 's', number: '6861', name: 'US| CBS 8 DES MOINES IA (KCCI)', guideId: 'g|kcci', streamUrl: 'x' },
    { id: 's:la', sourceId: 's', number: '6806', name: 'US| CBS 2 LOS ANGELES CA (KCBS)', guideId: 'g|kcbs', streamUrl: 'x' },
    { id: 's:ny', sourceId: 's', number: '6918', name: 'US| CBS 2 NEW YORK NY (WCBS)', guideId: 'g|wcbs', streamUrl: 'x' },
    { id: 's:abc', sourceId: 's', number: '6700', name: 'US| ABC 7 NEW YORK NY (WABC)', guideId: 'g|wabc', streamUrl: 'x' },
  ];
  const progs = {
    'g|kcci': [{ title: 'Survivor', start: at(0), end: at(1) }],
    'g|kcbs': [{ title: 'Survivor', start: at(-2), end: at(-1) }, { title: 'Local news', start: at(-1), end: at(2) }],
    'g|wcbs': [{ title: 'Survivor', start: at(0), end: at(1) }],
    'g|wabc': [{ title: 'Survivor', start: at(0), end: at(1) }], // not CBS
  };
  const core = { channels: chans, sources: [{ id: 's', enabled: true }], favLists: [{ id: 'f', name: 'Gary', channelIds: ['s:dsm', 's:abc', 's:la', 's:ny'] }],
    programsFor: (c) => progs[c.guideId] || [] };
  assert.equal(findBackup(core, 's:dsm', [], now).channel.id, 's:ny');
  assert.equal(findBackup(core, 's:dsm', ['s:ny'], now), null); // LA is showing something else
  progs['g|wcbs'] = [{ title: 'NCIS', start: at(0), end: at(1) }];
  assert.equal(findBackup(core, 's:dsm', [], now), null);
  progs['g|kcci'] = [];
  assert.equal(findBackup(core, 's:dsm', [], now), null); // no listing: can't check
});

test('live buffer switches to the backup after a real failure, and keeps the viewer on their channel', async () => {
  const { Timeshift } = require('../src/core/timeshift');
  const fs = require('fs'), path = require('path'), os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtv-bk-'));
  // A fake ffmpeg: the main feed writes one piece of video then quits at once; the backup keeps going.
  const bin = path.join(dir, 'ffmpeg.js');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs'); const a = process.argv.slice(2);
const out = a[a.length - 1]; const seg = a[a.indexOf('-hls_segment_filename') + 1].replace('%06d', '000001');
fs.writeFileSync(seg, 'x'); fs.writeFileSync(out, '#EXTM3U\\n#EXTINF:2,\\nseg000001.ts\\n');
if (a.includes('main')) process.exit(1);
let t = 0; setInterval(() => { t += 1e6; process.stdout.write('out_time_us=' + t + '\\n'); }, 100);
`);
  fs.chmodSync(bin, 0o755);
  const claims = [];
  const switched = [];
  const ts = new Timeshift({
    ffmpeg: () => bin, dir: () => path.join(dir, 'buf'), minutes: () => 5,
    input: async (id, s) => ['-i', s.lease.channel.id],
    claim: (id) => { claims.push(id); return { id: `l${claims.length}`, channel: { id } }; },
    unclaim: () => {},
    backup: (id, skip) => (skip.includes('backup') ? null : { id: 'backup' }),
    switched: (id, from, to) => switched.push([id, from, to]),
  });
  try {
    const s = await ts.open('main', 'tv1');
    for (let i = 0; i < 80 && !switched.length; i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepStrictEqual(switched, [['main', 'main', 'backup']]);
    assert.deepStrictEqual(claims, ['main', 'backup']);
    assert.ok(ts.sessions.get('main') === s, 'the viewer still watches "main"');
    assert.equal(s.lease.channel.id, 'backup');
  } finally { ts.stopAll(); }
});

test('callsign: call letters for channels named by station, not lookalike words', () => {
  const { callsign } = require('../src/core/backup-feed');
  assert.equal(callsign({ name: 'KDIN' }), 'KDIN');
  assert.equal(callsign({ name: 'US| FOX 17 DES MOINES IA (KDSM)' }), 'KDSM');
  assert.equal(callsign({ name: 'KDMI HD' }), 'KDMI');
  assert.equal(callsign({ name: 'WOI-DT' }), 'WOI');
  assert.equal(callsign({ name: 'US| ANIMAL PLANET WEST HD' }), '');
  assert.equal(callsign({ name: 'US| PBS KIDS' }), '');
});

test('findBackup: an antenna channel named only by call letters finds the same station online', () => {
  const chans = [
    { id: 'h:111.1', sourceId: 'h', number: '111.1', name: 'KDIN', guideId: 'g|a', streamUrl: 'x' },
    { id: 's:pbs', sourceId: 's', number: '1153', name: 'US| PBS HD', guideId: 'g|b', streamUrl: 'x' },
    { id: 's:kdin', sourceId: 's', number: '9', name: 'US| IOWA PBS (KDIN)', guideId: 'g|c', streamUrl: 'x' },
  ];
  const show = [{ title: 'Nature', start: at(0), end: at(1) }];
  const core = { channels: chans, sources: [{ id: 'h', enabled: true }, { id: 's', enabled: true }],
    favLists: [{ id: 'f', name: 'Gary', channelIds: ['s:pbs', 's:kdin', 'h:111.1'] }], programsFor: () => show };
  assert.equal(findBackup(core, 'h:111.1', [], now).channel.id, 's:kdin');
});

test('live buffer: a channel with no playable sound moves to a backup at once, else the TV is told', async () => {
  const { Timeshift } = require('../src/core/timeshift');
  const fs = require('fs'), path = require('path'), os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtv-snd-'));
  const bin = path.join(dir, 'ffmpeg.js');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs'); const a = process.argv.slice(2);
const out = a[a.length - 1]; const seg = a[a.indexOf('-hls_segment_filename') + 1].replace('%06d', '000001');
fs.writeFileSync(seg, 'x'); fs.writeFileSync(out, '#EXTM3U\\n#EXTINF:2,\\nseg000001.ts\\n');
let t = 0; setInterval(() => { t += 1e6; process.stdout.write('out_time_us=' + t + '\\n'); }, 100);
`);
  fs.chmodSync(bin, 0o755);
  const run = async (hasBackup) => {
    const switched = [], silent = [], started = [];
    const ts = new Timeshift({
      ffmpeg: () => bin, dir: () => path.join(dir, `buf${hasBackup}`), minutes: () => 5,
      input: async (id, s) => { const ch = s.lease.channel.id; started.push(ch); const a = ['-i', ch]; a.silent = ch === 'ota'; return a; },
      claim: (id) => ({ id: `l-${id}`, channel: { id } }),
      unclaim: () => {},
      backup: (id, skip) => (hasBackup && !skip.includes('web') ? { id: 'web' } : null),
      switched: (id, from, to, cause) => switched.push([id, from, to, cause]),
      silent: (id) => silent.push(id),
    });
    try {
      await ts.open('ota', 'tv1');
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 100));
      return { switched, silent, started };
    } finally { ts.stopAll(); }
  };
  const a = await run(true);
  assert.deepStrictEqual(a.switched, [['ota', 'ota', 'web', 'sound']]);
  assert.deepStrictEqual(a.silent, []);
  assert.deepStrictEqual(a.started, ['ota', 'web']);
  const b = await run(false);
  assert.deepStrictEqual(b.switched, []);
  assert.deepStrictEqual(b.silent, ['ota']);
});

test('sameShow: a game named in one guide and only described in the other (antenna vs IPTV, 2026-11-29)', () => {
  const ota = { title: 'NFL Football', subtitle: 'Atlanta Falcons at Minnesota Vikings', desc: 'The Vikings host the Falcons in NFL regular-season play.', categories: ['Sports'], start: at(0), end: at(3) };
  const web = { title: 'Live: NFL Football', subtitle: '', desc: 'The Minnesota Vikings host the Atlanta Falcons in NFL regular-season play at U.S. Bank Stadium.', start: at(0), end: at(3) };
  assert.ok(sameShow(ota, web));
  assert.ok(sameShow(web, ota));
  assert.ok(!sameShow(ota, { ...web, desc: 'The Chicago Bears host the Green Bay Packers.' }));
});

test('cableKey: the same cable channel under every provider naming, never event channels', () => {
  const { cableKey } = require('../src/core/backup-feed');
  const k = (name) => cableKey({ name });
  // As the providers list them (2026-12-10).
  assert.equal(k('US| FOX SPORTS 1 HD'), 'FOXSPORTS1');
  assert.equal(k('TV| FOX SPORTS 1 ★★★'), 'FOXSPORTS1');
  assert.equal(k('US| ESPN 2 HD'), k('TV| ESPN2 ★★★'));
  assert.equal(k('US| ESPN 2 ᴴᴰ ⁶⁰ᶠᵖˢ'), 'ESPN2');
  assert.equal(k('US| ESPN NEWS HD'), k('TV| ESPNEWS ★★★'));
  assert.equal(k('US| FOX SOUL'), k('PRIME| FOX SOUL ★★★'));
  assert.notEqual(k('US| HBO EAST HD'), k('US| HBO WEST'));
  assert.notEqual(k('US| ESPN HD'), k('US| ESPN 2 HD'));
  for (const n of ['NCAAF 02: ESPN2', 'NCAAF 13: FS1', 'US| ESPN+ 05', 'US| PPV 3', '##### ENTERTAINMENT #####', 'US| CBS 8 DES MOINES IA (KCCI)', 'KDIN']) assert.equal(k(n), '', n);
});

test('findBackup: a cable channel moves to the same channel, another source first, unless the guide disagrees', () => {
  const chans = [
    { id: 'a:2733', sourceId: 'a', number: '2733', name: 'TV| FOX SPORTS 1 ★★★', guideId: 'g|fs1', streamUrl: 'x' },
    { id: 'a:1421', sourceId: 'a', number: '1421', name: 'US| FOX SPORTS 1 HD', guideId: 'g|fs1', streamUrl: 'x' },
    { id: 'b:4828', sourceId: 'b', number: '4828', name: 'TV| FOX SPORTS 1 ★★★', guideId: 'g|fs1', streamUrl: 'x' },
    { id: 'c:5828', sourceId: 'c', number: '5828', name: 'TV| FOX SPORTS 1 ★★★', guideId: 'g|fs1', streamUrl: 'x' }, // source turned off
    { id: 'a:4155', sourceId: 'a', number: '4155', name: 'NCAAF 13: FS1', guideId: 'g|fs1', streamUrl: 'x' }, // event channel
    { id: 'a:1414', sourceId: 'a', number: '1414', name: 'US| ESPN 2 HD', guideId: 'g|espn2', streamUrl: 'x' },
  ];
  const progs = { 'g|fs1': [{ title: 'College Basketball', subtitle: '', start: at(0), end: at(2) }] };
  const core = { channels: chans, sources: [{ id: 'a', enabled: true }, { id: 'b', enabled: true }, { id: 'c', enabled: false }], favLists: [],
    programsFor: (c) => progs[c.guideId] || [] };
  assert.equal(findBackup(core, 'a:2733', [], now).channel.id, 'b:4828'); // another source (server) first
  assert.equal(findBackup(core, 'a:2733', ['b:4828'], now).channel.id, 'a:1421'); // then another listing on the same one
  assert.equal(findBackup(core, 'a:2733', ['b:4828', 'a:1421'], now), null); // never the off source or the event channel
  assert.equal(findBackup(core, 'a:1414', [], now), null); // nothing else carries ESPN 2 here
  // No listing for the backup: the same channel is the same feed.
  chans[2].guideId = null;
  assert.equal(findBackup(core, 'a:2733', [], now).channel.id, 'b:4828');
  // The guide says the other listing shows something else: not the same channel after all.
  chans[2].guideId = 'g|other'; progs['g|other'] = [{ title: 'NASCAR Racing', start: at(0), end: at(2) }];
  assert.equal(findBackup(core, 'a:2733', [], now).channel.id, 'a:1421');
});

test('live buffer: a feed that keeps coming in slower than real time counts as failing', () => {
  const { Timeshift } = require('../src/core/timeshift');
  const fs = require('fs'), path = require('path'), os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtv-slow-'));
  const ts = new Timeshift({ ffmpeg: () => '', input: async () => [], dir: () => path.join(dir, 'buf'), minutes: () => 5 });
  clearInterval(ts.timer);
  const t0 = 1e6;
  const run = (ratio) => {
    const slow = { began: t0, at: 0, out: 0, windows: 0 };
    const hits = [];
    for (let s = 0; s <= 200; s += 10) hits.push(ts.tooSlow(slow, s * 1e6 * ratio, t0 + s * 1000) ? s : null);
    return hits.filter((x) => x !== null);
  };
  assert.deepStrictEqual(run(1), []); // keeping up
  assert.deepStrictEqual(run(0.85), []); // a little slow is fine
  const hits = run(0.5);
  assert.ok(hits.length >= 1 && hits[0] >= 100 && hits[0] <= 120, `said so after about 90s of falling behind: ${hits}`);
});
