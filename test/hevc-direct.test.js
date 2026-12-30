const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync } = require('child_process');
const { findFfmpeg } = require('../src/core/tools');
const { _test: { videoPlan, decodeArgs } } = require('../src/core/server');

const ffmpeg = findFfmpeg({});
let hasX265 = false;
try { hasX265 = !!ffmpeg && /libx265/.test(execFileSync(ffmpeg, ['-hide_banner', '-encoders'], { encoding: 'utf8' })); } catch (_) { /* no ffmpeg here */ }

for (const pix of ['yuv420p', 'yuv420p10le']) {
  test(`HEVC (${pix}) goes through as it is only when the player can show it`, { skip: !hasX265 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtv-hevc-'));
    try {
      const url = path.join(dir, 'a.mkv'), out = path.join(dir, 'a.ts');
      execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24', '-f', 'lavfi', '-i', 'sine', '-t', '4',
        '-c:v', 'libx265', '-x265-params', 'log-level=none:keyint=24', '-pix_fmt', pix, '-c:a', 'aac', url], { stdio: 'ignore' });
      const core = { settings: {}, note() {} };
      const old = await videoPlan(core, { url }, url);
      assert.strictEqual(old.copy, false);
      const plan = await videoPlan(core, { url }, url, 2, { hevc: true });
      assert.deepStrictEqual([plan.copy, plan.video], [true, ['-c:v', 'copy']]);
      const args = decodeArgs({ url }, { live: false, vod: true, seek: 2, copy: plan.copy });
      assert.ok(!args.includes('-vf'));
      execFileSync(ffmpeg, ['-v', 'error', ...args, ...plan.video, '-c:a', 'aac', '-f', 'mpegts', out]);
      const probe = path.join(path.dirname(ffmpeg), path.basename(ffmpeg).replace(/ffmpeg/i, 'ffprobe'));
      const got = execFileSync(probe, ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=codec_name,pix_fmt', '-of', 'csv=p=0', out], { encoding: 'utf8' });
      assert.match(got, new RegExp(`hevc,${pix}\\b`));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
}
