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

test('internet streams ask with a browser User-Agent, not ffmpeg\'s "Lavf"', () => {
  const ua = (a) => (a.includes('-user_agent') ? a[a.indexOf('-user_agent') + 1] : null);
  const movie = decodeArgs({ url: 'http://p/movie/u/p/1.mkv' }, { live: false, vod: true });
  assert.strictEqual(ua(movie), 'Mozilla/5.0');
  assert.ok(movie.indexOf('-user_agent') < movie.indexOf('-i'));
  assert.strictEqual(ua(decodeArgs({ url: 'C:/rec/1.ts' }, { live: false })), null);
  const hls = decodeArgs({ url: 'http://p/live/1.m3u8', hls: true }, { live: true });
  assert.strictEqual(hls.filter((x) => x === '-user_agent').length, 1);
});
