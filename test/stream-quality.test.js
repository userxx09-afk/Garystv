const test = require('node:test');
const assert = require('node:assert');
const { StreamQuality } = require('../src/core/stream-quality');

function memStore() { const d = {}; return { read: (k, f) => (k in d ? JSON.parse(JSON.stringify(d[k])) : f), write: (k, v) => { d[k] = v; } }; }

test('Stream quality: what played well goes first, what failed goes last', () => {
  const q = new StreamQuality(memStore());
  q.report('m~a~2', 'good');
  q.report('m~a~3', 'failed');
  const list = [{ id: 'm~a~1' }, { id: 'm~a~3' }, { id: 'm~a~2' }, { id: 'm~a~4' }];
  assert.deepEqual(q.rank(list).map((v) => [v.id, v.q]), [['m~a~2', 1], ['m~a~1', 0], ['m~a~4', 0], ['m~a~3', -1]]);
  // The latest viewing counts: it played this time, so it's back up.
  q.report('m~a~3', 'good');
  assert.equal(q.tier('m~a~3'), 1);
  q.report('m~a~2', 'choppy');
  assert.equal(q.tier('m~a~2'), -1);
  assert.deepEqual(q.tiers(), { 'm~a~3': 1, 'm~a~2': -1 });
  assert.throws(() => q.report('x', 'great'));
});
