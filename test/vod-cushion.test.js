const test = require('node:test');
const assert = require('node:assert');
const { _test: { decodeArgs, vodVideo } } = require('../src/core/server');

test('movies and shows get a 30s head start; recordings keep 6s', () => {
  const at = (a) => a[a.indexOf('-readrate_initial_burst') + 1];
  assert.strictEqual(at(decodeArgs({ url: 'http://p/movie/1.mkv' }, { live: false, vod: true })), '30');
  assert.strictEqual(at(decodeArgs({ url: 'C:/rec/1.ts' }, { live: false })), '6');
  assert.ok(!decodeArgs({ url: 'http://p/live/1.ts' }, { live: true, vod: false }).includes('-readrate_initial_burst'));
});

test('converted movies use 4 Mbps instead of 6', () => {
  assert.deepStrictEqual(vodVideo(['-c:v', 'libx264', '-maxrate', '6M', '-bufsize', '12M']), ['-c:v', 'libx264', '-maxrate', '4M', '-bufsize', '8M']);
  assert.deepStrictEqual(vodVideo(['-c:v', 'h264_qsv', '-b:v', '6M', '-maxrate', '6M']), ['-c:v', 'h264_qsv', '-b:v', '4M', '-maxrate', '4M']);
});
