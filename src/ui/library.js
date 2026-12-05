// Movies and Shows: the on-demand library of the IPTV provider (core/vod.js).
// Categories down the left, posters on the right; a show opens its seasons and
// episodes. Where you stopped is remembered, so "Continue watching" picks up there.
// The panel on the right shows TMDb's poster, rating and synopsis for the
// highlighted title (core/tmdb.js), or says why it can't.
/* global App, Player, SearchView, Watch */
const PAGE = 60; // posters drawn at a time; "More" adds the next lot (TVs slow down with thousands)

// The filters above the posters: release year, lowest rating, and the order.
const THIS_YEAR = new Date().getFullYear();
const YEARS = [
  { id: '', label: 'Any year' },
  { id: 'y0', label: `This year (${THIS_YEAR})`, from: THIS_YEAR, to: THIS_YEAR },
  { id: 'y1', label: `Last year (${THIS_YEAR - 1})`, from: THIS_YEAR - 1, to: THIS_YEAR - 1 },
  { id: 'y5', label: `Last 5 years (${THIS_YEAR - 4}-${THIS_YEAR})`, from: THIS_YEAR - 4, to: THIS_YEAR },
  ...[2020, 2010, 2000, 1990, 1980].map((d) => ({ id: `d${d}`, label: `${d}s`, from: d, to: d + 9 })),
  { id: 'old', label: 'Before 1980', from: 0, to: 1979 },
];
const RATINGS = [{ min: 0, label: 'Any rating' }, ...[9, 8, 7, 6, 5].map((n) => ({ min: n, label: `★ ${n} and up` }))];
const SORTS = [
  { id: '', label: 'Newest added' },
  { id: 'rating', label: 'Highest rated' },
  { id: 'new', label: 'Newest release' },
  { id: 'old', label: 'Oldest release' },
  { id: 'az', label: 'A to Z' },
];

function libraryView(kind) {
  const movies = kind === 'movies';
  const view = {
    title: movies ? 'Movies' : 'Shows',
    hints: [['←→↑↓', 'Move'], ['OK', movies ? 'Watch' : 'Open'], ['M', 'Menu'], ['Esc', 'Back']],
    cats: null, catId: null, items: {}, shown: PAGE, flt: loadFilters(kind), info: null, show: null, fromElsewhere: false, season: null, loadTimer: null, infoTimer: null, looked: new Map(),

    // TMDb's answer for a title -> { status: found | none | nokey | error, ... }. Kept for this visit.
    tmdb(name, year) {
      const k = `${name}|${year || ''}`;
      if (!this.looked.has(k)) {
        const p = api.get(`/api/tmdb?kind=${kind}&name=${encodeURIComponent(name)}&year=${encodeURIComponent(year || '')}`).catch((e) => ({ status: 'error', error: e.message }));
        this.looked.set(k, p);
        p.then((r) => { if (r.status === 'error' || r.status === 'nokey') this.looked.delete(k); }); // try again next time
      }
      return this.looked.get(k);
    },

    // A title's recordings in My Recordings (a download of it, or recorded off TV), for under its details.
    recHtml(v) { return v ? App.recordingsHtml(App.recordingsFor({ vodId: v.id, title: v.name }), { episodes: !movies }) : ''; },
    epRecHtml(e) {
      const s = this.show;
      return e && s ? App.recordingsHtml(App.recordingsFor({ vodId: e.id, title: s.name, season: e.season, episode: e.episode }), { episodes: true }) : '';
    },

    // The info panel follows the highlighted poster (after a moment, so scrolling stays quick).
    showInfo(v) {
      const box = $('#vodInfo');
      if (!box || !v) return;
      clearTimeout(this.infoTimer);
      const head = `<div class="it">${esc(v.name)}</div><div class="im">${esc([v.year, v.rating ? `★ ${(+v.rating).toFixed(1)}` : ''].filter(Boolean).join(' · '))}</div>`;
      const recs = this.recHtml(v);
      box.innerHTML = `${head}<div class="is">Looking up info...</div>${recs}`;
      this.infoTimer = setTimeout(async () => {
        // A trending title not in the library: TMDb's own details came with it.
        const t = v.away ? { status: 'found', tmdbId: v.tmdbId, title: v.name, year: v.year, rating: v.rating, overview: v.plot, poster: v.poster } : await this.tmdb(v.lookup || v.name, v.year);
        if ($('#vodInfo') !== box || box.dataset.for !== v.id) return; // moved on
        if (t.status !== 'found') {
          const why = { nokey: 'Add a TMDb key (Settings &gt; Movies &amp; Shows, on the PC or server screen) for posters, ratings and synopses.', none: 'TMDb has nothing for this title.' }[t.status] || `Couldn't get info: ${esc(t.error || 'TMDb did not answer')}`;
          box.innerHTML = `${head}${v.plot ? `<div class="ip">${esc(v.plot)}</div>` : ''}<div class="is">${why}</div>${recs}`;
          return;
        }
        box.innerHTML = `${t.poster ? `<img src="${esc(pic(t.poster))}" alt="" onerror="this.remove()">` : ''}<div class="it">${esc(t.title)}</div>
          <div class="im">${esc([t.year, t.rating ? `★ ${(+t.rating).toFixed(1)} on TMDb` : ''].filter(Boolean).join(' · '))}</div>
          <div class="ip">${esc(t.overview || v.plot || 'No synopsis.')}</div><div class="watch-slot"></div>${recs}`;
        Watch.get(kind, t).then((list) => { const slot = box.dataset.for === v.id && $('.watch-slot', box); if (slot) slot.innerHTML = Watch.line(list); });
        // TMDb's rating, if the list still had the provider's: the card says the same as this panel.
        if (t.rating && +t.rating !== +v.rating) {
          v.rating = t.rating; v.ratingFrom = 'tmdb';
          const ps = $(`[data-item="${CSS.escape(v.id)}"] .ps`);
          if (ps) ps.innerHTML = this.psText(v);
        }
        // A poster the provider didn't have
        const card = $(`[data-item="${CSS.escape(v.id)}"] .pimg.none, [data-cont="${CSS.escape(v.id)}"] .pimg.none`);
        if (card && t.poster) { card.classList.remove('none'); card.insertAdjacentHTML('afterbegin', `<img src="${esc(pic(t.poster))}" alt="">`); }
      }, 300);
      box.dataset.for = v.id;
    },

    // What's saved for this screen: a movie (m~) or an episode (e~).
    continueItems() { return (this.info ? this.info.continue : []).filter((c) => c.id.startsWith(movies ? 'm~' : 'e~')); },

    // Favorite movies (m~) or shows (s~).
    favItems() { return ((this.info && this.info.favorites) || []).filter((f) => f.id.startsWith(movies ? 'm~' : 's~')); },
    isFav(id) { return ((this.info && this.info.favorites) || []).some((f) => f.id === id); },
    async toggleFav(v) {
      const on = !this.isFav(v.id);
      await api.put(`/api/vod/favorite/${encodeURIComponent(v.id)}`, { on, item: { name: v.name, poster: v.poster, year: v.year, rating: v.rating } });
      this.info = await api.get('/api/vod');
      (movies ? ShowsView : MoviesView).info = this.info;
      toast(on ? `★ Added ${v.name} to your favorite ${kind}` : `Took ${v.name} off your favorites`);
      if (App.view === this && !this.show) { if (this.catId === 'favorites' && !this.favItems().length) this.catId = null; App.render(); }
    },
    favItem(v) { return { label: this.isFav(v.id) ? '★ Take off favorites' : '☆ Add to favorites', run: () => this.toggleFav(v) }; },

    async render(root) {
      if (!this.cats) root.innerHTML = '<div class="empty">Loading...</div>';
      try {
        // Where things were stopped changes as you watch, so that's read every time.
        [this.info, this.cats] = await Promise.all([api.get('/api/vod'), this.cats || api.get(`/api/vod/${kind}/categories`)]);
      } catch (e) { root.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
      if (!this.catId || (this.catId === 'continue' && !this.continueItems().length) || (this.catId === 'favorites' && !this.favItems().length)) {
        this.catId = this.continueItems().length ? 'continue' : this.favItems().length ? 'favorites' : (this.cats[0] || {}).id;
      }
      if (this.show) {
        // Back from the player: what's been watched (and so Up next) may have changed.
        try { const f = await api.get(`/api/vod/show/${encodeURIComponent(this.show.id)}`); this.show.watched = f.watched; this.show.next = f.next; } catch (_) { /* keep what we had */ }
        return this.renderShow(root);
      }
      if (!this.info.providers) {
        root.innerHTML = `<div class="empty">${this.title} come from an IPTV provider. Add yours in Settings &gt; Sources (IPTV provider: server, username &amp; password).</div>`;
        return;
      }
      if (!this.cats.length) { root.innerHTML = `<div class="empty">Your IPTV provider didn't list any ${kind}. It may not include them, or it didn't answer; try again later.</div>`; return; }
      const cont = this.continueItems();
      const cats = [...(cont.length ? [{ id: 'continue', name: '▶ Continue watching' }] : []), ...(this.favItems().length ? [{ id: 'favorites', name: '★ Favorites' }] : []), { id: 'trending', name: '🔥 Trending now' }, { id: 'top', name: '🏆 Top rated' }, ...this.cats];
      root.innerHTML = `
        <div class="library">
          <div class="list cats">${cats.map((c) => `<div class="item nav${c.id === this.catId ? ' picked' : ''}" data-key="c-${esc(c.id)}" data-cat="${esc(c.id)}"><div class="main"><div class="t">${esc(c.name)}</div></div></div>`).join('')}</div>
          <div class="pcol"><div class="vfilters" id="vfilters"></div><div class="posters" id="posters"></div></div>
          <div class="vod-panel" id="vodInfo"><div class="is">Highlight a title to see what it's about.</div></div>
        </div>`;
      $$('[data-cat]', root).forEach((el) => {
        el.onclick = () => this.pick(el.dataset.cat, true);
        // Highlighting a category shows it after a moment, so scrolling down the list stays quick.
        el._onFocus = () => { clearTimeout(this.loadTimer); this.loadTimer = setTimeout(() => this.pick(el.dataset.cat), 450); };
      });
      if (this.catId === 'continue' || this.catId === 'favorites' || this.items[this.itemsKey(this.catId)]) this.paintPosters(); else this.pick(this.catId);
    },

    async pick(catId, focusFirst) {
      const loaded = catId === 'continue' || catId === 'favorites' || this.items[this.itemsKey(catId)];
      if (catId === this.catId && $('#posters').dataset.cat === catId && loaded) { if (focusFirst) Nav.focus($('#posters .nav')); return; }
      if (catId !== this.catId) { this.catId = catId; this.shown = PAGE; }
      $$('[data-cat]').forEach((el) => el.classList.toggle('picked', el.dataset.cat === catId));
      const key = this.itemsKey(catId);
      if (catId !== 'continue' && catId !== 'favorites' && !this.items[key]) {
        this.paintBar();
        $('#posters').innerHTML = `<div class="empty">${catId === 'top' ? `Finding the best-rated ${kind}...` : catId === 'trending' ? `Finding what people are watching...` : 'Loading...'}</div>`;
        try {
          // Trending: TMDb's trending titles that are in the library, then the top ones that aren't (core/trending.js).
          this.items[key] = catId === 'trending' ? (await api.get(`/api/vod/${kind}/trending`)).items
            : await api.get(catId === 'top' ? this.topUrl() : `/api/vod/${kind}/category/${encodeURIComponent(catId)}`);
        } catch (e) { $('#posters').innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
        if (this.catId !== catId || App.view !== this || this.itemsKey(catId) !== key) return; // moved on meanwhile
      }
      this.paintPosters();
      if (focusFirst) Nav.focus($('#posters .nav'));
    },

    // Top rated is the whole library, so its years and rating are picked on the server.
    itemsKey(catId) { return catId === 'top' ? `top|${this.flt.year}|${this.flt.min}` : catId; },
    topUrl() {
      const y = YEARS.find((x) => x.id === this.flt.year) || YEARS[0];
      return `/api/vod/${kind}/top?from=${y.from || ''}&to=${y.to || ''}&min=${this.flt.min || ''}`;
    },
    filtersOn() { return !!(this.flt.year || this.flt.min || this.flt.sort); },

    // The list with the year, rating and order picked above the posters.
    filtered(all) {
      const y = YEARS.find((x) => x.id === this.flt.year);
      let out = all.filter((v) => (!y || !y.id || (+v.year && +v.year >= y.from && +v.year <= y.to)) && (!this.flt.min || (v.rating || 0) >= this.flt.min));
      const sort = {
        rating: (a, b) => (b.rating || 0) - (a.rating || 0),
        new: (a, b) => (+b.year || 0) - (+a.year || 0),
        old: (a, b) => (+a.year || 9999) - (+b.year || 9999),
        az: (a, b) => String(a.name).localeCompare(String(b.name), undefined, { numeric: true }),
      }[this.flt.sort];
      if (sort) out = [...out].sort(sort);
      return out;
    },

    // Year / Rating / Sort buttons above the posters (not for Continue watching).
    paintBar() {
      const bar = $('#vfilters');
      if (!bar) return;
      if (this.catId === 'continue') { bar.innerHTML = ''; return; }
      const y = YEARS.find((x) => x.id === this.flt.year) || YEARS[0];
      const r = RATINGS.find((x) => x.min === this.flt.min) || RATINGS[0];
      const o = SORTS.find((x) => x.id === this.flt.sort) || SORTS[0];
      const top = this.catId === 'top';
      bar.innerHTML = `<span class="chip nav${this.flt.year ? ' on' : ''}" data-key="f-year" data-flt="year">📅 ${esc(y.label)}</span>`
        + `<span class="chip nav${this.flt.min ? ' on' : ''}" data-key="f-min" data-flt="min">★ ${esc(r.min ? `${r.min} and up` : r.label)}</span>`
        + `<span class="chip nav${this.flt.sort ? ' on' : ''}" data-key="f-sort" data-flt="sort">⇅ ${esc(top && !this.flt.sort ? 'Best rated first' : o.label)}</span>`
        + (this.filtersOn() ? '<span class="chip nav" data-key="f-clear" data-flt="clear">✕ Clear</span>' : '');
      $$('[data-flt]', bar).forEach((el) => { el.onclick = () => this.pickFilter(el.dataset.flt); });
    },

    async pickFilter(which) {
      let v;
      if (which === 'clear') v = null;
      else if (which === 'year') v = await Modal.menu('Release year', '', YEARS.map((x) => ({ label: x.label, value: x.id || 'any', cls: x.id === this.flt.year ? 'primary' : '' })));
      else if (which === 'min') v = await Modal.menu('Rating', '<div class="s">Ratings are out of 10 (TMDb or your provider). Titles with no rating are hidden when one is picked.</div>', RATINGS.map((x) => ({ label: x.label, value: `r${x.min}`, cls: x.min === this.flt.min ? 'primary' : '' })));
      else v = await Modal.menu('Sort by', '', SORTS.map((x) => ({ label: x.id || this.catId !== 'top' ? x.label : 'Best rated first', value: x.id || 'normal', cls: x.id === this.flt.sort ? 'primary' : '' })));
      if (v === undefined || (v === null && which !== 'clear')) { Nav.focus($(`[data-flt="${which}"]`)); return; }
      if (which === 'clear') this.flt = { year: '', min: 0, sort: '' };
      if (which === 'year') this.flt.year = v === 'any' ? '' : v;
      if (which === 'min') this.flt.min = +String(v).slice(1) || 0;
      if (which === 'sort') this.flt.sort = v === 'normal' ? '' : v;
      saveFilters(kind, this.flt);
      this.shown = PAGE;
      const back = which === 'clear' ? 'year' : which;
      if (this.catId === 'top' && !this.items[this.itemsKey('top')]) await this.pick('top');
      else this.paintPosters();
      Nav.focus($(`[data-flt="${back}"]`) || $('#posters .nav'));
    },

    // The line under a poster. Ratings show one decimal (7.8, 9.0), like the details panel.
    psText(v) {
      return [v.trend && this.catId === 'trending' ? (v.away ? `🔥 #${v.trend} · Not in your library` : `🔥 #${v.trend}`) : '', v.q > 0 ? '✓ Plays well' : v.q < 0 ? '⚠ Didn\'t play well' : '', v.year, v.rating ? `★ ${(+v.rating).toFixed(1)}` : ''].filter(Boolean).map(esc).join(' · ');
    },

    paintPosters() {
      const box = $('#posters');
      if (!box) return;
      box.dataset.cat = this.catId;
      this.paintBar();
      if (this.catId === 'continue') {
        box.innerHTML = this.continueItems().map((c) => `<div class="poster nav" data-key="p-${esc(c.id)}" data-cont="${esc(c.id)}">${img(c.poster, c.title)}
          <div class="pt">${esc(c.title)}</div><div class="ps">${c.next ? `Up next · ${esc(c.subtitle || '')}` : `${esc(c.subtitle || '')}${c.subtitle ? ' · ' : ''}${fmt.clock(c.position)}`}</div>
          ${c.duration && !c.next ? `<div class="pbar"><i style="width:${Math.min(100, (c.position / c.duration) * 100)}%"></i></div>` : ''}</div>`).join('');
        $$('[data-cont]', box).forEach((el) => {
          const c = () => this.continueItems().find((x) => x.id === el.dataset.cont);
          el.onclick = () => this.resumeMenu(c());
          el._onFocus = () => { const x = c(); if (x) this.showInfo({ id: x.id, name: x.title, year: movies ? x.subtitle : '' }); };
        });
        return;
      }
      const raw = this.catId === 'favorites' ? this.favItems() : this.items[this.itemsKey(this.catId)];
      if (!raw) return;
      if (!raw.length && this.catId === 'trending' && !this.filtersOn()) { box.innerHTML = `<div class="empty">Nothing trending right now. Try again later.</div>`; return; }
      if (!raw.length && this.catId === 'top' && !this.filtersOn()) { box.innerHTML = `<div class="empty">None of your provider's ${kind} have a rating yet.</div>`; return; }
      if (!raw.length && !this.filtersOn()) { box.innerHTML = '<div class="empty">Nothing in this category.</div>'; return; }
      const all = this.filtered(raw);
      if (!all.length) {
        box.innerHTML = `<div class="empty">Nothing here matches the year or rating picked above.<br><span class="btn nav" data-key="f-none" id="fNone">✕ Clear the filters</span></div>`;
        $('#fNone', box).onclick = () => this.pickFilter('clear');
        return;
      }
      box.innerHTML = all.slice(0, this.shown).map((v) => `<div class="poster nav" data-key="p-${esc(v.id)}" data-item="${esc(v.id)}">${this.isFav(v.id) ? '<span class="pfav">★</span>' : ''}${img(v.poster, v.name)}
          <div class="pt">${esc(v.name)}</div><div class="ps">${this.psText(v)}</div></div>`).join('')
        + (all.length > this.shown ? `<div class="poster more nav" data-key="more" id="more"><div class="pt">More (${all.length - this.shown} left)</div></div>` : '');
      $$('[data-item]', box).forEach((el) => {
        const v = () => all.find((x) => x.id === el.dataset.item);
        el.onclick = () => this.open(v());
        el._onFocus = () => this.showInfo(v());
      });
      const more = $('#more', box);
      if (more) {
        more.onclick = () => {
          const next = all[this.shown];
          this.shown += PAGE;
          this.paintPosters();
          Nav.focus($(`[data-item="${CSS.escape(next.id)}"]`, box));
        };
      }
    },

    async open(v) {
      if (!v) return;
      if (v.away) return this.openAway(v);
      if (!movies) { // a show: its seasons and episodes
        let t;
        try { [this.show, t] = await Promise.all([api.get(`/api/vod/show/${encodeURIComponent(v.id)}`), this.tmdb(v.name || '', v.year)]); } catch (e) { toast(e.message); return; }
        this.show.poster ||= v.poster || (t.status === 'found' && t.poster) || '';
        if (t.status === 'found') { this.show.plot ||= t.overview; this.show.rating = t.rating || this.show.rating; this.show.year ||= t.year; }
        this.show.tmdb = t;
        this.show.watch = await Watch.get(kind, t);
        // Land on the episode to watch next (after the last one watched), else the very first.
        const all = this.show.seasons.flatMap((x) => x.episodes);
        const land = all.find((e) => e.id === this.show.next) || all[0];
        this.season = land ? land.season : (this.show.seasons[0] || {}).season;
        const focus = land ? `e-${land.id}` : null;
        this.fromElsewhere = App.view !== this; // opened from Search: Back goes back there
        if (this.fromElsewhere) App.go(kind, { focus }); else App.render(focus);
        return;
      }
      let m = v;
      try { m = { ...v, ...(await api.get(`/api/vod/movie/${encodeURIComponent(v.id)}`)) }; } catch (_) { /* play anyway */ }
      const t = await this.tmdb(v.name, v.year);
      if (t.status === 'found') { m.plot ||= t.overview; m.rating = t.rating || m.rating; m.poster ||= t.poster; m.year ||= t.year; }
      const watch = await Watch.get(kind, t);
      const saved = this.continueItems().find((c) => c.id === v.id);
      const choices = saved
        ? [{ label: `▶  Resume from ${fmt.clock(saved.position)}`, value: 'resume', cls: 'primary' }, { label: '⟲  Start over', value: 'play' }]
        : [{ label: '▶  Watch', value: 'play', cls: 'primary' }];
      choices.push(App.downloadChoice(v.id)); // near the top, so it's on screen without scrolling
      choices.push(...Watch.choices(watch));
      choices.push({ label: this.isFav(v.id) ? '★ Take off favorites' : '☆ Add to favorites', value: 'fav' }, { label: 'Close', value: null });
      const body = `<div class="vod-info">${m.poster ? `<img src="${esc(pic(m.poster))}" alt="">` : ''}<div>
        <div class="meta" style="color:var(--muted)">${esc([m.year, m.genre, m.duration ? fmt.dur(m.duration * 1000) : '', m.rating ? `★ ${(+m.rating).toFixed(1)}` : ''].filter(Boolean).join(' · '))}</div>
        <div class="s" style="color:#c4d1e6;line-height:1.5">${esc(m.plot || '')}</div>
        ${m.cast ? `<div class="s" style="color:var(--muted)">With ${esc(m.cast)}</div>` : ''}${Watch.line(watch)}${this.recHtml(v)}</div></div>`;
      const c = await Modal.menu(m.name, body, choices);
      if (Watch.picked(c)) return;
      const item = { title: m.name, subtitle: m.year || '', duration: m.duration || 0, poster: m.poster || '' };
      if (c === 'resume') Player.play('vod', v.id, { offset: saved.position, item });
      if (c === 'play') Player.play('vod', v.id, { item });
      if (c === 'fav') this.toggleFav({ ...v, poster: v.poster || m.poster, year: v.year || m.year });
      await App.downloadPicked(c, v.id, { title: m.name, year: m.year || '', desc: m.plot || '', poster: m.poster || '', duration: m.duration || 0 });
    },

    // A trending title your provider doesn't have: what it is, and where it streams (Open in Netflix... on Fire TV).
    async openAway(v) {
      const t = { status: 'found', tmdbId: v.tmdbId };
      const watch = await Watch.get(kind, t);
      const body = `<div class="vod-info">${v.poster ? `<img src="${esc(pic(v.poster))}" alt="">` : ''}<div>
        <div class="meta" style="color:var(--muted)">${esc([`🔥 #${v.trend} trending`, v.year, v.rating ? `★ ${v.rating}` : ''].filter(Boolean).join(' · '))}</div>
        <div class="s" style="color:#c4d1e6;line-height:1.5">${esc(v.plot || '')}</div>
        <div class="s" style="color:var(--muted)">Your IPTV provider doesn't have this one.</div>${Watch.line(watch)}</div></div>`;
      const c = await Modal.menu(v.name, body, [...Watch.choices(watch), { label: `⌕ Search for ${v.name}`, value: 'search' }, { label: 'Close', value: null, cls: Watch.choices(watch).length ? '' : 'primary' }]);
      if (Watch.picked(c)) return;
      if (c === 'search') { SearchView.q = v.name; SearchView.kind = 'all'; App.go('search'); SearchView.search(v.name); }
    },

    // ---------- downloads ----------
    // What My Recordings needs for one episode of a show (the open one unless given).
    epItem(e, s = this.show) {
      return { title: s.name, subtitle: e.title && !/^episode \d+$/i.test(e.title) ? e.title : '', season: e.season, episode: e.episode, desc: e.plot || '', poster: e.poster || s.poster || '', duration: e.duration || 0 };
    },
    // Episodes not downloaded yet, one after another (the server downloads them in turn, on a free
    // plan stream). what: "Season 2" / "all 5 seasons", for the messages.
    async downloadEpisodes(show, eps, what) {
      const todo = eps.filter((e) => !App.downloadOf(e.id));
      if (!eps.length) return toast(`${show.name} has no episodes listed for ${what}`);
      if (!todo.length) return toast(`All of ${what} is already downloaded or on its way`);
      if (todo.length > 15 && !(await Modal.confirm(`Download ${what}?`, `${todo.length} episodes of ${show.name} will download one after another, each only while a stream is free. They show up in My Recordings as they finish.`, `Download ${todo.length} episodes`, 'Not now'))) return;
      toast(`⤓ Adding ${todo.length} episode${todo.length === 1 ? '' : 's'} to the downloads...`);
      let n = 0;
      for (const e of todo) if (await App.download(e.id, this.epItem(e, show), true, false)) n++;
      await App.loadAll();
      if (n) toast(`⤓ Downloading ${n} episode${n === 1 ? '' : 's'} of ${show.name} (${what}). They show up in My Recordings.`);
      if (App.view === this && this.show) App.render(Nav.current && Nav.current.dataset.key);
    },
    downloadSeason(season, show = this.show) { return this.downloadEpisodes(show, season.episodes, `Season ${season.season}`); },
    downloadAll(show = this.show) {
      const n = show.seasons.filter((x) => x.episodes.length).length;
      return this.downloadEpisodes(show, show.seasons.flatMap((x) => x.episodes), n === 1 ? `Season ${show.seasons.find((x) => x.episodes.length).season}` : `all ${n} seasons`);
    },
    // From Search (the show isn't open): read its episodes first.
    async downloadShow(v) {
      let s;
      try { s = await api.get(`/api/vod/show/${encodeURIComponent(v.id)}`); } catch (e) { toast(e.message); return; }
      s.poster ||= v.poster || '';
      return this.downloadAll(s);
    },
    // A ⤓ / ✓ next to an episode that's downloading or downloaded.
    dlMark(id) {
      const r = App.downloadOf(id);
      if (!r) return '';
      return r.status === 'importing' ? `⤓ ${r.paused ? 'Paused' : r.waiting ? 'Waiting' : `${r.progress || 0}%`}<br>` : '⤓ Downloaded<br>';
    },

    async resumeMenu(c) {
      if (!c) return;
      const item = { title: c.title, subtitle: c.subtitle, duration: c.duration, poster: c.poster, showId: c.showId };
      const v = await Modal.menu(c.title, `<div class="s">${c.next ? 'Up next: ' : ''}${esc(c.subtitle || '')}</div>`, [
        ...(c.next ? [{ label: '▶  Play', value: 'play', cls: 'primary' }]
          : [{ label: `▶  Resume from ${fmt.clock(c.position)}`, value: 'resume', cls: 'primary' }, { label: '⟲  Start over', value: 'play' }]),
        ...(c.showId ? [{ label: 'All episodes', value: 'show' }] : []), { label: 'Close', value: null }]);
      if (v === 'resume') Player.play('vod', c.id, { offset: c.position, item });
      if (v === 'play') Player.play('vod', c.id, { item });
      if (v === 'show') this.open({ id: c.showId, name: c.title, poster: c.poster });
    },

    // ---------- one show ----------
    renderShow(root) {
      const s = this.show;
      const season = s.seasons.find((x) => x.season === this.season) || s.seasons[0];
      const saved = new Map(this.continueItems().filter((c) => !c.next).map((c) => [c.id, c]));
      const watched = new Set(s.watched || []);
      root.innerHTML = `
        <div class="show">
          <div class="show-head">${s.poster ? `<img src="${esc(pic(s.poster))}" alt="">` : ''}<div>
            <h2><span class="btn nav" data-key="up" id="upBtn">‹ ${esc(this.title)}</span> ${esc(s.name)}</h2>
            <div class="meta">${esc([s.year, s.genre, s.rating ? `★ ${(+s.rating).toFixed(1)}` : '', `${s.seasons.length} season${s.seasons.length === 1 ? '' : 's'}`].filter(Boolean).join(' · '))}</div>
            <div class="desc">${esc(s.plot || '')}</div>
            ${Watch.line(s.watch)}
            <div id="epRec">${this.recHtml(s)}</div>
            <div class="seasons"><span class="btn nav" data-key="favshow" id="favShow">${this.isFav(s.id) ? '★ Favorite' : '☆ Add to favorites'}</span>${Watch.choices(s.watch).map((c) => `<span class="btn nav" data-key="${esc(c.value)}" data-watch="${esc(c.value)}">▶ ${esc(c.value.slice(6))}</span>`).join('')}${s.seasons.map((x) => `<span class="btn nav${x === season ? ' picked' : ''}" data-key="s-${x.season}" data-season="${x.season}">${x.episodes.length && x.episodes.every((e) => watched.has(e.id)) ? '✓ ' : ''}Season ${x.season}</span>`).join('')}${season && season.episodes.length ? `<span class="btn nav" data-key="dlseason" id="dlSeason">⤓ Download Season ${season.season}</span>` : ''}${s.seasons.filter((x) => x.episodes.length).length > 1 ? `<span class="btn nav" data-key="dlall" id="dlAll">⤓ Download all seasons</span>` : ''}</div>
          </div></div>
          <div class="list" id="eps">${season ? season.episodes.map((e) => {
            const at = saved.get(e.id), seen = watched.has(e.id), next = e.id === s.next;
            const mark = this.dlMark(e.id) + (at ? `Stopped at ${fmt.clock(at.position)}<br>` : seen ? '✓ Watched<br>' : next ? '▶ Up next<br>' : '');
            return `<div class="item nav${seen && !at ? ' watched' : ''}" data-key="e-${esc(e.id)}" data-ep="${esc(e.id)}"${seen && !at ? ' style="opacity:.6"' : ''}><div class="main"><div class="t">${seen && !at ? '✓ ' : ''}${e.episode ? `${e.episode}. ` : ''}${esc(e.title)}</div>
              <div class="s">${esc(e.plot || '')}</div></div><div class="m">${mark}${e.duration ? fmt.dur(e.duration * 1000) : ''}</div></div>`;
          }).join('') : '<div class="empty">No episodes listed.</div>'}</div>
        </div>`;
      $('#upBtn', root).onclick = () => this.closeShow();
      if ($('#dlSeason', root)) $('#dlSeason', root).onclick = () => this.downloadSeason(season);
      if ($('#dlAll', root)) $('#dlAll', root).onclick = () => this.downloadAll();
      $('#favShow', root).onclick = async () => { await this.toggleFav({ id: s.id, name: s.name, poster: s.poster, year: s.year, rating: s.rating }); App.render('favshow'); };
      $$('[data-watch]', root).forEach((el) => { el.onclick = () => Watch.picked(el.dataset.watch); });
      $$('[data-season]', root).forEach((el) => { el.onclick = () => { this.season = +el.dataset.season; App.render(`s-${el.dataset.season}`); }; });
      // Under the show's details: the highlighted episode's recording, else the show's.
      const showRecs = this.recHtml(s);
      $$('.nav', root).forEach((el) => { if (!el.dataset.ep) el._onFocus = () => { const b = $('#epRec'); if (b) b.innerHTML = showRecs; }; });
      $$('[data-ep]', root).forEach((el) => {
        el._onFocus = () => { const b = $('#epRec'); if (b) b.innerHTML = this.epRecHtml(season.episodes.find((x) => x.id === el.dataset.ep)); };
        el.onclick = () => {
          const e = season.episodes.find((x) => x.id === el.dataset.ep), at = saved.get(e.id);
          const item = { title: s.name, subtitle: `S${e.season} E${e.episode}${e.title && !/^episode \d+$/i.test(e.title) ? ` · ${e.title}` : ''}`, duration: e.duration, poster: s.poster, showId: s.id };
          if (at) this.resumeMenu({ ...at, id: e.id, ...item });
          else Player.play('vod', e.id, { item });
        };
      });
    },

    // Watched marks, kept on the server; the show is read again for its new Up next.
    async mark(epId, on) {
      const s = this.show;
      try { await api.put(`/api/vod/watched/${encodeURIComponent(epId)}`, { showId: s.id, on }); } catch (e) { toast(e.message); return; }
      await this.reloadShow(`e-${epId}`);
    },
    async markThrough(epId) {
      const s = this.show, eps = s.seasons.flatMap((x) => x.episodes);
      const upTo = eps.findIndex((e) => e.id === epId);
      try {
        for (const e of eps.slice(0, upTo + 1)) if (!(s.watched || []).includes(e.id)) await api.put(`/api/vod/watched/${encodeURIComponent(e.id)}`, { showId: s.id, on: true });
      } catch (e) { toast(e.message); }
      await this.reloadShow(`e-${epId}`);
    },
    async reloadShow(focus) {
      const keep = { poster: this.show.poster, plot: this.show.plot, rating: this.show.rating, year: this.show.year, tmdb: this.show.tmdb, watch: this.show.watch };
      try { this.show = { ...(await api.get(`/api/vod/show/${encodeURIComponent(this.show.id)}`)) }; } catch (_) { return; }
      for (const [k, v] of Object.entries(keep)) this.show[k] ||= v;
      App.render(focus);
    },

    closeShow() {
      const id = this.show.id;
      this.show = null;
      if (this.fromElsewhere) { this.fromElsewhere = false; App.back(); } else App.render(`p-${id}`);
    },

    onBack() {
      if (!this.show) return false;
      this.closeShow();
      return true;
    },

    // → from a category goes into ITS posters straight away (not the ones a category passed
    // on the way had started loading, which then replaced them under the highlight).
    onKey(e) {
      const cat = e.key === 'ArrowRight' && Nav.current && Nav.current.dataset.cat;
      if (!cat) return false;
      clearTimeout(this.loadTimer);
      if (cat === this.catId && $('#posters').dataset.cat === cat) return false; // already showing: just move across
      this.pick(cat, true);
      return true;
    },

    // Hold OK / M / a long press on a poster or an episode.
    menu() {
      const d = (Nav.current && Nav.current.dataset) || {};
      const items = [];
      const all = this.items[this.itemsKey(this.catId)] || [];
      const v = d.item && all.find((x) => x.id === d.item);
      const c = d.cont && this.continueItems().find((x) => x.id === d.cont);
      const fv = v && v.away ? null : v || (d.item && this.favItems().find((x) => x.id === d.item));
      if (v && v.away) items.push({ label: 'ⓘ Where it streams...', run: () => this.openAway(v), cls: 'primary' });
      if (fv) items.push({ label: movies ? '▶ Watch...' : '▦ Episodes', run: () => this.open(fv), cls: 'primary' }, this.favItem(fv));
      if (fv && movies) {
        const dc = App.downloadChoice(fv.id);
        items.push({ label: dc.label.replace(/ {2}/, ' '), run: () => App.downloadPicked(dc.value, fv.id, { title: fv.name, year: fv.year || '', poster: fv.poster || '' }) });
      }
      if (fv && !movies) items.push({ label: '⤓ Download the whole series (every season)', run: () => this.downloadShow(fv) });
      if (c) {
        items.push(c.next ? { label: `▶ Play ${c.subtitle || 'next episode'}`, run: () => Player.play('vod', c.id, { item: c }), cls: 'primary' }
          : { label: `▶ Resume from ${fmt.clock(c.position)}`, run: () => Player.play('vod', c.id, { offset: c.position, item: c }), cls: 'primary' });
        if (c.showId) items.push({ label: 'All episodes', run: () => this.open({ id: c.showId, name: c.title, poster: c.poster }) });
        items.push({ label: '✕ Take off Continue watching', run: async () => { await api.put(`/api/vod/progress/${encodeURIComponent(c.id)}`, { position: 0, remove: true }); App.render(); } });
      }
      if (d.ep) {
        items.push({ label: '▶ Play this episode', run: () => Nav.current.click(), cls: 'primary' });
        const show = this.show, seen = show && (show.watched || []).includes(d.ep);
        const ep = show && show.seasons.flatMap((x) => x.episodes).find((x) => x.id === d.ep);
        if (ep) {
          const c = App.downloadChoice(ep.id);
          items.push({ label: c.label.replace(/ {2}/, ' ').replace(' (watch later, even without the provider)', ' this episode'), run: async () => { await App.downloadPicked(c.value, ep.id, this.epItem(ep)); if (c.value === 'download' && App.view === this) App.render(`e-${ep.id}`); } });
        }
        if (show) {
          items.push({ label: seen ? '○ Mark as not watched' : '✓ Mark as watched', run: async () => { await this.mark(d.ep, !seen); } });
          if (!seen) items.push({ label: '✓ Mark this and earlier episodes watched', run: async () => { await this.markThrough(d.ep); } });
        }
      }
      if (this.show) {
        const sh = this.show, picked = (d.season && sh.seasons.find((x) => x.season === +d.season)) || sh.seasons.find((x) => x.season === this.season);
        if (picked && picked.episodes.length) items.push({ label: `⤓ Download Season ${picked.season} (all ${picked.episodes.length} episodes)`, run: () => this.downloadSeason(picked) });
        if (sh.seasons.filter((x) => x.episodes.length).length > 1) items.push({ label: '⤓ Download the whole series (every season)', run: () => this.downloadAll() });
      }
      if (this.show) items.push(this.favItem({ id: this.show.id, name: this.show.name, poster: this.show.poster, year: this.show.year }), { label: `‹ All ${this.title.toLowerCase()}`, run: () => this.closeShow() });
      items.push({ label: `⌕ Search ${this.title.toLowerCase()}`, run: () => { SearchView.kind = kind; App.go('search'); } });
      if (this.show == null && this.catId !== 'continue') {
        items.push({ label: '📅 Filter by release year...', run: () => this.pickFilter('year') }, { label: '★ Filter by rating...', run: () => this.pickFilter('min') }, { label: '⇅ Sort...', run: () => this.pickFilter('sort') });
        if (this.filtersOn()) items.push({ label: '✕ Clear filters', run: () => this.pickFilter('clear') });
      }
      items.push({ label: '⟳ Reload the list', run: () => { this.cats = null; this.items = {}; App.render(); } });
      const name = fv ? fv.name : c ? c.title : this.show ? this.show.name : this.title;
      return { title: name, items };
    },
  };
  return view;
}

// The filters picked are remembered on this TV, separately for Movies and Shows.
function loadFilters(kind) {
  try { const f = JSON.parse(localStorage.getItem(`gtv.vodFilters.${kind}`) || '{}'); return { year: YEARS.some((y) => y.id === f.year) ? f.year : '', min: +f.min || 0, sort: SORTS.some((x) => x.id === f.sort) ? f.sort : '' }; } catch (_) { return { year: '', min: 0, sort: '' }; }
}
function saveFilters(kind, f) { try { localStorage.setItem(`gtv.vodFilters.${kind}`, JSON.stringify(f)); } catch (_) { /* fine without */ } }

function img(src, alt) {
  return src ? `<div class="pimg"><img loading="lazy" src="${esc(pic(src))}" alt="" onerror="this.parentNode.classList.add('none');this.remove()"><span>${esc(alt)}</span></div>`
    : `<div class="pimg none"><span>${esc(alt)}</span></div>`;
}

const MoviesView = libraryView('movies');
const ShowsView = libraryView('shows');
