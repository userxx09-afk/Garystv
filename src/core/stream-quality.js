// How well each movie, episode and channel has played on the TVs here, so the ones that play
// well come first and the ones that didn't play go to the bottom (Movies, Shows, Search).
// Each TV reports one outcome per viewing (player.js Health): good (played two minutes or
// more without much stutter), choppy (stuttered a lot), or failed (never started).
const KEEP = 4000; // titles and channels remembered (oldest dropped)
const STALE = 60 * 86400e3; // an outcome older than this no longer counts

class StreamQuality {
  constructor(store) { this.store = store; }
  get all() { return this.store.read('streamquality', {}); }

  // id: a vod id (m~.. / e~.. / s~..) or a channel id.
  report(id, outcome) {
    id = String(id || '');
    if (!id || !['good', 'choppy', 'failed'].includes(outcome)) throw new Error('Unknown outcome');
    const all = this.all;
    const q = all[id] || { good: 0, bad: 0 };
    if (outcome === 'good') q.good++; else q.bad++;
    q.last = outcome; q.at = Date.now();
    delete all[id];
    all[id] = q; // newest last
    const ids = Object.keys(all);
    for (const old of ids.slice(0, Math.max(0, ids.length - KEEP))) delete all[old];
    this.store.write('streamquality', all);
    return { id, ...q };
  }

  // 1: played well last time. -1: didn't play, or was choppy, last time. 0: not tried (or long ago).
  tier(id, all = this.all) {
    const q = all[String(id)];
    if (!q || Date.now() - q.at > STALE) return 0;
    return q.last === 'good' ? 1 : -1;
  }

  // The list with what played well first and what didn't play last, otherwise in the same order.
  // Each item gets q (its tier) for the screens to mark. idOf: an item's stream id.
  rank(list, idOf = (v) => v.id) {
    if (!Array.isArray(list)) return list;
    const all = this.all;
    return list.map((v, i) => ({ v: { ...v, q: this.tier(idOf(v), all) }, i }))
      .sort((a, b) => b.v.q - a.v.q || a.i - b.i).map((x) => x.v);
  }

  // Just the tiers that aren't 0, for the screens: { id: 1 | -1 }.
  tiers() {
    const all = this.all, out = {};
    for (const id of Object.keys(all)) { const t = this.tier(id, all); if (t) out[id] = t; }
    return out;
  }
}

module.exports = { StreamQuality };
