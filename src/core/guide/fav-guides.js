// Guide listings for favorite channels nothing matched (the favorites and every favorites list,
// such as Gary's). IPTV plans name the same channel many ways ("TV| BBC AMERICA ᴿᴬᵂ",
// "PRIME| MOTORTREND FAST TV", "COMEDY CENTRAL EAST HD"), so a channel's name is boiled down
// to a key ("bbcamerica") and looked for, in this order:
//   1. another channel with the same key that already has listings (same channel, other feed),
//   2. the guides already downloaded (the plan's own guide lists most channels under one name),
//   3. public XMLTV files (CATALOG below). What's found there is added to the extra guide
//      (index.js extraGuideList), so it's downloaded and kept up to date like Marquee's.
const fs = require('fs');
const zlib = require('zlib');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

const EPG = 'https://epgshare01.online/epgshare01/epg_ripper_';
// In order of preference. The ids match extra-guides.json / free-guides.json, so a channel found in
// a file already downloaded for those is added to that guide, not a second copy of the file.
const CATALOG = [
  { id: 'epgshare-us2', name: 'Extra guide (epgshare01 US2)', url: `${EPG}US2.xml.gz`, country: 'us' },
  { id: 'epgshare-us-sports', name: 'Extra guide (epgshare01 US sports)', url: `${EPG}US_SPORTS1.xml.gz`, country: 'us' },
  { id: 'free-plex', name: 'Free TV guide (Plex)', url: `${EPG}PLEX1.xml.gz`, country: 'us' },
  { id: 'free-pluto', name: 'Free TV guide (Pluto)', url: 'https://i.mjh.nz/PlutoTV/us.xml.gz', country: 'us' },
  { id: 'free-samsung', name: 'Free TV guide (Samsung TV Plus)', url: 'https://i.mjh.nz/SamsungTVPlus/us.xml.gz', country: 'us' },
  { id: 'free-roku', name: 'Free TV guide (Roku)', url: 'https://i.mjh.nz/Roku/all.xml.gz', country: 'us' },
  { id: 'free-distro', name: 'Free TV guide (DistroTV)', url: `${EPG}DISTROTV1.xml.gz`, country: 'us' },
  { id: 'epgshare-ca2', name: 'Extra guide (epgshare01 Canada)', url: `${EPG}CA2.xml.gz`, country: 'ca' },
  { id: 'epgshare-uk1', name: 'Extra guide (epgshare01 UK)', url: `${EPG}UK1.xml.gz`, country: 'uk' },
];

// Words that say how a feed is sent, not which channel it is. East is the usual feed; West and
// Pacific are 3 hours later, so they stay part of the name.
const NOISE = new Set(['the', 'tv', 'channel', 'network', 'hd', 'fhd', 'uhd', 'sd', 'hq', '4k', '8k', 'hevc', 'h264', 'h265',
  'raw', 'east', 'eastern', 'feed', 'us', 'usa', 'live', 'backup', '1080p', '720p', '1080', '720', '50fps', '60fps', 'fps', 'vip']);
const COUNTRIES = { us: 'us', usa: 'us', uk: 'uk', gb: 'uk', ca: 'ca', can: 'ca', mx: 'mx', es: 'es', fr: 'fr', de: 'de', it: 'it', pt: 'pt', br: 'br', au: 'au', nz: 'nz', ie: 'ie', in: 'in', nl: 'nl', be: 'be', ar: 'ar', za: 'za', il: 'il', isr: 'il', ro: 'ro', pl: 'pl', tr: 'tr', se: 'se', no: 'no', dk: 'dk', fi: 'fi', gr: 'gr', ph: 'ph', latino: 'latin', lat: 'latin', arab: 'ar', ar2: 'ar' };

// "US| COMEDY CENTRAL EAST HD" -> { key: 'comedycentral', country: 'us' }.
// "PRIME| BBC AMERICA ᴿᴬᵂ" -> { key: 'bbcamerica', country: '' } (PRIME isn't a country).
// fromId: an XMLTV channel id such as "MotorTrendFastTv.us" (words split at capitals).
function nameKey(raw, { fromId = false } = {}) {
  let s = String(raw || '');
  let country = '';
  if (fromId) {
    const m = /^(.*?)[._-]([a-z]{2,3})\d?$/i.exec(s);
    if (m && COUNTRIES[m[2].toLowerCase()]) { country = COUNTRIES[m[2].toLowerCase()]; s = m[1]; }
    s = s.replace(/[._]/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Za-z])(\d)/g, '$1 $2');
  }
  const pre = /^\s*([^|:]{1,10})\s*[|:]\s*(?=\S)/.exec(s); // "US|", "TV|", "PRIME|", "UK:"
  if (pre) { const c = COUNTRIES[pre[1].trim().toLowerCase()]; if (c) country = c; s = s.slice(pre[0].length); }
  const paren = /\((us|usa|uk|ca)\)/i.exec(s);
  if (paren && !country) country = COUNTRIES[paren[1].toLowerCase()];
  s = s
    .replace(/[ʰ-˿ᴀ-ᶿ⁰-₟℀-⅏①-➿⬀-⯿︀-️]|[\uD800-\uDFFF]/g, ' ') // ᴴᴰ ᴿᴬᵂ ⁶⁰ᶠᵖˢ, symbols, emoji
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ').replace(/\+/g, ' plus ')
    .replace(/\[[^\]]*\]/g, ' ').replace(/\((us|usa|uk|ca|east|eastern|feed|hd|eastern feed)\)/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ');
  const words = s.split(' ').filter((w) => w && !NOISE.has(w)).map((w) => (w === 'pacific' ? 'west' : w)); // the West feed is often "(Pacific)"
  return { key: words.join(''), country };
}

// A channel and a listing go together when neither names a country, or both name the same one.
const sameCountry = (a, b) => !a || !b || a === b;

// ---------- reading a public XMLTV file (on a thread of its own: some are 100 MB) ----------
const unxml = (s) => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (m, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, '&');

// The channels in an XMLTV file and how many hours of listings each has left; no programmes kept.
function listChannels(xml, now = Date.now()) {
  const { parseTime } = require('./xmltv');
  const out = new Map();
  const reCh = /<channel\b[^>]*?\bid="([^"]*)"[^>]*>([\s\S]*?)<\/channel>/g;
  for (let m; (m = reCh.exec(xml));) {
    const names = [];
    const reName = /<display-name\b[^>]*>([^<]*)<\/display-name>/g;
    for (let n; (n = reName.exec(m[2]));) names.push(unxml(n[1]).trim());
    out.set(unxml(m[1]), { id: unxml(m[1]), names: names.filter(Boolean), last: 0 });
  }
  const reP = /<programme\b([^>]*)>/g;
  for (let m; (m = reP.exec(xml));) {
    const ch = /\bchannel="([^"]*)"/.exec(m[1]);
    const stop = /\bstop="([^"]*)"/.exec(m[1]);
    const c = ch && out.get(unxml(ch[1]));
    if (c && stop) { const t = parseTime(stop[1]); if (t > c.last) c.last = t; }
  }
  return [...out.values()].map((c) => ({ id: c.id, names: c.names, hoursAhead: Math.max(0, (c.last - now) / 3600000) }));
}

async function scanHere(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(180000) });
  if (!res.ok) throw new Error(`download failed (${res.status})`);
  let buf = Buffer.from(await res.arrayBuffer());
  if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
  return listChannels(buf.toString('utf8'));
}

function scanFile(url) {
  return new Promise((resolve, reject) => {
    let worker;
    try { worker = new Worker(__filename, { workerData: { favScan: url } }); } catch (_) { return scanHere(url).then(resolve, reject); }
    let answered = false;
    worker.once('message', (m) => { answered = true; if (m.error) reject(new Error(m.error)); else resolve(m.data); });
    worker.once('error', (e) => { if (!answered) { answered = true; reject(e); } });
    worker.once('exit', (code) => { if (!answered) { answered = true; reject(new Error(`stopped (${code})`)); } });
  });
}

if (!isMainThread && workerData && workerData.favScan) {
  scanHere(workerData.favScan).then((data) => parentPort.postMessage({ data }), (e) => parentPort.postMessage({ error: e.message }));
}

// The best of several listings for one channel: one from the channel's own country before one
// that names none, then the one with the most listings ahead. country: the channel's ('' = US).
function best(cands, country) {
  const want = country || 'us';
  let top = null;
  for (const c of cands || []) {
    if (!sameCountry(want, c.country)) continue;
    const rank = (c.country === want ? 1e6 : 0) + Math.min(c.hoursAhead, 1e5);
    if (!top || rank > top.rank) top = { ...c, rank };
  }
  return top;
}

// The best listing for each wanted channel in one file's channel list.
// wanted: [{ id, key, country }] -> Map(channel id -> { guideId, name, hoursAhead })
function pickFrom(list, wanted, fileCountry = '') {
  const byKey = new Map();
  for (const c of list) {
    if (!(c.hoursAhead > 0)) continue; // nothing left to show
    const keys = [...c.names.map((n) => nameKey(n)), nameKey(c.id, { fromId: true })];
    const country = keys.map((k) => k.country).find(Boolean) || fileCountry;
    for (const k of new Set(keys.map((x) => x.key).filter(Boolean))) {
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push({ guideId: c.id, name: c.names[0] || c.id, hoursAhead: c.hoursAhead, country });
    }
  }
  const out = new Map();
  for (const w of wanted) {
    const hit = best(byKey.get(w.key), w.country);
    if (hit) out.set(w.id, hit);
  }
  return out;
}

module.exports = { CATALOG, nameKey, sameCountry, best, listChannels, pickFrom, scanFile };
