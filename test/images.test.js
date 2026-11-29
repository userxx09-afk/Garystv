const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Images } = require('../src/core/images');

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da6300010000050001', 'hex');

test('Pictures are downloaded once, kept, and refused when not pictures', async () => {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    if (req.url === '/p.png') { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(PNG); }
    if (req.url === '/page') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<html></html>'); }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtv-img-'));
  try {
    const img = new Images(dir);
    const a = await img.get(`${base}/p.png`);
    assert.equal(a.type, 'image/png');
    assert.ok(fs.readFileSync(a.file).equals(PNG));
    await img.get(`${base}/p.png`);
    assert.equal(hits, 1, 'second ask comes from the kept file');
    // Another Images on the same folder (a restart) still has it.
    await new Images(dir).get(`${base}/p.png`);
    assert.equal(hits, 1);
    await assert.rejects(img.get(`${base}/page`));
    await assert.rejects(img.get(`${base}/missing.jpg`));
    const before = hits;
    await assert.rejects(img.get(`${base}/missing.jpg`));
    assert.equal(hits, before, 'a failed picture is not asked for again right away');
    await assert.rejects(img.get('file:///etc/passwd'));
    // Prefetch gets them in the background.
    img.clear();
    img.prefetch([`${base}/p.png`, `${base}/p.png`, '', null]);
    for (let i = 0; i < 50 && !img.have(`${base}/p.png`); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(img.have(`${base}/p.png`));
  } finally { server.close(); }
});
