const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const favGuides = require('../src/core/guide/fav-guides');

const { nameKey } = favGuides;

test('Favorites guide: names boiled down the same way', () => {
  assert.deepEqual(nameKey('TV| BBC AMERICA ᴿᴬᵂ'), { key: 'bbcamerica', country: '' });
  assert.deepEqual(nameKey('US| COMEDY CENTRAL EAST HD'), { key: 'comedycentral', country: 'us' });
  assert.deepEqual(nameKey('UK| COMEDY CENTRAL FHD'), { key: 'comedycentral', country: 'uk' });
  assert.equal(nameKey('PRIME| MOTORTREND FAST TV ᴴᴰ').key, nameKey('MotorTrendFastTv.us', { fromId: true }).key);
  assert.equal(nameKey('BBCAmerica.us', { fromId: true }).key, 'bbcamerica');
  assert.notEqual(nameKey('US| AMC PLUS').key, nameKey('US| AMC HD').key); // AMC+ is its own channel
  assert.equal(nameKey('TV| COMEDY CENTRAL WEST').key, nameKey('Comedy Central (Pacific)').key);
  assert.notEqual(nameKey('TV| COMEDY CENTRAL WEST').key, nameKey('TV| COMEDY CENTRAL').key); // 3 hours later
});

test('Favorites guide: reads a public file\'s channel list and picks the right country', () => {
  const soon = (h) => new Date(Date.now() + h * 3600000).toISOString().replace(/[-:T]/g, '').slice(0, 14) + ' +0000';
  const xml = `<tv>
    <channel id="ComedyCentral.uk"><display-name>Comedy Central</display-name></channel>
    <channel id="ComedyCentral.us"><display-name>Comedy Central &amp; More</display-name><display-name>Comedy Central</display-name></channel>
    <channel id="Old.us"><display-name>BBC America</display-name></channel>
    <programme start="${soon(-1)}" stop="${soon(30)}" channel="ComedyCentral.uk"><title>x</title></programme>
    <programme start="${soon(-1)}" stop="${soon(20)}" channel="ComedyCentral.us"><title>x</title></programme>
    <programme start="${soon(-5)}" stop="${soon(-4)}" channel="Old.us"><title>x</title></programme>
  </tv>`;
  const list = favGuides.listChannels(xml);
  assert.equal(list.length, 3);
  assert.deepEqual(list[1].names, ['Comedy Central & More', 'Comedy Central']);
  const hits = favGuides.pickFrom(list, [
    { id: 'a', ...nameKey('TV| COMEDY CENTRAL ᴿᴬᵂ') },
    { id: 'b', ...nameKey('UK| COMEDY CENTRAL') },
    { id: 'c', ...nameKey('TV| BBC AMERICA') }, // its listings ran out
  ]);
  assert.equal(hits.get('a').guideId, 'ComedyCentral.us');
  assert.equal(hits.get('b').guideId, 'ComedyCentral.uk');
  assert.ok(!hits.has('c'));
});

function makeCore() {
  const { DvrCore } = require('../src/core');
  const core = new DvrCore({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'gtv-favg-')) });
  const now = Date.now();
  const progs = [{ start: now - 3600000, end: now + 5 * 3600000, title: 'Show' }];
  core.store.write('guidedata', {
    channels: [
      { id: 'p|BBCAmerica.us', rawId: 'BBCAmerica.us', names: ['USA| BBC AMERICA HD'], number: '', logo: '', providerId: 'p', providerName: 'Web2 guide' },
      { id: 'p|ComedyCentral.uk', rawId: 'ComedyCentral.uk', names: ['UK| COMEDY CENTRAL FHD'], number: '', logo: '', providerId: 'p', providerName: 'Web2 guide' },
      { id: 'p|ComedyCentral.us', rawId: 'ComedyCentral.us', names: ['USA| COMEDY CENTRAL HD'], number: '', logo: '', providerId: 'p', providerName: 'Web2 guide' },
      { id: 'p|HallmarkMoviesMysteries.us', rawId: 'HallmarkMoviesMysteries.us', names: ['HMM'], number: '', logo: '', providerId: 'p', providerName: 'Web2 guide' },
    ],
    programs: { 'p|BBCAmerica.us': progs, 'p|ComedyCentral.uk': progs, 'p|ComedyCentral.us': progs, 'p|HallmarkMoviesMysteries.us': progs },
  });
  const ch = (id, name, extra = {}) => ({ id, sourceId: 's', number: id, name, mapMode: 'auto', guideId: null, ...extra });
  core.store.write('channels', [
    ch('1', 'US| HALLMARK MYSTERY HD', { tvgId: 'HallmarkMoviesMysteries.us' }), // matched by its guide ID
    ch('2', 'TV| HALLMARK MYSTERY ᴿᴬᵂ', { favorite: true }), // same channel, no guide ID
    ch('3', 'TV| COMEDY CENTRAL ᴿᴬᵂ'), // on Gary's list
    ch('4', 'PRIME| MOTORTREND FAST TV ᴿᴬᵂ', { favorite: true }), // nowhere here
    ch('5', 'TV| BBC AMERICA ᴿᴬᵂ'), // not a favorite: left alone
    ch('6', 'PRIME| BBC AMERICA ᴿᴬᵂ', { favorite: true, mapMode: 'none' }), // you said no guide
  ]);
  core.store.write('favlists', [{ id: 'g', name: 'Gary', channelIds: ['3'] }]);
  return core;
}

test('Favorites guide: other feeds of the same channel and the guides already here', () => {
  const core = makeCore();
  core.reconcileChannels();
  const by = Object.fromEntries(core.channels.map((c) => [c.id, c]));
  assert.equal(by['1'].guideId, 'p|HallmarkMoviesMysteries.us');
  assert.equal(by['2'].guideId, 'p|HallmarkMoviesMysteries.us');
  assert.match(by['2'].matchReason, /same channel as US\| HALLMARK MYSTERY HD/);
  assert.equal(by['3'].guideId, 'p|ComedyCentral.us'); // the US one, not the UK one
  assert.match(by['3'].matchReason, /^favorite: similar name in Web2 guide/);
  assert.equal(by['4'].guideId, null);
  assert.equal(by['5'].guideId, null);
  assert.equal(by['6'].guideId, null);
  assert.deepEqual(core.favsWithoutGuide().map((c) => c.id), ['4']);
});

test('Favorites guide: found in a public file, added to the extra guide', async () => {
  const core = makeCore();
  core.reconcileChannels();
  const real = favGuides.scanFile;
  const asked = [];
  favGuides.scanFile = async (url) => {
    asked.push(url);
    return url.includes('US2') ? [{ id: 'MotorTrend.FAST.TV.us2', names: ['MotorTrend FAST TV'], hoursAhead: 48 }] : [];
  };
  try {
    const st = await core.findFavGuides();
    assert.deepEqual(st.added, ['PRIME| MOTORTREND FAST TV ᴿᴬᵂ (Extra guide (epgshare01 US2))']);
    assert.deepEqual(st.missing, []);
    assert.equal(asked.length, 1); // stops once everything's found
    const us2 = core.guides.find((g) => g.builtin === 'epgshare-us2');
    assert.ok(us2.config.only.includes('MotorTrend.FAST.TV.us2'));
    assert.ok(us2.config.only.includes('Marquee.Sports.Network.HD.us2')); // Marquee stays
    clearTimeout(core.soonTimer);

    // Downloaded: matched to that one channel only.
    const gd = core.guideData;
    core.store.write('guidedata', {
      channels: [...gd.channels, { id: `${us2.id}|MotorTrend.FAST.TV.us2`, rawId: 'MotorTrend.FAST.TV.us2', names: ['MotorTrend FAST TV'], number: '', logo: '', providerId: us2.id }],
      programs: { ...gd.programs, [`${us2.id}|MotorTrend.FAST.TV.us2`]: [{ start: Date.now(), end: Date.now() + 3600000, title: 'Wheeler Dealers' }] },
    });
    core.store.write('channels', [...core.channels, { id: '7', sourceId: 's', number: '7', name: 'US| MOTORTREND FAST TV', mapMode: 'auto', guideId: null }]);
    core.reconcileChannels();
    const by = Object.fromEntries(core.channels.map((c) => [c.id, c]));
    assert.equal(by['4'].guideId, `${us2.id}|MotorTrend.FAST.TV.us2`);
    assert.match(by['4'].matchReason, /^found for favorites/);

    // Looked for recently: not downloaded again. Taken off favorites: dropped from the extra guide.
    asked.length = 0;
    await core.findFavGuides();
    assert.equal(asked.length, 0);
    core.store.write('channels', core.channels.map((c) => (c.id === '4' ? { ...c, favorite: false } : c)));
    await core.findFavGuides();
    assert.ok(!core.guides.find((g) => g.builtin === 'epgshare-us2').config.only.includes('MotorTrend.FAST.TV.us2'));
    clearTimeout(core.soonTimer);
  } finally {
    favGuides.scanFile = real;
  }
});
