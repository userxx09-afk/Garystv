const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), path = require('path'), os = require('os');
const ac4 = require('../src/core/ac4');

test('ac4 helper: picture copied, sound to AC-3, onto stdout', () => {
  const a = ac4.helperArgs('http://192.168.254.1:5004/auto/v117.1', { live: true });
  assert.deepStrictEqual(a.slice(a.indexOf('-i')), ['-i', 'http://192.168.254.1:5004/auto/v117.1', '-map', '0:v:0', '-map', '0:a:0',
    '-c:v', 'copy', '-c:a', 'ac3', '-b:a', '384k', '-f', 'mpegts', 'pipe:1']);
  assert.ok(a.includes('-probesize'));
  assert.ok(ac4.helperArgs('/rec/a.ts', { seek: 30 }).join(' ').includes('-ss 30 -i /rec/a.ts'));
});

test('ac4: a decoding problem twice in 3 minutes gives up on that channel; a dropped stream does not count', () => {
  ac4._reset();
  assert.ok(ac4.decoderTrouble('Assertion n < 32 failed at libavcodec/ac4dec.c:1234'));
  assert.ok(!ac4.decoderTrouble('Error opening input files: Server returned 5XX Server Error reply'));
  assert.ok(!ac4.decoderTrouble('Error opening input files: Server returned 5XX Server Error reply', { early: true })); // the tuner said no
  assert.ok(ac4.decoderTrouble('Error opening input files: Protocol not found', { early: true }));
  assert.ok(ac4.decoderTrouble('exit 3', { early: true })); // died before sending anything
  const t = Date.now();
  assert.equal(ac4.failed('a', t), false);
  assert.equal(ac4.failed('a', t + 4 * 60000), false); // the first one is too old
  assert.equal(ac4.failed('a', t + 5 * 60000), true);
  assert.ok(ac4.isBroken('a') && !ac4.isBroken('b'));
  ac4._reset();
});

test('spawnPiped: the helper feeds ffmpeg, and its failure is reported', { skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtv-ac4-'));
  const helper = path.join(dir, 'helper.js'), sink = path.join(dir, 'sink.js'), bad = path.join(dir, 'bad.js');
  fs.writeFileSync(helper, '#!/usr/bin/env node\nprocess.stdout.write("hello"); process.stdout.end();\n');
  fs.writeFileSync(bad, '#!/usr/bin/env node\nprocess.stderr.write("Assertion x failed at libavcodec/ac4dec.c:1\\n"); process.exit(1);\n');
  fs.writeFileSync(sink, '#!/usr/bin/env node\nlet d = ""; process.stdin.on("data", (c) => { d += c; }); process.stdin.on("end", () => { process.stdout.write("got:" + d); });\n');
  for (const f of [helper, sink, bad]) fs.chmodSync(f, 0o755);
  const run = (pre) => new Promise((resolve) => {
    const fails = [];
    const p = ac4.spawnPiped(sink, [], { cmd: pre, args: [] }, { onHelperFailed: (e) => fails.push(e) });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('close', () => resolve({ out, fails }));
  });
  assert.deepStrictEqual(await run(helper), { out: 'got:hello', fails: [] });
  const r = await run(bad);
  assert.deepStrictEqual(r.fails, ['Assertion x failed at libavcodec/ac4dec.c:1']);
});

test('ac4: a track the decoder can\'t do moves the channel to the next track, then to silent', () => {
  ac4._reset();
  assert.equal(ac4.trackFor('k'), 0);
  assert.ok(ac4.helperArgs('http://t:5004/auto/v111.1', { track: 1 }).join(' ').includes('-map 0:a:1'));
  assert.equal(ac4.nextTrack('k'), 1);
  assert.equal(ac4.trackFor('k'), 1);
  assert.equal(ac4.nextTrack('k'), 2);
  assert.equal(ac4.nextTrack('k'), 3);
  assert.equal(ac4.isBroken('k'), false);
  assert.equal(ac4.nextTrack('k'), -1);
  assert.equal(ac4.isBroken('k'), true);
  ac4._reset();
});

test('spawnPiped: "Not yet implemented" from the decoder stops the helper and asks for another track', { skip: process.platform === 'win32' }, async () => {
  const fs = require('fs'), path = require('path'), os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtv-ac4u-'));
  const helper = path.join(dir, 'h.js'), sink = path.join(dir, 's.js');
  fs.writeFileSync(helper, '#!/usr/bin/env node\nprocess.stderr.write("[aist#0:1/ac4 @ 0x1] [dec:ac4 @ 0x2] Error submitting packet to decoder: Not yet implemented in FFmpeg, patches welcome\\n"); setInterval(() => {}, 1000);\n');
  fs.writeFileSync(sink, '#!/usr/bin/env node\nprocess.stdin.resume(); process.stdin.on("end", () => process.exit(0));\n');
  for (const f of [helper, sink]) fs.chmodSync(f, 0o755);
  const asked = [], fails = [];
  await new Promise((resolve) => {
    const p = ac4.spawnPiped(sink, [], { cmd: helper, args: [], unsupported: (e) => asked.push(e) }, { onHelperFailed: (e) => fails.push(e) });
    p.on('close', resolve);
  });
  assert.equal(asked.length, 1);
  assert.deepStrictEqual(fails, []); // not counted as a failure
});
