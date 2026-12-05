// Home > "🔥 Popular right now" (core/trending.js): big games on national TV now (ESPN) and the
// shows trending on TMDb that are on the guide now or within half an hour, each with the channels
// that have it. OK on a card watches it (or offers the channels when several have it).
/* global App, Player */
const Popular = {
  data: null,
  loading: null,

  async load() {
    if (this.data && Date.now() - this.data.got < 60000) return this.data;
    if (!this.loading) this.loading = api.get('/api/popular/now').then((d) => { this.data = { ...d, got: Date.now() }; return this.data; }).finally(() => { this.loading = null; });
    return this.loading;
  },

  strip() { return '<div class="strip"><h2>🔥 Popular right now</h2><div class="cards" id="popCards"><div class="empty">Seeing what\'s popular...</div></div></div>'; },

  // "On now · 4 NBC", "8:00 PM · 702 AMC", "Live · Q3 4:12 · 32 FOX"
  when(x) {
    const c = x.channels[0];
    const ch = c ? `${c.number ? `${c.number} ` : ''}${c.name}` : '';
    const more = x.channels.length > 1 ? ` +${x.channels.length - 1}` : '';
    if (x.type === 'game') return `${x.state === 'in' ? `Live${x.detail ? ` · ${x.detail}` : ''}` : fmt.when(x.start)} · ${ch}${more}`;
    return `${c && c.onNow ? 'On now' : fmt.when(c.program.start)} · ${ch}${more}`;
  },

  cards(items) {
    return items.map((x, i) => {
      const live = x.channels.some((c) => c.onNow);
      const logos = (x.logos || []).map((l) => `<img src="${esc(pic(l))}" alt="" onerror="this.remove()">`);
      return `<div class="card nav${x.type === 'game' ? ' team-card' : ''}" data-key="pop-${esc(x.id)}" data-pop="${i}">
        <div class="t">${live ? '<span class="dot pulse"></span>' : ''}${logos[0] || ''}${esc(x.title)}${logos[1] || ''}</div>
        <div class="s">${esc(this.when(x))}</div><div class="s">${esc(x.why)}</div></div>`;
    }).join('');
  },

  wire(root) {
    const box = $('#popCards', root);
    if (!box) return;
    this.load().then((d) => {
      if (!document.body.contains(box)) return;
      const items = d.items || [];
      box.innerHTML = items.length ? this.cards(items)
        : `<div class="empty">${d.errors && d.errors.length ? esc(d.errors[0]) : 'None of the trending shows or big games are on your channels right now.'}</div>`;
      $$('[data-pop]', box).forEach((el) => { el.onclick = () => this.open(items[+el.dataset.pop]); });
    }).catch((e) => { if (document.body.contains(box)) box.innerHTML = `<div class="empty">${esc(e.message)}</div>`; });
  },

  row(c) { return { id: c.channelId, number: c.number, name: c.name }; },

  // One channel on now: watch it. Otherwise pick the channel (or see the listing to record it).
  async open(x) {
    if (!x || !x.channels.length) return;
    const first = x.channels[0];
    if (x.channels.length === 1) {
      if (first.onNow) return Player.play('live', first.channelId, { here: true });
      if (first.program) return App.programDialog(this.row(first), first.program);
    }
    const body = `<div class="s">${esc(x.why)}${x.overview ? `<br>${esc(x.overview)}` : ''}</div><div class="s">Channels here that have it:</div>`;
    const choices = x.channels.map((c, i) => ({
      value: i, cls: i === 0 ? 'primary' : '',
      html: `<div>${c.onNow ? '▶ Watch on' : 'ⓘ'} <b>${esc(c.number)} ${esc(c.name)}</b>${c.program ? `<div class="s">${esc(c.program.title)}${c.program.subtitle ? `: ${esc(c.program.subtitle)}` : ''} · ${c.onNow ? `until ${fmt.time(c.program.end)}` : `starts ${fmt.time(c.program.start)}`}</div>` : ''}</div>`,
    }));
    choices.push({ value: null, label: 'Close' });
    const v = await Modal.menu(x.title, body, choices);
    if (v === null || v === undefined) return;
    const c = x.channels[v];
    if (c.onNow) Player.play('live', c.channelId, { here: true });
    else if (c.program) await App.programDialog(this.row(c), c.program);
  },
};
