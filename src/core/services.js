// Which logins are to the same IPTV service. Every login to one service carries the same channels,
// movies and shows under the same ids, so what a person saves (favorites, Continue watching,
// watched episodes) belongs to the service, not to the login it was saved on:
//   - Movies and shows (vod.js) are named by the service's first login here, whichever login
//     listed them, so there's one favorite and one place to resume.
//   - Favorite channels stay with a login that's on: when theirs is turned off or removed, they
//     move to the same channels on another (DvrCore.settleFavorites).
// Logins are to one service when they share a server address. A login that was removed is
// remembered by its addresses only (no username or password), so what was saved on it still
// counts when another login to that service is, or gets, set up.

// A login's server addresses: "http://Line.example.com:80/x" -> "line.example.com".
function hostsOf(src) {
  if (!src || src.type !== 'xtream') return [];
  return String((src.config || {}).servers || '').split(/[\s,;]+/)
    .map((u) => u.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').replace(/:(80|443)$/, '').toLowerCase()).filter(Boolean);
}

class Services {
  constructor(core) { this.core = core; }

  get old() { return this.core.store ? this.core.store.read('oldlogins', {}) : {}; } // { [source id]: { hosts, pinned: [channel key] } }

  // { group: source id -> group, homes: group -> its first login here }, worked out again only when the logins change.
  map() {
    const sources = this.core.sources, old = this.old;
    if (this.memo && this.memo.sources === sources && this.memo.old === old) return this.memo;
    const parent = new Map(); // host or source id -> the one it's grouped under
    const top = (x) => { while (parent.has(x) && parent.get(x) !== x) x = parent.get(x); return x; };
    const all = [...sources.map((s) => [s.id, hostsOf(s)]), ...Object.entries(old).filter(([id]) => !sources.some((s) => s.id === id)).map(([id, o]) => [id, o.hosts || []])];
    for (const [id, hosts] of all) for (const h of hosts) parent.set(top(`@${h}`), top(id));
    const group = new Map(all.filter(([, hosts]) => hosts.length).map(([id]) => [id, top(id)]));
    const homes = new Map();
    for (const s of sources) if (group.has(s.id) && !homes.has(group.get(s.id))) homes.set(group.get(s.id), s.id);
    this.memo = { sources, old, group, homes };
    return this.memo;
  }

  // The login a movie or show found on this one is named by.
  home(id) {
    const m = this.map();
    return m.homes.get(m.group.get(id)) || id;
  }

  // The logins to the same service that are on: this one first.
  on(id) {
    const m = this.map(), g = m.group.get(id);
    const list = m.sources.filter((s) => s.enabled && (s.id === id || (g && m.group.get(s.id) === g)));
    return list.sort((a, b) => (b.id === id) - (a.id === id));
  }

  // The same for a movie, episode or show id (m~ e~ s~), and for a key with one in it ("f|m~...").
  item(id) {
    const m = /^((?:[a-z]\|)?[mes]~)([^~]+)(~.+)$/.exec(String(id || ''));
    return m ? `${m[1]}${this.home(m[2])}${m[3]}` : id;
  }

  // A login that's being removed.
  remember(src, pinned) {
    const hosts = hostsOf(src);
    if (hosts.length) this.core.store.write('oldlogins', { ...this.old, [src.id]: { hosts, pinned } });
  }
}

module.exports = { Services, hostsOf };
