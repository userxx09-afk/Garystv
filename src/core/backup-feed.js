// Backup feeds for live TV. Some IPTV feeds of a network channel die or freeze for minutes at a
// time; another feed of the same network (New York's CBS for Des Moines' CBS) usually still plays.
// When the live buffer (timeshift.js) has real trouble, it asks here for a backup, and only gets
// one when the guide says the backup is showing the same thing right now. Local news, and NFL
// games that differ by region, never match, so the viewer is never moved to a different show.
// Cable and sports channels (ESPN 2, FOX Sports 1, FOX Soul...) are the same feed nationwide, so for
// them a backup is the same channel under another listing or on another source ("US| FOX SPORTS 1
// HD", "TV| FOX SPORTS 1 ★★★"), tried on another source/server first.
const { normTitle } = require('./scheduler');

const NETWORKS = [
  ['cbs', /\bCBS\b/i], ['abc', /\bABC\b/i], ['nbc', /\bNBC\b/i], ['fox', /\bFOX\b/i], ['pbs', /\bPBS\b/i],
  ['cw', /\bCW\b/i], ['mynetwork', /\bMY ?(NETWORK|TV)\b|\bMNT\b/i], ['telemundo', /\bTELEMUNDO\b/i], ['univision', /\bUNIVISION\b/i], ['ion', /\bION\b/i],
];
// Channels whose names carry a network's letters but aren't the network itself.
const NOT_NETWORK = /\b(NEWS|SPORTS?|BUSINESS|WEATHER|DEPORTES|SOCCER|LIFE|SOUL|COMEDY|LOCALISH|LX|LIVE ?NOW|NFL|NCAA\w*|NBA|MLB|NHL|PPV|ESPN)\b/i;

// The broadcast network a channel carries, or '' when it isn't one (or carries more than one).
function network(ch) {
  const name = String((ch && ch.name) || '');
  if (NOT_NETWORK.test(name)) return '';
  const hits = NETWORKS.filter(([, re]) => re.test(name)).map(([n]) => n);
  return hits.length === 1 ? hits[0] : '';
}

// A station's call letters in a channel name ("US| FOX 17 DES MOINES IA (KDSM)", "KDIN"), or ''. Used
// when the name names no network (antenna channels are often just the call letters).
function callsign(ch) {
  const m = /(?:^|[\s(|])([KW][A-Z]{2,3})(?:-(?:DT|TV|LD|CD)\d*)?(?=$|[\s)])/.exec(String((ch && ch.name) || '').toUpperCase());
  return m && !/^(WEST|WILD|KIDS|WAR|WEB|WOW)$/.test(m[1]) ? m[1] : '';
}

// Decorations providers put after a channel's name: stars, emoji, superscript letters ("ᴴᴰ", "⁶⁰ᶠᵖˢ").
const DECOR = /[\u02B0-\u02FF\u1D00-\u1DBF\u2070-\u209F\u2190-\u2BFF\u{1F000}-\u{1FAFF}]/u;
const QUALITY = /\b(F?HD|UHD|SD|4K|HEVC|H\.?26[45]|RAW|VIP|\d{2}\s?FPS|BACKUP|ALT|\(?USA?\)?)\b/g;
// Channels that show different events at different times (event feeds, pay-per-view, numbered
// game channels like "NCAAF 02: ESPN2"): never the same thing just because the names match.
const EVENTS = /^[^|]*\b\d{1,3}\s*:|ESPN\s?\+|\b(PPV|EVENTS?|PLUS\s?\d+|REPLAY|SUNDAY TICKET|NFL\s?\d|NBA\s?\d|NHL\s?\d|MLB\s?\d|NCAA\w*\s?\d)\b|#/i;

// A cable channel's identity, the same under every provider's naming ("US| ESPN 2 HD", "TV| ESPN2 ★★★"
// -> "ESPN2"), or '' for broadcast stations (network()/callsign() handle those) and event channels.
// East/West and regional words stay, so HBO East never stands in for HBO West.
function cableKey(ch) {
  if (network(ch) || callsign(ch)) return '';
  let name = String((ch && ch.name) || '').toUpperCase();
  if (!name || EVENTS.test(name)) return '';
  name = name.replace(/^[^|]*\|/, ''); // "US| ", "TV| ", "PRIME| "
  const cut = name.search(DECOR);
  if (cut >= 0) name = name.slice(0, cut);
  const key = name.replace(QUALITY, ' ').replace(/[^A-Z0-9]/g, '').replace(/^ESPNEWS/, 'ESPNNEWS');
  return key.length >= 3 ? key : '';
}

const onNow = (programs, now) => (programs || []).find((p) => p.start <= now && p.end > now && !p.filler) || null;

// Games: networks show different games in different regions under the same title ("Live: College
// Football", often without an episode name), so a game only matches when the listing says which
// game it is (teams or venue) and that's the same on both.
const SPORT = /football|basketball|baseball|hockey|soccer|\b(nfl|nba|mlb|nhl|mls|ncaa\w*|wnba|ufc|pga|lpga|nascar|indycar|f1)\b|game|bowl|racing|golf|tennis|boxing|wrestling|playoffs?|championship/i;
const isSport = (p) => SPORT.test(`${p.title} ${p.subtitle || ''}`) || (p.categories || []).some((c) => /sport/i.test(c));
const which = (p) => {
  const sub = String(p.subtitle || '').trim();
  if (sub) return normTitle(sub);
  const d = String(p.desc || '').trim();
  return /^from\s|\s(at|vs\.?|versus)\s/i.test(d) ? normTitle(d) : ''; // "From Ohio Stadium in Columbus", "Iowa at Nebraska"
};

// The two teams' last words ("Falcons", "Vikings") from a listing that names its game "A at B" / "A vs. B".
const teams = (p) => {
  const m = /^(.*?\S)\s+(?:at|vs\.?|versus)\s+(.*?\S)\s*(?:[.,;:(]|$)/i.exec(String(p.subtitle || '').trim());
  if (!m) return null;
  const last = (side) => (side.match(/[A-Za-z0-9'&]+/g) || []).pop() || '';
  const t = [last(m[1]), last(m[2])].map((x) => x.replace(/[^A-Za-z0-9]/g, ''));
  return t.every((x) => x.length >= 3) ? t : null;
};

// Same show: same title, started within 10 minutes of each other (a show that airs at a different
// hour elsewhere is at a different point, so it isn't "the same thing"), the same episode when both
// listings name one, and for games the same game.
function sameShow(a, b) {
  if (!a || !b) return false;
  const t = normTitle(String(a.title || '').replace(/^live:\s*/i, ''));
  if (!t || t !== normTitle(String(b.title || '').replace(/^live:\s*/i, '')) || /^(noinformation|tobeannounced|tba)$/.test(t)) return false;
  if (Math.abs((a.start || 0) - (b.start || 0)) > 10 * 60000) return false;
  if (isSport(a) || isSport(b)) {
    const w = which(a);
    if (w && w === which(b)) return true;
    // One guide names the game ("Atlanta Falcons at Minnesota Vikings"), the other only describes it
    // ("The Minnesota Vikings host the Atlanta Falcons..."): the same game when both teams are in it.
    return [[a, b], [b, a]].some(([x, y]) => { const t = teams(x); return !!t && t.every((m) => new RegExp(`\\b${m}\\b`, 'i').test(`${y.subtitle || ''} ${y.desc || ''}`)); });
  }
  if (a.subtitle && b.subtitle && normTitle(a.subtitle) !== normTitle(b.subtitle)) return false;
  return true;
}

// Cable channels: the same channel elsewhere is the same feed, so it matches unless the guide says
// the two are showing different things (one of the listings is wrong, or it's a different channel).
function sameCable(a, b) {
  if (!a || !b) return true; // no listing to compare: the channel's identity is enough
  const t = (p) => normTitle(String(p.title || '').replace(/^live:\s*/i, ''));
  return t(a) === t(b) && Math.abs((a.start || 0) - (b.start || 0)) <= 10 * 60000;
}

// A cable channel's backup: the same channel under another listing, from any enabled source. Another
// source (a different server) first, then the viewer's favorites, then the rest in channel order.
function findCableBackup(core, ch, key, skip, now) {
  const enabled = new Set(core.sources.filter((s) => s.enabled).map((s) => s.id));
  const fav = new Set([...(core.favLists || []).flatMap((l) => l.channelIds), ...core.channels.filter((c) => c.favorite).map((c) => c.id)]);
  const seen = new Set([ch.id, ...skip]);
  const mine = onNow(core.programsFor(ch), now);
  const picks = core.channels
    .filter((c) => !seen.has(c.id) && c.streamUrl && enabled.has(c.sourceId) && !c.hidden && cableKey(c) === key)
    .map((c, i) => ({ c, rank: (c.sourceId === ch.sourceId ? 2 : 0) + (fav.has(c.id) ? 0 : 1), i }))
    .sort((x, y) => x.rank - y.rank || x.i - y.i);
  for (const { c } of picks) {
    const p = onNow(core.programsFor(c), now);
    if (sameCable(mine, p)) return { channel: c, program: p };
  }
  return null;
}

// A backup for channelId: a channel of the same network on the viewer's favorites lists (the lists
// with this channel first, in list order), showing the same thing now. skip: channel ids already tried.
// -> { channel, program } or null
function findBackup(core, channelId, skip = [], now = Date.now()) {
  const byId = new Map(core.channels.map((c) => [c.id, c]));
  const ch = byId.get(channelId);
  if (!ch) return null;
  const net = network(ch);
  const call = net ? '' : callsign(ch);
  if (!net && !call) { const key = cableKey(ch); return key ? findCableBackup(core, ch, key, skip, now) : null; }
  const same = (c) => (net ? network(c) === net : callsign(c) === call);
  const mine = onNow(core.programsFor(ch), now);
  if (!mine) return null; // no listing: there's no way to check a backup shows the same thing
  const enabled = new Set(core.sources.filter((s) => s.enabled).map((s) => s.id));
  const lists = [...(core.favLists || [])].sort((x, y) => y.channelIds.includes(channelId) - x.channelIds.includes(channelId));
  const pool = [...lists.flatMap((l) => l.channelIds), ...core.channels.filter((c) => c.favorite).map((c) => c.id)];
  const seen = new Set([channelId, ...skip]);
  for (const id of pool) {
    if (seen.has(id)) continue;
    seen.add(id);
    const c = byId.get(id);
    if (!c || !c.streamUrl || !enabled.has(c.sourceId) || !same(c)) continue;
    const p = onNow(core.programsFor(c), now);
    if (sameShow(mine, p)) return { channel: c, program: p };
  }
  return null;
}

module.exports = { network, callsign, cableKey, sameShow, findBackup };
