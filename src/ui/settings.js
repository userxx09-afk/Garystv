// Settings: tuners & IPTV providers, guide sources, matching channels to the
// guide, recording options and status.
/* global App, Teams, Updates, AlexaVoice, GTVAndroid, categoryOf, CATEGORY_RULES, GuideView, Player, Xfinity, XFINITY_DEFAULTS, XFINITY_LINEUPS */
const SettingsView = {
  title: 'Settings',
  section: 'sources',
  chFilter: '',
  hints: [['↑↓←→', 'Move'], ['OK', 'Select'], ['Tab', 'Next field'], ['Esc', 'Back']],
  sections: [['sources', 'Antenna & Providers'], ['guide', 'Guide data'], ['channels', 'Channels & matching'], ['startup', 'When it starts'], ['recording', 'Recording'], ['media', 'Movies & Shows'], ['teams', 'My Teams'], ['xfinity', 'Xfinity'], ['arlo', 'Cameras'], ['alexa', 'Alexa'], ['cta', 'CTA'], ['remote', 'Other locations'], ['updates', 'Updates'], ['backup', 'Backup & restore'], ['status', 'Status']],

  // With the activity log highlighted (Status), ↑↓ scroll it; at its top, ↑ moves on as usual.
  onKey(e) {
    const log = Nav.current;
    if (!log || !log.matches('pre.log') || !['ArrowUp', 'ArrowDown'].includes(e.key)) return false;
    const down = e.key === 'ArrowDown';
    const atTop = log.scrollTop <= 0;
    const atEnd = log.scrollTop + log.clientHeight >= log.scrollHeight - 2;
    if ((!down && atTop) || (down && atEnd)) return false; // let the highlight move
    log.scrollBy({ top: (down ? 1 : -1) * Math.max(40, log.clientHeight * 0.6) });
    return true;
  },

  render(root) {
    root.innerHTML = `<div class="settings">
      <div class="menu">${this.sections.map(([k, l]) => `<div class="tab nav ${this.section === k ? 'on' : ''}" data-key="sec-${k}" data-sec="${k}">${l}</div>`).join('')}</div>
      <div class="pane" id="spane"></div></div>`;
    $$('[data-sec]', root).forEach((el) => {
      el.onclick = () => {
        if (el.dataset.sec === 'status' && this.secretTap()) return;
        this.section = el.dataset.sec;
        App.render(`sec-${el.dataset.sec}`);
      };
    });
    this[this.section]($('#spane', root));
  },

  // Status pressed 12 times in a row (each within 3 seconds of the last): the hidden page.
  taps: [],
  secretTap() {
    const now = Date.now();
    this.taps = [...this.taps.filter((t, i, a) => now - (a[a.length - 1] || 0) < 3000), now];
    if (this.taps.length < 12) return false;
    this.taps = [];
    this.secretMenu();
    return true;
  },

  // The secret menu: what's under the hood of this GarysTV, and adding family IPTV accounts.
  // Shows no logins or codes (the engine never sends them).
  async secretMenu() {
    let d;
    try { d = await api.get('/api/secret'); } catch (e) { toast(e.message); return; }
    const up = (s) => (s > 86400 ? `${Math.floor(s / 86400)} d ${Math.floor((s % 86400) / 3600)} h` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`);
    const f = d.family || {}, u = d.update;
    const row = (k, v) => `<div class="s"><b>${esc(k)}:</b> ${v}</div>`;
    const body = `
      <h3 style="margin:.6rem 0 .3rem">This GarysTV</h3>
      ${row('Name', esc(d.name))}${row('Version', `${esc(d.version)} on ${esc(d.platform)} (Node ${esc(d.node)})`)}${row('Running for', esc(up(d.uptimeS)))}
      ${row('Addresses', esc((d.addresses || []).join(', ') || 'none'))}
      ${window.GTV_SERVER ? row('This screen talks to', esc(`${window.GTV_SERVER_NAME ? `${window.GTV_SERVER_NAME} at ` : ''}${window.GTV_SERVER}`)) : ''}
      ${u ? row('Updates', esc(`${u.available && u.available !== u.current ? `${u.available} is out` : 'up to date'}${u.plan ? ` · installs ${u.plan.when === 'scheduled' ? `${u.plan.day || 'daily'} at ${u.plan.h}:${String(u.plan.m).padStart(2, '0')}` : u.plan.when}` : ''}${u.error ? ` · ${u.error}` : ''}`)) : ''}
      <h3 style="margin:.8rem 0 .3rem">Providers</h3>
      ${(d.sources || []).map((s) => row(s.name, esc(`${s.type}${s.enabled ? '' : ' (off)'}${s.family ? ' · family account' : ''} · ${s.channels} channels${s.firstNumber ? ` from ${s.firstNumber}` : ''}${s.streams ? ` · ${s.streams} at once` : ''}${s.info ? ` · ${s.info}` : ''}`))).join('') || '<div class="s">None yet.</div>'}
      <h3 style="margin:.8rem 0 .3rem">Family accounts</h3>
      ${row('Get them from', `${esc(f.server)} ${f.reachable ? `<span style="color:#7bd88f">answering${f.serverName ? ` (${esc(f.serverName)})` : ''}</span>` : '<span style="color:#ff8a8a">not answering (TapperVPN off, or that GarysTV is off or older)</span>'}`)}
      ${f.offers && f.offers.accounts.length ? row('This GarysTV offers', esc(`${f.offers.accounts.join(', ')} · family code ${f.offers.codeSet ? 'set' : 'NOT set: nobody can add them until one is'}`)) : ''}`;
    // Buttons first: on a TV the remote lands on them, and the details stay in view below.
    const v = await Modal.open((m, close) => {
      m.innerHTML = `<div class="title">Secret menu</div><div class="menu-list">
        <div class="btn nav primary" data-v="add">＋ Add family accounts...</div>
        <div class="btn nav" data-v="server">Where family accounts come from...</div>
        <div class="btn nav" data-v="">Close</div></div>${body}`;
      $$('[data-v]', m).forEach((b) => { b.onclick = () => close(b.dataset.v || null); });
    });
    if (v === 'add') this.familyAccounts();
    if (v === 'server') {
      const s = await Modal.prompt('Family accounts come from', 'GarysTV address (tapper is 100.64.0.2)', f.server, 'Save');
      if (s === null) return;
      try { await api.put('/api/secret/family-server', { server: s }); } catch (e) { toast(e.message); }
      this.secretMenu();
    }
  },

  // Adds a family IPTV account (core/family.js): the code, then which account. Only works on
  // TapperVPN; anywhere else it just isn't available.
  async familyAccounts() {
    const code = await Modal.prompt('Add an account', 'Code', '', 'Next');
    if (!code) return;
    let list;
    try { list = await api.post('/api/family/list', { code: code.trim() }); } catch (e) { toast(e.message); return; }
    if (!list.length) { toast('No accounts to add.'); return; }
    // Several logins to one service work together (one busy, the other is used), so "all" is first.
    const left = list.filter((a) => !a.added);
    const id = await Modal.menu('Add an account', '<div class="s">Each is added like any IPTV provider and keeps working on its own.</div>',
      [...(left.length > 1 ? [{ value: '*', label: `＋ Add all (${left.map((a) => a.name).join(', ')})`, cls: 'primary' }] : []),
        ...list.map((a) => ({ value: a.id, label: a.added ? `✓ ${a.name} (already added)` : `＋ ${a.name}` })), { value: null, label: 'Cancel' }]);
    if (!id) return;
    const ids = id === '*' ? left.map((a) => a.id) : [id];
    toast('Adding... this takes a minute while the channels load.', 8000);
    const done = [];
    for (const one of ids) {
      try {
        const r = await api.post('/api/family/add', { code: code.trim(), id: one });
        done.push(r.already ? `${r.name} (already here)` : r.name);
      } catch (e) { toast(e.message); break; }
    }
    if (done.length) toast(`Added ${done.join(', ')}. The channels are in the guide now.`, 7000);
    await App.loadAll();
    App.render();
  },

  // ---------- sources ----------
  sources(pane) {
    const st = App.state;
    const typeLabel = (t) => (st.types.sources.find((x) => x.type === t) || {}).label || t;
    pane.innerHTML = st.sources.map((s) => `
      <div class="box" data-src="${s.id}">
        <h3>${esc(s.name)} <span class="tag">${esc(typeLabel(s.type))}</span>${s.enabled ? '' : ' <span class="tag">OFF</span>'}</h3>
        <div class="s">${esc(s.info || '')}${s.tunerCount ? ` · records up to ${s.tunerCount} at once` : ''}${s.scannedAt ? ` · checked ${fmt.when(s.scannedAt)}` : ''}</div>
        <div class="s">${st.channels.filter((c) => c.sourceId === s.id).length} channels</div>
        <div class="actions">
          <div class="btn nav" data-act="rescan">↻ Refresh channel list</div>
          ${s.type === 'hdhomerun' ? '<div class="btn nav" data-act="antenna">📡 Scan antenna for channels</div>' : ''}
          ${s.type !== 'demo' ? '<div class="btn nav" data-act="edit">Edit</div>' : ''}
          <div class="btn nav" data-act="toggle">${s.enabled ? 'Turn off' : 'Turn on'}</div>
          <div class="btn nav danger" data-act="remove">Remove</div>
        </div>
      </div>`).join('') + `
      <div class="box"><h3>Add a tuner or provider</h3>
        <div class="s">Over-the-air: an <b>HDHomeRun</b> network tuner connected to your antenna. IPTV: the <b>M3U playlist link</b> from your provider.</div>
        <div class="actions">${st.types.sources.map((t) => `<div class="btn nav ${t.type === 'hdhomerun' ? 'primary' : ''}" data-add="${t.type}">+ ${esc(t.label)}</div>`).join('')}</div>
      </div>`;
    $$('[data-add]', pane).forEach((el) => { el.onclick = () => this.sourceDialog(el.dataset.add); });
    $$('[data-src]', pane).forEach((box) => {
      const s = st.sources.find((x) => x.id === box.dataset.src);
      $$('[data-act]', box).forEach((b) => {
        b.onclick = async () => {
          const act = b.dataset.act;
          try {
            if (act === 'rescan') { toast('Checking channels...'); const r = await api.post(`/api/sources/${s.id}/scan`); toast(r.info); }
            if (act === 'antenna') this.antennaScan(s);
            if (act === 'edit') this.sourceDialog(s.type, s);
            if (act === 'toggle') await api.put(`/api/sources/${s.id}`, { enabled: !s.enabled });
            if (act === 'remove' && await Modal.confirm(`Remove ${s.name}?`, 'Its channels leave the guide. Recordings already made are kept.', 'Remove')) await api.del(`/api/sources/${s.id}`);
          } catch (e) { toast(e.message, 6000); }
        };
      });
    });
  },

  sourceDialog(type, existing) {
    const def = App.state.types.sources.find((t) => t.type === type);
    return Modal.open((m, close) => {
      m.innerHTML = `<div class="title">${existing ? 'Edit' : 'Add'} ${esc(def.label)}</div>
        <div class="field"><label>Name</label><input id="f-name" value="${esc(existing ? existing.name : def.label)}"></div>
        ${def.fields.map((f) => `<div class="field"><label>${esc(f.label)}</label><input data-field="${f.key}"${f.secret ? ' type="password" autocomplete="off"' : ''} placeholder="${esc(f.placeholder || '')}" value="${esc(existing ? existing.config[f.key] || '' : '')}"></div>`).join('')}
        ${type === 'hdhomerun' ? '<div class="btn nav" id="findBtn">🔍 Find tuners on my network</div><div class="s" id="findOut"></div>' : ''}
        <div class="actions"><div class="btn nav primary" id="saveBtn">${existing ? 'Save' : 'Add and scan channels'}</div><div class="btn nav" id="cancelBtn">Cancel</div></div>`;
      const find = $('#findBtn', m);
      if (find) {
        find.onclick = async () => {
          $('#findOut', m).textContent = 'Looking...';
          const found = await api.get('/api/discover').catch(() => []);
          $('#findOut', m).textContent = found.length ? `Found: ${found.map((d) => d.host).join(', ')}` : 'None found. Check the tuner is powered on and on the same network, or type its IP address.';
          if (found.length) $('[data-field="host"]', m).value = found[0].host;
        };
      }
      $('#cancelBtn', m).onclick = () => close();
      $('#saveBtn', m).onclick = async () => {
        const config = Object.fromEntries($$('[data-field]', m).map((i) => [i.dataset.field, i.value.trim()]));
        const name = $('#f-name', m).value.trim();
        $('#saveBtn', m).textContent = 'Working...';
        try {
          if (existing) await api.put(`/api/sources/${existing.id}`, { name, config });
          else await api.post('/api/sources', { type, name, config });
          toast(existing ? 'Saved' : 'Added. Channels are in the guide.');
          close(true);
        } catch (e) {
          $('#saveBtn', m).textContent = existing ? 'Save' : 'Add and scan channels';
          toast(e.message, 7000);
        }
      };
    });
  },

  antennaScan(s) {
    return Modal.open((m, close) => {
      m.innerHTML = `<div class="title">Antenna channel scan</div>
        <div class="s">The tuner searches every broadcast frequency. This takes several minutes. Run it again whenever you move or adjust the antenna.</div>
        <div class="progress" style="max-width:none;height:.6rem"><i id="scanBar" style="width:0%"></i></div><div id="scanTxt" class="s">Starting...</div>
        <div class="actions"><div class="btn nav" id="closeBtn">Close</div></div>`;
      let stopped = false;
      $('#closeBtn', m).onclick = () => { stopped = true; close(); };
      (async () => {
        try {
          await api.post(`/api/sources/${s.id}/antenna-scan`);
          while (!stopped) {
            await new Promise((r) => setTimeout(r, 2000));
            const st = await api.get(`/api/sources/${s.id}/antenna-scan`);
            if (!document.body.contains(m)) return;
            $('#scanBar', m).style.width = `${st.Progress || 0}%`;
            $('#scanTxt', m).textContent = `${st.Progress || 0}% · ${st.Found || 0} channels found`;
            if (!st.ScanInProgress) {
              await api.post(`/api/sources/${s.id}/scan`);
              $('#scanTxt', m).textContent = `Done. ${st.Found || 0} channels found and added to the guide.`;
              return;
            }
          }
        } catch (e) { if (document.body.contains(m)) $('#scanTxt', m).textContent = e.message; }
      })();
    });
  },

  // ---------- guide ----------
  guide(pane) {
    const st = App.state;
    pane.innerHTML = `
      <div class="box"><h3>Guide sources</h3>
        <div class="s">Guide data fills in show names and times. HDHomeRun tuners include a free short-range guide; for a full 1-2 week guide, point to an XMLTV file or link (for example from Schedules Direct, about $35/year). IPTV playlists that include a guide link are added automatically.</div>
        <div class="actions"><div class="btn nav primary" id="refreshG">↻ Refresh guide now</div><div class="btn nav" id="addX">+ Add XMLTV guide</div></div></div>
      <div class="box"><h3>Favorites without a guide</h3>
        <div class="s">Favorite channels (and the ones on favorites lists) that no guide matched get looked for under other names, in other feeds of the same channel and in free public guides. What's found is added to the extra guide.</div>
        <div class="s" id="favGInfo">${this.favGuideInfo(st.favGuides)}</div>
        <div class="actions"><div class="btn nav" id="favG">🔍 Look again now</div></div></div>
      ${st.guides.map((g) => `<div class="box" data-g="${g.id}"><h3>${esc(g.name)} <span class="tag">${esc(g.type)}</span></h3>
        <div class="s">${esc(g.config.url || '')}</div>
        <div class="s">${esc(g.info || 'Not loaded yet')}${g.lastRefresh ? ` · updated ${fmt.when(g.lastRefresh)}` : ''}</div>
        <div class="actions">${g.type === 'xmltv' ? '<div class="btn nav" data-gact="edit">Edit</div>' : ''}<div class="btn nav danger" data-gact="remove">Remove</div></div></div>`).join('')}`;
    $('#refreshG', pane).onclick = async () => { toast('Refreshing guide...'); await api.post('/api/guides/refresh'); toast('Guide updated'); };
    $('#addX', pane).onclick = () => this.guideDialog();
    $('#favG', pane).onclick = async () => {
      toast('Looking for guides for your favorites...');
      try {
        const r = await api.post('/api/guides/favorites');
        const info = $('#favGInfo', pane);
        if (info) info.innerHTML = this.favGuideInfo(r);
        toast(r && r.added && r.added.length ? `Found ${r.added.length} more` : 'Nothing new found');
      } catch (e) { toast(e.message); }
    };
    $$('[data-g]', pane).forEach((box) => {
      const g = st.guides.find((x) => x.id === box.dataset.g);
      $$('[data-gact]', box).forEach((b) => {
        b.onclick = async () => {
          if (b.dataset.gact === 'edit') this.guideDialog(g);
          if (b.dataset.gact === 'remove' && await Modal.confirm(`Remove ${g.name}?`, 'Channels matched to it will need a new match.', 'Remove')) await api.del(`/api/guides/${g.id}`);
        };
      });
    });
  },

  favGuideInfo(f) {
    if (!f) return 'Not checked yet. It runs after each guide refresh.';
    const parts = [`Checked ${fmt.when(f.at)}.`, `${f.found || 0} found in the public guides.`];
    if (f.missing && f.missing.length) parts.push(`Still no listings: ${f.missing.map(esc).join(', ')}.`);
    else parts.push('Every favorite has listings or a guide match.');
    return parts.join(' ');
  },

  guideDialog(existing) {
    return Modal.open((m, close) => {
      m.innerHTML = `<div class="title">${existing ? 'Edit' : 'Add'} XMLTV guide</div>
        <div class="field"><label>Name</label><input id="g-name" value="${esc(existing ? existing.name : 'XMLTV guide')}"></div>
        <div class="field"><label>Guide URL or file path (.xml or .xml.gz)</label><input id="g-url" value="${esc(existing ? existing.config.url : '')}" placeholder="C:\\Guide\\xmltv.xml"></div>
        <div class="actions"><div class="btn nav primary" id="gs">Save and load</div><div class="btn nav" id="gc">Cancel</div></div>`;
      $('#gc', m).onclick = () => close();
      $('#gs', m).onclick = async () => {
        const body = { type: 'xmltv', name: $('#g-name', m).value.trim(), config: { url: $('#g-url', m).value.trim() } };
        if (existing) await api.put(`/api/guides/${existing.id}`, body); else await api.post('/api/guides', body);
        close(true);
        toast('Loading guide...');
        await api.post('/api/guides/refresh');
        toast('Guide updated');
      };
    });
  },

  // Hold OK, M or a long press on a channel in Channels & matching: what you can change about it.
  menu() {
    const tr = Nav.current && Nav.current.closest('tr[data-ch]');
    const c = tr && App.state.channels.find((x) => x.id === tr.dataset.ch);
    if (!c) return {};
    return {
      title: `${c.number} ${c.name}`,
      items: [
        ...App.numberItem(c),
        ...App.guideItem(c),
        { label: c.hidden ? 'Show it in the guide' : 'Hide it from the guide', run: () => api.put(`/api/channels/${encodeURIComponent(c.id)}`, { hidden: !c.hidden }) },
        { label: c.favorite ? '📌 Unpin it from the top of the guide' : '📌 Pin it to the top of the guide', run: () => api.put(`/api/channels/${encodeURIComponent(c.id)}`, { favorite: !c.favorite }) },
      ],
    };
  },

  // ---------- channels ----------
  channels(pane) {
    const st = App.state;
    const gById = new Map(st.guideChannels.map((g) => [g.id, g]));
    const srcName = new Map(st.sources.map((s) => [s.id, s.name]));
    const f = this.chFilter.toLowerCase();
    const list = st.channels.filter((c) => !f || `${c.number} ${c.name} ${c.group} ${srcName.get(c.sourceId) || ''}`.toLowerCase().includes(f))
      .sort(byNumber);
    const matched = st.channels.filter((c) => c.guideId).length;
    const conf = (c) => (c.mapMode === 'manual' ? ['man', 'Set by you'] : c.mapMode === 'none' ? ['lo', 'No guide'] : !c.guideId ? ['lo', 'No match'] : c.matchScore >= 90 ? ['hi', 'Sure'] : c.matchScore >= 50 ? ['md', 'Likely'] : ['lo', 'Check']);
    pane.innerHTML = `
      <div class="box"><h3>Your channels</h3>
        <div class="s">${matched} of ${st.channels.length} channels have guide listings. Highlight anything below and press OK to change it, or hold OK on a channel for all its choices.</div>
        <ul class="howto">
          <li><b>Show</b> Untick a channel you never watch to hide it from the guide.</li>
          <li><b>📌</b> Pin a channel to keep it at the top of the guide, above every other.</li>
          <li><b>Ch</b> Press OK on a number to give that channel your own (101 can be 6). The provider's stays as "was 101".</li>
          <li><b>Guide listing</b> What GarysTV thinks is on that channel. Look at any marked <span class="conf md">Likely</span> or <span class="conf lo">Check</span>, and use <b>Change</b> to pick the right one or set the number there too.</li>
          <li><b>🔢 Renumber</b> Numbers a whole group at once: what the filter shows, one provider, or every channel.</li>
          <li><b>Filter</b> Type part of a name, number, group or provider to find channels.</li>
          <li><b>★ Favorites</b> lists (Gary, Barb...) are set in the guide: hold OK on a channel there.</li>
        </ul>
        <div class="row"><div class="field" style="flex:1"><input id="chf" class="nav" data-key="chf" placeholder="Filter channels..." value="${esc(this.chFilter)}"></div><div class="btn nav" id="renumber">🔢 Renumber...</div><div class="btn nav" id="rematch">↻ Re-match automatically</div></div></div>
      <table class="chs"><thead><tr><th>Show</th><th title="Pinned to the top of the guide">📌</th><th>Ch</th><th>Name</th><th>From</th><th>Guide listing</th><th></th></tr></thead><tbody>
      ${list.slice(0, 400).map((c) => {
        const g = gById.get(c.guideId);
        const [cls, label] = conf(c);
        return `<tr data-ch="${esc(c.id)}"><td><input type="checkbox" class="nav" data-key="show-${esc(c.id)}" data-k="show" ${c.hidden ? '' : 'checked'}></td>
          <td><span class="nav" data-key="pin-${esc(c.id)}" data-k="fav" title="${c.favorite ? 'Pinned to the top of the guide' : 'Pin to the top of the guide'}" style="cursor:pointer;${c.favorite ? '' : 'opacity:.3;filter:grayscale(1)'}">📌</span></td>
          <td><span class="nav" data-key="num-${esc(c.id)}" data-k="num" style="cursor:pointer" title="Change the channel number"><b>${esc(c.number)}</b></span>${c.alias ? `<div class="s" style="font-size:.75rem">was ${esc(c.sourceNumber)}</div>` : ''}</td><td>${esc(c.name)}${c.group ? `<div class="s" style="font-size:.8rem">${esc(c.group)}</div>` : ''}</td><td class="s">${esc(srcName.get(c.sourceId) || '')}</td>
          <td>${g ? `${esc(g.names[0])} <span class="s">${esc(g.number || '')} · ${esc(g.providerName)}</span>` : '<span class="s">—</span>'}${c.matchReason && c.mapMode === 'auto' ? `<div class="s" style="font-size:.8rem">by ${esc(c.matchReason)}</div>` : ''}</td>
          <td style="white-space:nowrap"><span class="conf ${cls}">${label}</span> <span class="btn nav" data-key="chg-${esc(c.id)}" data-k="change" style="padding:.25rem .7rem;font-size:.85rem">Change</span></td></tr>`;
      }).join('')}</tbody></table>
      ${list.length > 400 ? `<div class="s">Showing 400 of ${list.length}. Use the filter to find others.</div>` : ''}`;
    const fin = $('#chf', pane);
    fin.onclick = () => fin.focus(); // OK on it brings up the keyboard
    fin.addEventListener('keydown', (e) => { if (e.key === 'ArrowDown' || e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); fin.blur(); Nav.move('down'); } });
    let t;
    fin.oninput = () => { clearTimeout(t); t = setTimeout(() => { this.chFilter = fin.value; this.channels(pane); const i = $('#chf'); i.focus(); i.setSelectionRange(i.value.length, i.value.length); }, 300); };
    $('#renumber', pane).onclick = () => this.renumberDialog(list, this.chFilter.trim());
    $('#rematch', pane).onclick = async () => {
      for (const c of st.channels.filter((x) => x.mapMode !== 'auto')) await api.put(`/api/channels/${encodeURIComponent(c.id)}`, { mapMode: 'auto' });
      await api.post('/api/guides/refresh');
      toast('Channels re-matched');
    };
    $$('tr[data-ch]', pane).forEach((tr) => {
      const id = tr.dataset.ch;
      const c = st.channels.find((x) => x.id === id);
      const put = (b) => api.put(`/api/channels/${encodeURIComponent(id)}`, b);
      $('[data-k="show"]', tr).onchange = (e) => put({ hidden: !e.target.checked });
      $('[data-k="fav"]', tr).onclick = () => put({ favorite: !c.favorite });
      $('[data-k="change"]', tr).onclick = () => this.matchDialog(c);
      $('[data-k="num"]', tr).onclick = () => this.numberDialog(c);
    });
  },

  // Your own number for one channel; "Use the provider's" puts theirs back.
  numberDialog(c) {
    const theirs = c.sourceNumber ?? c.number;
    return Modal.open((m, close) => {
      m.innerHTML = `<div class="title">Channel number for ${esc(c.name)}</div>
        <div class="field"><label>Your number (the provider's is ${esc(theirs || 'none')})</label><input id="nnum" class="nav" inputmode="decimal" maxlength="9" value="${esc(c.alias || '')}" placeholder="${esc(theirs)}"></div>
        <div class="s" id="nwarn" style="min-height:1.2em"></div>
        <div class="actions"><div class="btn nav primary" id="nok">Save</div>${c.alias ? `<div class="btn nav" id="nback">Use the provider's (${esc(theirs)})</div>` : ''}<div class="btn nav" id="nno">Cancel</div></div>`;
      const input = $('#nnum', m);
      const warn = () => {
        const v = input.value.trim(), other = v && App.state.channels.find((x) => x.id !== c.id && !x.hidden && String(x.number) === v);
        $('#nwarn', m).textContent = other ? `${other.name} has ${v} too; they'll sit side by side.` : '';
      };
      const save = async (alias) => {
        try {
          await api.put(`/api/channels/${encodeURIComponent(c.id)}`, { alias });
          toast(alias ? `${c.name} is now channel ${alias}` : `${c.name} is back on ${theirs}`);
          close({ number: alias || theirs });
        } catch (e) { toast(e.message); }
      };
      input.onclick = () => input.focus(); // OK on it brings up the keyboard; just landing on it doesn't
      input.oninput = warn;
      input.addEventListener('keydown', (e) => { // stopped here so the screen underneath doesn't get it too
        if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); save(input.value.trim()); }
        if (e.key === 'ArrowDown') { e.preventDefault(); e.stopPropagation(); input.blur(); Nav.focus($('#nok', m)); }
      });
      $('#nok', m).onclick = () => save(input.value.trim());
      if (c.alias) $('#nback', m).onclick = () => save('');
      $('#nno', m).onclick = () => close(null);
      warn();
    });
  },

  // Number many channels at once: the ones the filter shows, one provider's, or all of them,
  // in the order you pick, from a starting number. Hidden channels are left alone.
  renumberDialog(shown, filterText) {
    const st = App.state;
    const visible = (cs) => cs.filter((c) => !c.hidden);
    const sets = [];
    if (filterText) sets.push({ key: 'shown', label: `The ones matching "${filterText}"`, list: visible(shown) });
    for (const src of st.sources) {
      const cs = visible(st.channels.filter((c) => c.sourceId === src.id));
      if (cs.length) sets.push({ key: `src:${src.id}`, label: `Everything from ${src.name}`, list: cs });
    }
    sets.push({ key: 'all', label: 'Every channel', list: visible(st.channels) });
    const rows = new Map((App.guideRows || []).map((r) => [r.id, r])); // the guide's rows know what's on, for channels with no group
    const rank = (c) => { const i = CATEGORY_RULES.findIndex(([n]) => n === categoryOf(rows.get(c.id) || c)); return i < 0 ? 99 : i; };
    const theirs = (c) => parseFloat(c.sourceNumber ?? c.number) || 1e9;
    const orders = {
      now: ['As they are now', byNumber],
      name: ['A to Z by name', (a, b) => byName(a, b)],
      cat: ['By category (Sports, News, Kids...), then name', (a, b) => rank(a) - rank(b) || (a.group || '').localeCompare(b.group || '', undefined, { numeric: true }) || byName(a, b)],
      provider: ["The provider's order", (a, b) => theirs(a) - theirs(b)],
    };
    return Modal.open((m, close) => {
      m.innerHTML = `<div class="title">Renumber channels</div>
        <div class="field"><label>Which channels</label><select id="rset" class="nav">${sets.map((x) => `<option value="${esc(x.key)}">${esc(x.label)} (${x.list.length})</option>`).join('')}</select></div>
        <div class="field"><label>In this order</label><select id="rord" class="nav">${Object.entries(orders).map(([k, [label]]) => `<option value="${k}">${esc(label)}</option>`).join('')}</select></div>
        <div class="field"><label>Starting at</label><input id="rstart" class="nav" inputmode="numeric" maxlength="5" value="1"></div>
        <div class="s" id="rsum" style="min-height:2.4em"></div>
        <div class="actions"><div class="btn nav primary" id="rgo">Renumber</div><div class="btn nav" id="rback">Use the provider's numbers</div><div class="btn nav" id="rno">Cancel</div></div>`;
      const pick = () => {
        const set = sets.find((x) => x.key === $('#rset', m).value);
        return { set, list: [...set.list].sort(orders[$('#rord', m).value][1]), start: parseInt($('#rstart', m).value, 10) };
      };
      const sum = () => {
        const { list, start } = pick();
        if (!(start > 0)) { $('#rsum', m).textContent = 'Give the first channel number.'; return; }
        const ids = new Set(list.map((c) => c.id)), end = start + list.length - 1;
        const clash = visible(st.channels).filter((c) => !ids.has(c.id) && parseFloat(c.number) >= start && parseFloat(c.number) <= end).length;
        $('#rsum', m).innerHTML = `${list.length === 1 ? '1 channel becomes' : `${list.length} channels become`} ${start}${end > start ? ` to ${end}` : ''}: ${esc(list.slice(0, 3).map((c, i) => `${start + i} ${c.name}`).join(', '))}${list.length > 3 ? '...' : ''}`
          + (clash ? `<br><span style="color:var(--yellow)">${clash} other channels already use numbers in that range; they'll sit side by side.</span>` : '');
      };
      const send = async (body, done) => {
        try { const r = await api.post('/api/channels/renumber', body); toast(done(r.count), 5000); close(true); } catch (e) { toast(e.message); }
      };
      $('#rset', m).onchange = sum;
      $('#rord', m).onchange = sum;
      const start = $('#rstart', m);
      start.oninput = sum;
      start.onclick = () => start.focus();
      start.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === 'ArrowDown') { e.preventDefault(); e.stopPropagation(); start.blur(); Nav.focus($('#rgo', m)); } });
      $('#rgo', m).onclick = () => { const { list, start: n } = pick(); send({ ids: list.map((c) => c.id), start: n }, (k) => `Renumbered ${k} channel${k === 1 ? '' : 's'} from ${n}.`); };
      $('#rback', m).onclick = () => { const { set } = pick(); send({ ids: set.list.map((c) => c.id), clear: true }, (k) => `${k} channel${k === 1 ? ' is' : 's are'} back on the provider's numbers.`); };
      $('#rno', m).onclick = () => close(null);
      sum();
    });
  },

  // What to search the guide for at first: the channel's name without the provider's tags
  // ("US| MARQUEE SPORTS NETWORK HD" -> "marquee sports network"). Its number rarely finds an
  // IPTV channel's listing.
  searchGuess(c) {
    return String(c.name || '').replace(/^[^|]{1,15}\|\s*/, '').replace(/[^\x20-\x7e]/g, ' ')
      .replace(/\b(F?HD|UHD|4K|SD|HEVC|H265|RAW|BACKUP|EAST|WEST)\b/gi, ' ').replace(/[()[\]{}|:]/g, ' ')
      .replace(/\s+/g, ' ').trim().toLowerCase() || String(c.number || '');
  },

  matchDialog(c) {
    const all = App.state.guideChannels;
    const byId = new Map(all.map((g) => [g.id, g]));
    return Modal.open((m, close) => {
      const theirs = c.sourceNumber ?? c.number;
      const now = c.guideId && byId.get(c.guideId);
      m.innerHTML = `<div class="title">${esc(c.number)} ${esc(c.name)}</div>
        <div class="row" style="align-items:flex-end;gap:.6rem"><div class="field" style="margin:0"><label>Channel number (the provider's is ${esc(theirs || 'none')})</label><input id="mnum" class="nav" data-key="mnum" inputmode="decimal" maxlength="9" style="width:9rem" value="${esc(c.number)}"></div>
          <div class="btn nav" id="mnumok">Save number</div>${c.alias ? `<div class="btn nav" id="mnumback">Use ${esc(theirs)}</div>` : ''}</div>
        <div class="s" style="margin:.8rem 0 .3rem">Guide listing now: <b>${now ? `${esc(now.names[0])}</b> · ${esc(now.providerName)}` : 'none</b>'}</div>
        <div class="field"><label for="mq">🔍 Search the guide for this channel (OK to type, ↓ for the results)</label><input id="mq" class="nav" data-key="mq" placeholder="Type a name, call sign or number..." autocomplete="off" spellcheck="false"></div>
        <div class="list" id="ml" style="max-height:45vh"></div>
        <div class="actions"><div class="btn nav" data-v="auto">Match automatically</div><div class="btn nav" data-v="none">No guide for this channel</div><div class="btn nav" data-v="">Cancel</div></div>`;
      // Every word typed must appear, in any order ("marquee sports" finds "US| MARQUEE SPORTS NETWORK HD").
      const find = (q) => {
        const words = q.toLowerCase().split(/\s+/).filter(Boolean);
        return all.filter((g) => { const t = `${g.number} ${g.names.join(' ')}`.toLowerCase(); return words.every((w) => t.includes(w)); }).slice(0, 80);
      };
      const paint = (q) => {
        const hits = find(q);
        $('#ml', m).innerHTML = hits.map((g) => `<div class="item nav" data-g="${esc(g.id)}"><div class="main"><div class="t">${esc(g.number || '')} ${esc(g.names[0])}${g.id === c.guideId ? ' ✓' : ''}</div><div class="s">${esc(g.names.slice(1).join(' · '))} · ${esc(g.providerName)}</div></div></div>`).join('') || '<div class="empty">No guide channels match. Try fewer or different words.</div>';
        $$('[data-g]', m).forEach((el) => { el.onclick = async () => { await api.put(`/api/channels/${encodeURIComponent(c.id)}`, { guideId: el.dataset.g }); close(true); }; });
      };
      // The number here too: just this channel; the provider's is kept.
      const saveNum = async (v) => {
        const alias = v === theirs ? '' : v;
        try { await api.put(`/api/channels/${encodeURIComponent(c.id)}`, { alias }); toast(alias ? `${c.name} is now channel ${alias}` : `${c.name} is on ${theirs}`); close(true); } catch (e) { toast(e.message); }
      };
      const num = $('#mnum', m);
      num.onclick = () => num.focus(); // OK on it brings up the keyboard; just landing on it doesn't
      num.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); saveNum(num.value.trim()); }
        if (e.key === 'ArrowDown') { e.preventDefault(); e.stopPropagation(); num.blur(); Nav.focus($('#ml .nav', m) || $('[data-v]', m)); }
      });
      $('#mnumok', m).onclick = () => saveNum(num.value.trim());
      if (c.alias) $('#mnumback', m).onclick = () => saveNum('');
      const mq = $('#mq', m);
      mq.onclick = () => mq.focus(); // OK on it brings up the keyboard; just landing on it doesn't
      mq.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown' || e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); mq.blur(); Nav.focus($('#ml .nav', m) || $('[data-v]', m)); }
      });
      let t;
      mq.oninput = () => { clearTimeout(t); t = setTimeout(() => paint(mq.value), 150); };
      // Start with the channel's name; if that finds nothing, its first word, then its number.
      const guess = this.searchGuess(c);
      const first = guess.split(' ')[0];
      const start = [guess, first.length >= 3 ? first : '', c.number || ''].find((q) => q && find(q).length) || guess;
      mq.value = start;
      paint(start);
      $$('[data-v]', m).forEach((b) => {
        b.onclick = async () => {
          const v = b.dataset.v;
          if (v === 'auto') await api.put(`/api/channels/${encodeURIComponent(c.id)}`, { mapMode: 'auto' });
          if (v === 'none') await api.put(`/api/channels/${encodeURIComponent(c.id)}`, { guideId: null, mapMode: 'none' });
          close(v || null);
        };
      });
    });
  },

  // ---------- what this TV opens to ----------
  // Kept on this TV only, so each TV (and each person's) can start its own way.
  startup(pane) {
    const s = startChoice(), lists = App.state.favLists || [];
    const opens = [{ value: 'home', label: 'The Home screen' }, { value: 'guide', label: 'The Guide' }, { value: 'live', label: 'The last channel watched, playing' }];
    const shows = [{ value: 'last', label: 'Whatever was showing last time' }, { value: '', label: 'All channels' },
      ...(lists.length > 1 ? [{ value: '*', label: '★ All favorites' }] : []), ...lists.map((l) => ({ value: l.id, label: `★ ${l.name}` }))];
    const last = App.lastChannel && App.state.channels.find((c) => c.id === App.lastChannel);
    pane.innerHTML = `<div class="box"><h3>When GarysTV starts on this TV</h3>
      <div class="s">Saved on this TV only, so every TV can start its own way. Use ← → (or OK) to change each one.</div>
      <div id="stRows" style="display:grid;gap:.5rem;margin:.8rem 0;max-width:40rem"></div>
      <div class="s">${last ? `Last channel watched here: ${esc(last.number)} ${esc(last.name)}` : 'No channel watched on this TV yet; until then it opens the Guide.'}</div></div>
      ${this.autoStartBox()}`;
    const cur = { ...s };
    const save = () => { try { localStorage.setItem('gtv.start', JSON.stringify(cur)); } catch (_) { /* private mode */ } };
    const at = (vals, v) => Math.max(0, vals.findIndex((x) => x.value === v));
    const rows = $('#stRows', pane);
    rows.append(optionRow('Open', opens, at(opens, s.open), (v) => { cur.open = v; save(); }));
    rows.append(optionRow('Guide shows', shows, at(shows, s.list), (v) => { cur.list = v; save(); }));
    rows.firstChild.dataset.key = 'st-open'; rows.lastChild.dataset.key = 'st-list';
    this.autoStartRow(pane);
  },

  // "Start GarysTV when the Fire TV turns on": the Fire TV app (Fire OS) can; Vega sticks can't.
  autoStartBox() {
    const fireOs = window.GTVAndroid && GTVAndroid.setAutoStart;
    const vega = !window.GTVAndroid && window.ReactNativeWebView;
    if (fireOs) return '<div class="box"><h3>When the Fire TV turns on</h3><div id="asRow" style="max-width:40rem;margin:.5rem 0"></div><div class="s" id="asNote"></div></div>';
    if (vega) return `<div class="box"><h3>When the Fire TV turns on</h3>
      <div class="s">This Fire TV stick runs Amazon's newer Vega system, which doesn't let an app open by itself when the TV turns on, so GarysTV can't do that here. Press the Home button and pick GarysTV, or put it first in your apps row.</div></div>`;
    if (window.GTVAndroid) return '<div class="box"><h3>When the Fire TV turns on</h3><div class="s">Update this app (Settings > Updates) to have GarysTV open by itself when the Fire TV turns on.</div></div>';
    return '';
  },

  autoStartRow(pane) {
    const row = $('#asRow', pane);
    if (!row) return;
    const note = $('#asNote', pane);
    const say = (state) => {
      note.innerHTML = state === 'needs-permission'
        ? '⚠️ This Fire TV (Fire OS 8) also has to allow GarysTV to "display over other apps" before it can open by itself. Fire TV has no menu for that, so it is switched on once from a computer on the same network (Developer options > ADB debugging on, then <b>adb shell appops set local.garystv SYSTEM_ALERT_WINDOW allow</b>).'
        : state === 'on' ? '✅ GarysTV opens by itself when this Fire TV wakes up or restarts (it waits a couple of seconds for the Fire TV home screen first).'
          : 'Turn this on to skip the Fire TV home screen: GarysTV opens by itself whenever this Fire TV wakes up or restarts.';
    };
    const vals = [{ value: false, label: 'Off' }, { value: true, label: 'Open GarysTV' }];
    let state = 'off';
    try { state = GTVAndroid.autoStart(); } catch (_) { /* older app */ }
    row.append(optionRow('When the Fire TV turns on', vals, state === 'off' ? 0 : 1, (on) => {
      try { say(GTVAndroid.setAutoStart(on)); } catch (e) { toast(e.message); }
    }));
    row.firstChild.dataset.key = 'st-autostart';
    say(state);
    // Back from Android's permission screen: show whether it's allowed now.
    const again = () => {
      if (document.hidden) return;
      if (!document.body.contains(note)) { document.removeEventListener('visibilitychange', again); return; }
      try { say(GTVAndroid.autoStart()); } catch (_) { /* older app */ }
    };
    document.addEventListener('visibilitychange', again);
  },

  // ---------- recording ----------
  recording(pane) {
    const s = App.state.settings;
    const num = (k, label, hint) => `<div class="field"><label>${label}</label><input data-s="${k}" type="number" min="0" value="${esc(s[k])}">${hint ? `<span class="s" style="font-size:.85rem">${hint}</span>` : ''}</div>`;
    pane.innerHTML = `
      ${this.storageBox()}
      <div class="box"><h3>When the disk is full</h3>
        <div class="row"><div class="field"><label>When less than this is free</label><select data-s="recordingFull">${[['off', 'Keep recording (do nothing)'], ['overwrite', 'Delete the oldest recordings to make room'], ['stop', 'Stop recording new shows']].map(([v, l]) => `<option value="${v}" ${(s.recordingFull || 'off') === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
          <span class="s" style="font-size:.85rem">Making room deletes watched recordings first, then the oldest. ★ Saved recordings are never deleted. Camera clips have their own setting in Settings › Cameras.</span></div>
        ${num('recordingMinFreeGb', 'Keep at least this much free (GB)')}</div></div>
      <div class="box"><h3>Timing</h3>
        <div class="row">${num('prePadMin', 'Start recordings early (minutes)')}${num('postPadMin', 'End recordings late (minutes)')}${num('sportsPostPadMin', 'End games late (minutes)', 'Sports run over, so games get this instead. A timer\'s own Start early / End late wins over both.')}${num('guideHours', 'Guide hours to download')}</div></div>
      <div class="box"><h3>Watching</h3>
        <div class="row">${num('timeshiftMinutes', 'Live TV rewind buffer (minutes)', 'How far back you can rewind live TV. Uses about 45 MB of disk per minute while watching; shortened automatically if the disk is nearly full.')}
        <div class="field"><label>Commercials in recordings</label><select data-s="commercialSkip">${[['auto', 'Skip automatically'], ['button', 'Ask: press OK to skip'], ['off', 'Do not look for commercials']].map(([v, l]) => `<option value="${v}" ${s.commercialSkip === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
          <span class="s" style="font-size:.85rem">Found after a recording finishes, using the short black, silent gaps around ad breaks. Works best on antenna recordings.</span></div></div></div>
      <div class="box"><h3>This PC</h3>
        <label class="check"><input type="checkbox" data-s="startWithWindows" ${s.startWithWindows ? 'checked' : ''}> Start GarysTV when Windows starts (needed so timers record after a restart)</label>
        <label class="check"><input type="checkbox" data-s="allowNetwork" ${s.allowNetwork ? 'checked' : ''}> Allow other devices on my home network (TV, tablet) to use GarysTV <span class="s">(takes effect after restart)</span></label>
        <div class="s" id="pcAddr"></div>
        <div class="field"><label>When I close the GarysTV window</label><select data-s="closeAction">${[['ask', 'Ask me'], ['tray', 'Keep running in the tray (timers record)'], ['exit', 'Exit GarysTV']].map(([v, l]) => `<option value="${v}" ${s.closeAction === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div></div>
      <div class="box"><h3>Video players (optional)</h3>
        <div class="field"><label>ffmpeg.exe path (blank = find automatically)</label><input data-s="ffmpegPath" value="${esc(s.ffmpegPath)}"></div>
        <div class="field"><label>vlc.exe path (blank = find automatically)</label><input data-s="vlcPath" value="${esc(s.vlcPath)}"></div></div>
      <div class="actions"><div class="btn nav primary" id="saveS">Save settings</div></div>`;
    api.get('/api/ping').then((p) => {
      const el = $('#pcAddr', pane);
      if (el && p.addresses && p.addresses.length) el.innerHTML = `The TV app finds this PC by itself, and finds it again by its name (<b>${esc(p.name)}</b>) if the router gives it a new address. If it can't, type this PC's address on the TV: <b>${p.addresses.map(esc).join('</b> or <b>')}</b>. On an iPad or another computer, open <b>http://${esc(String(p.name).toLowerCase())}.local:5480</b> so it keeps working when the address changes.`;
    }).catch(() => {});
    this.storageWire(pane);
    $('#saveS', pane).onclick = async () => {
      const patch = {};
      for (const el of $$('[data-s]', pane)) patch[el.dataset.s] = el.type === 'checkbox' ? el.checked : el.type === 'number' ? +el.value : el.value.trim();
      await api.put('/api/settings', patch);
      toast('Settings saved');
    };
  },

  // Where recordings are saved: a folder on this computer, or network storage (core/storage.js).
  storageBox() {
    const s = App.state.settings, st = App.state.status.storage || { mode: 'local', canNetwork: false };
    const net = st.mode === 'network';
    const where = window.GTV_SERVER ? (App.state.status.platform === 'linux' ? 'the home server' : 'the PC running GarysTV') : 'this computer';
    const ok = st.reachable === false ? `⚠️ <b>${esc(st.where)}</b> isn't answering. New recordings go to ${esc(where)} (${esc(st.local)}) until it's back.`
      : `✅ Recordings are saved on <b>${esc(st.where)}</b>${App.state.status.diskFree ? ` (${(App.state.status.diskFree / 1e9).toFixed(0)} GB free)` : ''}.`;
    const opt = (v, l, on) => `<option value="${v}" ${on ? 'selected' : ''}>${l}</option>`;
    return `<div class="box"><h3>Where recordings are saved</h3>
      ${net ? `<div>${ok}</div>` : ''}
      <div class="field"><label>Save recordings on</label><select id="stMode" class="nav" data-key="st-mode">${opt('local', `${where[0].toUpperCase()}${where.slice(1)} (a folder or USB drive)`, !net)}${opt('network', 'Network storage (a NAS or shared folder)', net)}</select></div>
      <div id="stLocal" ${net ? 'style="display:none"' : ''}>
        <div class="field"><label>Folder (an external USB drive works fine)</label><input ${net ? 'id="stLocalDir"' : 'data-s="recordingsDir"'} class="nav" data-key="st-dir" value="${esc(net ? st.local : s.recordingsDir)}"></div>
        ${net ? '<div class="actions"><div class="btn nav primary" id="stUseLocal" data-key="st-use-local">Save recordings here instead</div></div>' : ''}</div>
      <div id="stNet" ${net ? '' : 'style="display:none"'}>
        ${st.canNetwork ? `
        <div class="s">A NAS or another computer's shared folder. Recordings already made stay where they are, and live TV's rewind buffer stays on ${esc(where)}.</div>
        <div class="row">
          <div class="field"><label>Kind</label><select id="stType" class="nav" data-key="st-type">${opt('smb', 'Shared folder (SMB): most NAS boxes, Windows', st.type !== 'nfs')}${st.nfs ? opt('nfs', 'NFS', st.type === 'nfs') : ''}</select></div>
          <div class="field"><label>NAS name or address</label><input id="stServer" class="nav" data-key="st-server" value="${esc(st.server || '')}" placeholder="192.168.1.50 or mynas"></div></div>
        <div class="row">
          <div class="field"><label id="stShareLabel">${st.type === 'nfs' ? 'Export path' : 'Share name'}</label><input id="stShare" class="nav" data-key="st-share" value="${esc(st.share || '')}" placeholder="${st.type === 'nfs' ? '/volume1/recordings' : 'Recordings'}"></div>
          <div class="field"><label>Folder inside it (optional)</label><input id="stFolder" class="nav" data-key="st-folder" value="${esc(st.folder || '')}" placeholder="GarysTV"></div></div>
        <div class="row" id="stLogin" ${st.type === 'nfs' ? 'style="display:none"' : ''}>
          <div class="field"><label>Username (blank for guest)</label><input id="stUser" class="nav" data-key="st-user" autocomplete="off" value="${esc(st.username || '')}"></div>
          <div class="field"><label>Password</label><input id="stPass" class="nav" data-key="st-pass" type="password" autocomplete="off" placeholder="${net && st.username ? 'Type it again to reconnect' : ''}"></div></div>
        <div class="s" style="font-size:.85rem">The password isn't kept in GarysTV's settings: ${App.state.status.platform === 'linux' ? 'the home server keeps it in a file only its administrator (root) can read' : 'Windows keeps it in its Credential Manager'}.</div>
        <div class="actions"><div class="btn nav primary" id="stConnect" data-key="st-connect">${net ? 'Reconnect' : 'Connect and save recordings there'}</div></div>`
    : `<div class="s">${App.state.status.platform === 'linux' ? 'This server needs its installer run once more for network storage: <b>sudo ./install/install-linux.sh</b>' : 'Network storage works with GarysTV on Windows or on the home server.'}</div>`}</div></div>`;
  },

  storageWire(pane) {
    const mode = $('#stMode', pane);
    if (!mode) return;
    mode.onchange = () => {
      $('#stLocal', pane).style.display = mode.value === 'local' ? '' : 'none';
      $('#stNet', pane).style.display = mode.value === 'network' ? '' : 'none';
    };
    for (const el of $$('#stLocal input, #stNet input', pane)) el._onFocus = () => el.focus();
    const type = $('#stType', pane);
    if (type) type.onchange = () => {
      const nfs = type.value === 'nfs';
      $('#stLogin', pane).style.display = nfs ? 'none' : '';
      $('#stShareLabel', pane).textContent = nfs ? 'Export path' : 'Share name';
      $('#stShare', pane).placeholder = nfs ? '/volume1/recordings' : 'Recordings';
    };
    const connect = $('#stConnect', pane);
    if (connect) connect.onclick = async () => {
      const body = { type: type.value, server: $('#stServer', pane).value, share: $('#stShare', pane).value, folder: $('#stFolder', pane).value, username: $('#stUser', pane).value, password: $('#stPass', pane).value };
      connect.textContent = 'Connecting...';
      try {
        const st = await api.post('/api/storage/network', body);
        toast(`Connected. New recordings are saved on ${st.where}.`, 6000);
        await App.loadAll();
        App.render('sec-recording');
      } catch (e) {
        connect.textContent = 'Try again';
        toast(e.message, 9000);
      }
    };
    const back = $('#stUseLocal', pane);
    if (back) back.onclick = async () => {
      try {
        const st = await api.post('/api/storage/local', { dir: $('#stLocalDir', pane).value });
        toast(`New recordings are saved on this computer: ${st.where}`, 6000);
        await App.loadAll();
        App.render('sec-recording');
      } catch (e) { toast(e.message, 8000); }
    };
  },

  // ---------- movies & shows ----------
  teams(pane) { Teams.settings(pane); },

  media(pane) {
    const from = App.state.settings.tmdbKeyFrom;
    pane.innerHTML = `
      <div class="box"><h3>Watching shows</h3>
        <div id="apRow" style="max-width:40rem;margin:.5rem 0"></div>
        <div class="s">On: when an episode ends, the next one starts after a 10-second countdown (OK plays it now, Back stops). Saved on GarysTV, so every TV does the same.</div></div>
      <div class="box"><h3>Movie &amp; show info (TMDb)</h3>
        <div class="s">Movies and Shows can show a poster, rating and synopsis from The Movie Database. It needs a free TMDb key: make an account at themoviedb.org, then Settings &gt; API. Either the short "API Key" or the long "Read Access Token" works.</div>
        <div>${from === 'settings' ? '✅ A key is saved.' : from === 'secrets' ? "✅ Using the key from the server's secrets file." : from === 'linked' ? '✅ No key here, so a linked GarysTV (Other locations) looks titles up with its key.' : '⚠️ No key yet, so Movies and Shows only show what your IPTV provider lists.'}</div>
        <div class="field"><label>${from ? 'Replace the key' : 'TMDb key'}</label><input id="tmdbKey" type="password" autocomplete="off" class="nav" placeholder="Paste the key here"></div>
        <div class="actions"><div class="btn nav primary" id="tmdbSave">Save key</div>${from === 'settings' ? '<div class="btn nav danger" id="tmdbDel">Remove key</div>' : ''}<div class="btn nav" id="tmdbClear">Clear saved info</div></div>
        <div class="s" style="font-size:.85rem">This product uses the TMDb API but is not endorsed or certified by TMDb. Free for personal, non-commercial use.</div></div>
      <div class="box"><h3>Tapper IPTV sync</h3><div id="tapperSync" class="s">Loading...</div></div>`;
    this.tapperSync($('#tapperSync', pane));
    const ap = optionRow('Autoplay the next episode', [{ value: false, label: 'Off' }, { value: true, label: 'On' }], App.state.settings.autoplayNext ? 1 : 0, async (on) => {
      try { await api.put('/api/settings', { autoplayNext: on }); App.state.settings.autoplayNext = on; } catch (e) { toast(e.message); }
    });
    ap.dataset.key = 'st-autoplay';
    $('#apRow', pane).append(ap);
    const input = $('#tmdbKey', pane);
    input._onFocus = () => input.focus();
    $('#tmdbSave', pane).onclick = async () => {
      const key = input.value.trim();
      if (!key) { input.focus(); return; }
      await api.put('/api/settings', { tmdbKey: key });
      await api.post('/api/tmdb/clear'); // answers looked up without a key (or with the old one) start over
      const test = await api.get('/api/tmdb?kind=movies&name=The%20Matrix&year=1999');
      toast(test.status === 'found' ? 'Key saved. TMDb answered.' : `Key saved, but: ${test.error || 'TMDb found nothing for a test title.'}`, 6000);
    };
    const del = $('#tmdbDel', pane);
    if (del) del.onclick = async () => { await api.put('/api/settings', { tmdbKey: '' }); toast('Key removed'); };
    $('#tmdbClear', pane).onclick = async () => { await api.post('/api/tmdb/clear'); toast('Saved movie & show info cleared. It is looked up again as you browse.'); };
  },

  // Where you stopped and watched episodes, shared with the Tapper IPTV app through its Google
  // Drive sync folder (core/tapper-sync.js).
  async tapperSync(box) {
    let t;
    try { t = await api.get('/api/tapper-sync'); } catch (e) { box.textContent = e.message; return; }
    if (!box.isConnected) return;
    const when = (ms) => (ms ? new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'never');
    const intro = '<div class="s">Where you stopped in movies and episodes, and which episodes you\'ve watched, are shared with Tapper IPTV through its Google Drive sync folder. Start an episode here and finish it on a Fire TV running Tapper IPTV, or the other way round.</div>';
    if (!t.configured) {
      box.innerHTML = `${intro}<div>⚠️ Tapper IPTV's Google client id and secret are needed first (the same ones Tapper IPTV is built with), so GarysTV can see Tapper's sync folder.</div>
        <div class="field"><label>Google client id</label><input id="tsId" class="nav" data-key="ts-id" autocomplete="off" placeholder="....apps.googleusercontent.com"></div>
        <div class="field"><label>Google client secret</label><input id="tsSecret" type="password" class="nav" data-key="ts-secret" autocomplete="off"></div>
        <div class="actions"><div class="btn nav primary" id="tsSave" data-key="ts-save">Save</div></div>`;
      $('#tsSave', box).onclick = async () => {
        const id = $('#tsId', box).value.trim(), secret = $('#tsSecret', box).value.trim();
        if (!id || !secret) { toast('Both are needed.'); return; }
        try { await api.put('/api/tapper-sync/client', { id, secret }); this.tapperSync(box); } catch (e) { toast(e.message); }
      };
      return;
    }
    if (!t.signedIn) {
      box.innerHTML = `${intro}${t.signIn
        ? `<div style="font-size:1.2rem;margin:.6rem 0">On your phone or computer, go to <b>${esc(t.signIn.url)}</b> and enter <b style="letter-spacing:.1em">${esc(t.signIn.code)}</b></div><div class="s">Sign in with the Google account Tapper IPTV syncs with. This page moves on by itself when you're done.</div>`
        : `${t.error ? `<div>⚠️ ${esc(t.error)}</div>` : ''}<div class="actions"><div class="btn nav primary" id="tsIn" data-key="ts-in">Sign in to Google Drive</div>${t.clientFrom === 'settings' ? '<div class="btn nav" id="tsClient" data-key="ts-client">Change client id</div>' : ''}</div>`}`;
      const signIn = $('#tsIn', box);
      if (signIn) signIn.onclick = async () => { try { await api.post('/api/tapper-sync/signin'); this.tapperSync(box); } catch (e) { toast(e.message); } };
      const client = $('#tsClient', box);
      if (client) client.onclick = async () => { await api.put('/api/tapper-sync/client', { id: '', secret: '' }); this.tapperSync(box); };
      if (t.signIn) setTimeout(() => { if (box.isConnected) this.tapperSync(box); }, 4000);
      return;
    }
    box.innerHTML = `${intro}<div>✅ Signed in as <b>${esc(t.account)}</b>. Last sync: ${esc(when(t.lastSync))}${t.lastResult ? ` (${esc(t.lastResult)})` : ''}.</div>
      ${t.error ? `<div>⚠️ ${esc(t.error)}</div>` : ''}<div class="s">It syncs every 5 minutes and soon after you watch something.</div>
      <div class="actions"><div class="btn nav primary" id="tsNow" data-key="ts-now">${t.busy ? 'Syncing...' : 'Sync now'}</div><div class="btn nav danger" id="tsOut" data-key="ts-out">Sign out</div></div>`;
    $('#tsNow', box).onclick = async () => {
      toast('Syncing with Tapper IPTV...');
      try { const r = await api.post('/api/tapper-sync/now'); toast(`Synced with ${r.devices} Tapper device${r.devices === 1 ? '' : 's'}: ${r.in} change${r.in === 1 ? '' : 's'} in, ${r.out} out.`, 5000); } catch (e) { toast(e.message); }
      this.tapperSync(box);
    };
    $('#tsOut', box).onclick = async () => { await api.del('/api/tapper-sync'); toast('Signed out of Google Drive'); this.tapperSync(box); };
  },

  // ---------- Xfinity first ----------
  // A live channel ticked here opens in the Xfinity app (Fire TV, Samsung) or Xfinity's website
  // (Windows) instead of GarysTV's player; if Xfinity can't open, it plays here (src/ui/xfinity.js).
  // Saved on the engine, so every TV shares it.
  xfinity(pane) {
    const cur = () => Xfinity.settings();
    const save = async (patch, msg) => {
      const next = { ...cur(), ...patch };
      try { await api.put('/api/settings', { xfinity: next }); App.state.settings.xfinity = next; Xfinity.failed = false; if (msg) toast(msg); } catch (e) { toast(e.message); }
    };
    const s = cur(), st = App.state, dev = Xfinity.device();
    const srcType = new Map(st.sources.map((x) => [x.id, x.type]));
    const isOn = (id) => Object.prototype.hasOwnProperty.call(s.channels, id);
    const sugg = Xfinity.suggest(st.channels);
    const lineup = (XFINITY_LINEUPS[s.lineup] || {}).name || 'no lineup';
    // Ticked and suggested channels first, in Xfinity's order; the filter finds any other.
    const f = (this.xfFilter || '').toLowerCase();
    const xnum = (c) => parseFloat(isOn(c.id) ? s.channels[c.id] : (sugg.get(c.id) || {}).num) || 1e9;
    const shown = st.channels.filter((c) => !c.hidden);
    const top = shown.filter((c) => isOn(c.id) || sugg.has(c.id)).sort((a, b) => xnum(a) - xnum(b) || byNumber(a, b));
    const more = f ? shown.filter((c) => !isOn(c.id) && !sugg.has(c.id) && `${c.number} ${c.name} ${c.group || ''}`.toLowerCase().includes(f)).sort(byNumber).slice(0, 200) : [];
    const list = [...top, ...more];
    const ticked = shown.filter((c) => isOn(c.id)).length;
    const sure = [...sugg.values()].filter((g) => g.sure).length;
    const has = Xfinity.installed();
    const here = dev === 'firetv' ? (has ? '✅ The Xfinity Stream app is on this Fire TV.' : '⚠️ The Xfinity Stream app is not on this Fire TV yet. Get it from the Amazon app store and sign in there once.')
      : dev === 'tizen' ? (s.tizenAppId ? 'This Samsung TV opens the app with the ID below.' : '⚠️ Samsung TV: fill in the Xfinity app ID below first.')
        : 'On this PC, Xfinity opens in your web browser, where you sign in to Xfinity.';
    pane.innerHTML = `
      <div class="box"><h3>Xfinity</h3>
        <div class="s">Channels ticked below show an <span class="xf-badge">Xfinity</span> badge in the guide and can be watched in the <b>Xfinity Stream</b> app. Xfinity can't be opened on a given channel (it opens on its own Home screen), so by default GarysTV plays them itself and offers Xfinity only when one won't play here. Hold OK on a channel (in the guide or while watching) for <b>Watch in Xfinity instead</b>.</div>
        <div class="s">Your Xfinity login stays in Xfinity's own app (sign in there once on each TV). GarysTV never stores it.</div>
        <label class="check nav" data-key="xf-on" style="margin:.8rem 0"><input type="checkbox" id="xfOn" ${s.enabled ? 'checked' : ''}> Use Xfinity for the channels ticked below</label>
        <div class="field"><label>When I pick one of them</label><select id="xfOrder" class="nav" data-key="xf-order">
          <option value="garystv" ${s.order !== 'xfinity' ? 'selected' : ''}>Play in GarysTV; offer Xfinity if it won't play</option>
          <option value="xfinity" ${s.order === 'xfinity' ? 'selected' : ''}>Open Xfinity first</option></select></div>
        <div>${here}</div></div>
      <div class="box"><h3>How each device opens Xfinity</h3>
        <div class="s">Xfinity doesn't publish a way to open its app straight to a channel, so for now it opens on Xfinity's own screen. If a link that goes to a channel turns up, put it here; <b>{channel}</b> becomes the Xfinity channel number.</div>
        <div class="field"><label>Fire TV: Xfinity app package</label><input id="xfPkg" class="nav" data-key="xf-pkg" value="${esc(s.firetvPackage)}"></div>
        <div class="field"><label>Fire TV: link to open (blank = just open the app)</label><input id="xfLink" class="nav" data-key="xf-link" value="${esc(s.firetvLink)}" placeholder="blank"></div>
        <div class="field"><label>Samsung TV: Xfinity app ID</label><input id="xfTizen" class="nav" data-key="xf-tizen" value="${esc(s.tizenAppId)}" placeholder="Found on the TV with Tizen Studio (see tizen/README.md)"></div>
        <div class="field"><label>Windows / web browser: Xfinity address</label><input id="xfWeb" class="nav" data-key="xf-web" value="${esc(s.webLink)}"></div>
        <div class="actions"><div class="btn nav primary" id="xfSaveHow" data-key="xf-save-how">Save</div></div></div>
      <div class="box"><h3>Channels to open in Xfinity</h3>
        <div class="s">${ticked} channels open in Xfinity. <b>Gary's suggestions</b> are your channels that match <b>${esc(lineup)}</b> by name: ${sugg.size} found, ${sure} of them sure. <b>Apply Gary's suggestions</b> ticks them all with their Xfinity numbers; untick any you don't want and save. Look over any marked <span class="conf md">Check</span>.</div>
        <div class="actions"><div class="btn nav primary" id="xfApply" data-key="xf-apply">Apply Gary's suggestions (${sugg.size})</div>${st.sources.some((x) => x.type === 'hdhomerun') ? '<div class="btn nav" id="xfAnt" data-key="xf-ant">Tick all antenna channels</div>' : ''}<div class="btn nav" id="xfNone" data-key="xf-none">Untick all</div><div class="btn nav primary" id="xfSaveCh" data-key="xf-save-ch">Save channels</div></div>
        <div class="field"><input id="xff" class="nav" data-key="xff" placeholder="Find another channel to tick..." value="${esc(this.xfFilter || '')}"></div>
        <table class="chs"><thead><tr><th>Xfinity</th><th>Ch</th><th>Name</th><th>Gary's suggestion</th><th>Xfinity #</th></tr></thead><tbody>
        ${list.map((c) => {
          const on = isOn(c.id), g = sugg.get(c.id);
          return `<tr data-ch="${esc(c.id)}"><td><input type="checkbox" class="nav" data-key="xf-${esc(c.id)}" data-k="on" ${on ? 'checked' : ''}></td><td><b>${esc(c.number)}</b></td><td>${esc(c.name)}</td>
            <td>${g ? `Xfinity <b>${esc(g.num)}</b> ${esc(g.label)}${g.sure ? '' : ' <span class="conf md">Check</span>'}` : '<span class="s">—</span>'}</td>
            <td><input class="nav" data-key="xfn-${esc(c.id)}" data-k="num" style="width:6rem" value="${esc(on ? s.channels[c.id] : '')}"></td></tr>`;
        }).join('')}</tbody></table>
        ${f && more.length === 200 ? '<div class="s">Showing the first 200 matches. Type more of the name to narrow it.</div>' : ''}</div>`;
    $('#xfOn', pane).onchange = (e) => save({ enabled: e.target.checked }, e.target.checked ? 'Xfinity is on for the ticked channels' : 'Xfinity is off');
    $('#xfOrder', pane).onchange = (e) => save({ order: e.target.value }, e.target.value === 'xfinity' ? 'Ticked channels open in Xfinity first' : 'Ticked channels play in GarysTV first');
    for (const id of ['xfPkg', 'xfLink', 'xfTizen', 'xfWeb']) { const el = $(`#${id}`, pane); el._onFocus = () => el.focus(); }
    $('#xfSaveHow', pane).onclick = () => save({
      firetvPackage: $('#xfPkg', pane).value.trim() || XFINITY_DEFAULTS.firetvPackage,
      firetvLink: $('#xfLink', pane).value.trim(),
      tizenAppId: $('#xfTizen', pane).value.trim(),
      webLink: $('#xfWeb', pane).value.trim() || XFINITY_DEFAULTS.webLink,
    }, 'Saved');
    const rows = $$('tr[data-ch]', pane);
    $$('input[data-k="num"]', pane).forEach((el) => { el._onFocus = () => el.focus(); });
    const tick = (pick) => rows.forEach((tr) => { $('[data-k="on"]', tr).checked = pick(list.find((c) => c.id === tr.dataset.ch)); });
    const ant = $('#xfAnt', pane);
    if (ant) ant.onclick = () => tick((c) => c && srcType.get(c.sourceId) === 'hdhomerun');
    $('#xfNone', pane).onclick = () => tick(() => false);
    $('#xfApply', pane).onclick = async () => {
      if (!sugg.size) return toast('No suggestions: none of your channels match the Xfinity lineup by name.', 6000);
      const channels = { ...s.channels };
      for (const [id, g] of sugg) channels[id] = g.num;
      await save({ channels }, `Applied Gary's suggestions: ${sugg.size} channels open in Xfinity`);
      this.xfinity(pane);
    };
    const fin = $('#xff', pane);
    fin.onclick = () => fin.focus();
    let ft;
    fin.oninput = () => { clearTimeout(ft); ft = setTimeout(() => { this.xfFilter = fin.value; this.xfinity(pane); const i = $('#xff'); i.focus(); i.setSelectionRange(i.value.length, i.value.length); }, 300); };
    $('#xfSaveCh', pane).onclick = async () => {
      const channels = {};
      for (const tr of rows) if ($('[data-k="on"]', tr).checked) channels[tr.dataset.ch] = $('[data-k="num"]', tr).value.trim();
      for (const [id, n] of Object.entries(s.channels)) if (!list.some((c) => c.id === id)) channels[id] = n; // channels not on screen keep theirs
      await save({ channels }, `${Object.keys(channels).length} channels open in Xfinity`);
      this.xfinity(pane);
    };
  },

  // ---------- Arlo cameras ----------
  // Motion on a ticked camera pops its clip up in the corner while TV plays (core/arlo.js,
  // player.js MotionPopup). Saved on the GarysTV engine, so every TV shares it.
  async arlo(pane) {
    const cur = () => ({ enabled: false, url: 'http://127.0.0.1:8090', cameras: [], ...(App.state.settings.arlo || {}) });
    const save = async (patch, msg) => {
      try { await api.put('/api/settings', { arlo: { ...cur(), ...patch } }); App.state.settings.arlo = { ...cur(), ...patch }; if (msg) toast(msg); } catch (e) { toast(e.message); }
    };
    const s = cur();
    pane.innerHTML = `<div class="box"><h3>Cameras</h3>
        <div class="s">When a ticked camera sees motion, its clip shows (without sound) in the lower-left corner for 10 seconds while you watch live TV or a recording. The TV keeps playing, and the remote keeps working as usual. The clips come from <b>Camera Keeper</b>, which handles Arlo, Blink, and Laview or other IP cameras.</div>
        <label class="check nav" data-key="arlo-on" style="margin:.8rem 0"><input type="checkbox" id="arloOn" ${s.enabled ? 'checked' : ''}> Turn on cameras (Arlo, Blink, Laview and other IP cameras)</label>
        <div class="field"><label>Camera Keeper address</label><input id="arloUrl" class="nav" data-key="arlo-url" value="${esc(s.url)}" placeholder="http://192.168.5.210:8090"></div>
        <div class="s" style="font-size:.85rem">At home or over the VPN: http://its-address:8090 (motion pop-ups need this). Over the internet: https://name:password@bcn.tapper.co, with the away-from-home name and password and no :8090 (clips only, no pop-ups).</div>
        <div class="actions"><div class="btn nav" id="arloUrlSave" data-key="arlo-url-save">Save address</div><div class="btn nav" id="arloTest" data-key="arlo-test">Show a test pop-up</div></div>
        <div class="s" style="font-size:.85rem">The test starts Live TV here (last channel), then shows Camera Keeper's newest clip on every screen that's playing TV. Press Back to come back.</div></div>
      <div class="box"><h3>Cameras that pop up</h3><div id="arloCams" class="s">Asking Camera Keeper...</div></div>
      <div class="box"><h3>Clip storage</h3><div id="arloStore" class="s">Asking Camera Keeper...</div></div>`;
    $('#arloOn', pane).onchange = (e) => save({ enabled: e.target.checked }, e.target.checked ? 'Cameras turned on' : 'Cameras turned off');
    const url = $('#arloUrl', pane);
    url._onFocus = () => url.focus();
    $('#arloUrlSave', pane).onclick = async () => { await save({ url: url.value.trim() || 'http://127.0.0.1:8090' }, 'Address saved'); this.arloCameras(pane, save, cur); };
    // The pop-up only shows over TV that's playing full screen, and Settings isn't: start Live TV
    // on the last channel, wait for its picture (up to 20s), then send the test.
    $('#arloTest', pane).onclick = async () => {
      const ch = App.lastChannel || (App.guideRows && App.guideRows[0] && App.guideRows[0].id) || (App.state.channels.find((c) => !c.hidden) || {}).id;
      if (!ch) return toast('No channels yet to test over - add your tuner first.', 6000);
      if (!(Player.mode === 'full' && Player.kind === 'live')) Player.play('live', ch, { here: true });
      toast('Starting Live TV for the test...', 4000);
      const video = $('#video'), until = Date.now() + 20000;
      while (Date.now() < until && !(Player.mode === 'full' && video && video.readyState >= 2 && video.currentTime > 0)) await new Promise((r) => setTimeout(r, 300));
      if (Player.mode !== 'full') return toast('Live TV was closed, so the test was not sent.', 6000);
      await new Promise((r) => setTimeout(r, 1500)); // let the picture settle
      try { const r = await api.post('/api/arlo/test'); toast(`Test pop-up sent (${r.camera}). The camera takes a few seconds to show.`, 6000); } catch (e) { toast(e.message, 6000); }
    };
    this.arloCameras(pane, save, cur);
    this.arloStorage(pane);
  },

  // Camera Keeper's space for clips and what happens when it's used up (it does the work).
  async arloStorage(pane) {
    const box = $('#arloStore', pane);
    if (!box) return;
    let st;
    try { st = await api.get('/api/arlo/storage'); } catch (e) { box.innerHTML = `⚠️ ${esc(e.message)}`; return; }
    if (!document.body.contains(box)) return;
    const gb = (b) => (b == null ? '?' : (b / 1073741824).toFixed(1));
    box.classList.remove('s');
    box.innerHTML = `<div class="s">Using ${gb(st.used_bytes)} GB${st.max_gb ? ` of ${st.max_gb} GB` : ''}${st.disk_free_bytes != null ? ` · ${gb(st.disk_free_bytes)} GB free on its disk` : ''}.
        ${st.full && !st.saving ? '<b style="color:var(--yellow)">Full: new clips aren\'t being saved.</b>' : st.full ? 'Full: the oldest clips are being replaced.' : ''}</div>
      <div class="row">
        <div class="field"><label>When the space is used up</label><select id="stFull" class="nav" data-key="st-full">
          <option value="overwrite" ${st.when_full !== 'stop' ? 'selected' : ''}>Replace the oldest clips (keep recording)</option>
          <option value="stop" ${st.when_full === 'stop' ? 'selected' : ''}>Stop saving new clips</option></select></div>
        <div class="field"><label>Space for clips (GB, 0 = until the disk is nearly full)</label><input id="stGb" class="nav" data-key="st-gb" type="number" min="0" value="${esc(st.max_gb)}"></div>
        <div class="field"><label>Delete clips older than (days, 0 = never)</label><input id="stDays" class="nav" data-key="st-days" type="number" min="0" value="${esc(st.keep_days)}"></div></div>
      <div class="s" style="font-size:.85rem">★ Saved clips are never deleted. Motion pop-ups and alerts still come when clips aren't being saved.</div>
      <div class="actions"><div class="btn nav" id="stSave" data-key="st-save">Save clip storage</div></div>`;
    $('#stSave', box).onclick = async () => {
      try {
        await api.post('/api/arlo/storage', { whenFull: $('#stFull', box).value, maxGb: +$('#stGb', box).value || 0, keepDays: +$('#stDays', box).value || 0 });
        toast('Clip storage saved in Camera Keeper');
        this.arloStorage(pane);
      } catch (e) { toast(e.message, 6000); }
    };
  },

  // Drawn at once from the last answer (each save redraws Settings, and a box that vanished
  // while Camera Keeper was being asked would lose a click), then again with a fresh one.
  async arloCameras(pane, save, cur) {
    if (this.arloLast) this.paintArloCameras(pane, save, cur, this.arloLast);
    try { this.arloLast = await api.get('/api/arlo/cameras'); } catch (e) { const box = $('#arloCams', pane); if (box && !this.arloLast) box.innerHTML = `⚠️ ${esc(e.message)}`; return; }
    this.paintArloCameras(pane, save, cur, this.arloLast);
  },

  paintArloCameras(pane, save, cur, r) {
    const box = $('#arloCams', pane);
    if (!box || !document.body.contains(box)) return;
    const on = new Set(cur().cameras.map(String)); // what's saved now (the answer may be older)
    r = { ...r, cameras: r.cameras.map((c) => ({ ...c, on: on.has(c.id) })) };
    const modes = Object.values(r.modes || {}).filter(Boolean);
    // Filter by account (Arlo and Blink logins), when Camera Keeper has more than one.
    const accounts = r.accounts || [];
    const accName = (a) => (a.brand === 'ipcam' ? a.username : `${a.brand === 'blink' ? 'Blink' : 'Arlo'} · ${a.username}`);
    if (this.arloAccount && !accounts.some((a) => a.id === this.arloAccount)) this.arloAccount = null;
    const shown = this.arloAccount ? r.cameras.filter((c) => c.account === this.arloAccount) : r.cameras;
    const waiting = accounts.filter((a) => a.waitingForCode);
    box.classList.remove('s');
    box.innerHTML = `${r.connected ? '' : '<div class="s">⚠️ Camera Keeper isn\'t signed in to Arlo right now, so no motion will come through. Sign in on its own page.</div>'}
      ${waiting.length ? `<div class="s" style="color:var(--yellow)">⚠️ Waiting for a verification code: ${waiting.map((a) => esc(accName(a))).join(', ')}. Enter it on Camera Keeper's Arlo page.</div>` : ''}
      ${accounts.length > 1 ? `<div class="tabs" style="flex-wrap:wrap;margin-top:.6rem"><div class="tab nav ${this.arloAccount ? '' : 'on'}" data-key="arlo-acct-all" data-acct="">All accounts</div>
        ${accounts.map((a) => `<div class="tab nav ${this.arloAccount === a.id ? 'on' : ''}" data-key="arlo-acct-${esc(a.id)}" data-acct="${esc(a.id)}">${esc(accName(a))}${a.connected ? '' : ' <span class="tag">OFF</span>'}</div>`).join('')}</div>` : ''}
      ${shown.map((c) => `<label class="check nav" data-key="arlo-cam-${esc(c.id)}" style="margin:.4rem 0"><input type="checkbox" data-cam="${esc(c.id)}" data-name="${esc(c.name)}" ${c.on ? 'checked' : ''}> ${esc(c.name)}
        <span class="s">${[c.model, c.battery != null && c.battery > 0 ? `battery ${c.battery}%` : '', c.unavailable ? 'offline' : '', c.lastMotion ? `last motion ${fmt.when(c.lastMotion * 1000)}` : ''].filter(Boolean).map(esc).join(' · ')}</span></label>`).join('') || `<div class="s">${this.arloAccount ? 'No cameras on this account.' : 'Camera Keeper has no cameras.'}</div>`}
      ${modes.length ? `<div class="s" style="margin-top:.6rem">Arlo mode: ${modes.map(esc).join(', ')}. Cameras only report motion when Arlo is armed (set in the Arlo app).</div>` : ''}
      ${r.error ? `<div class="s">⚠️ ${esc(r.error)}</div>` : ''}`;
    $$('[data-acct]', box).forEach((el) => {
      el.onclick = () => { this.arloAccount = el.dataset.acct || null; this.paintArloCameras(pane, save, cur, this.arloLast || r); const t = $(`[data-acct="${CSS.escape(el.dataset.acct)}"]`, box); if (t && window.Nav && Nav.focus) Nav.focus(t); };
    });
    // Only this account's boxes are on screen: keep the other accounts' ticks as they are.
    $$('[data-cam]', box).forEach((el) => {
      el.onchange = () => {
        const here = new Set($$('[data-cam]', box).map((x) => x.dataset.cam));
        const keep = cur().cameras.map(String).filter((id) => !here.has(id));
        save({ cameras: [...keep, ...$$('[data-cam]', box).filter((x) => x.checked).map((x) => x.dataset.cam)] }, `${el.dataset.name}: ${el.checked ? 'pops up' : 'no pop-ups'}`);
      };
    });
  },

  // ---------- other locations ----------
  // Devices on this home network just use GarysTV. From anywhere else (over Tailscale /
  // headscale), a device signs in once with the password set here (core/auth.js).
  // Alexa (core/alexa.js, alexa.js): the relay is the engine's; linking is this screen's own.
  async alexa(pane) {
    let o;
    try { o = await api.get('/api/alexa'); } catch (e) { pane.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
    const again = () => { if (document.body.contains(pane)) this.alexa(pane); };
    AlexaVoice.overview = o;
    const tv = AlexaVoice.creds();
    pane.innerHTML = `<div class="box"><h3>Alexa</h3>
        <div class="s">Say <b>"Alexa, ask Tapper to play ESPN"</b>. It uses the same Tapper Alexa relay and skill as the Tapper app (the alexa folder of the Tapper IPTV repository). The relay is set once here, for every TV that uses this GarysTV; then link each TV below.</div>
        <div class="field"><label>Relay address</label><input id="axUrl" class="nav" data-key="ax-url" value="${esc(o.url)}" placeholder="https://alexa.example.com"></div>
        <div class="field"><label>${o.hasKey ? 'Replace the relay key' : 'Relay key (only if the relay has a REGISTER_KEY)'}</label><input id="axKey" type="password" autocomplete="off" class="nav" data-key="ax-key" placeholder="${o.hasKey ? 'A key is saved' : 'Leave empty if none'}"></div>
        <div class="actions"><div class="btn nav primary" id="axSave" data-key="ax-save">Save</div>${o.keyFrom === 'settings' ? '<div class="btn nav danger" id="axKeyDel" data-key="ax-keydel">Remove key</div>' : ''}</div></div>
      <div class="box"><h3>This TV</h3>
        <div id="axState" class="s" style="margin:.4rem 0">${!o.configured ? 'Alexa is off until the relay address is saved.' : tv ? 'Asking the relay...' : 'Not linked yet.'}</div>
        ${o.configured ? `<div class="actions"><div class="btn nav primary" id="axLink" data-key="ax-link">Link this TV to Alexa</div>${tv ? '<div class="btn nav" id="axUnlink" data-key="ax-unlink">Unlink</div>' : ''}</div>` : ''}
        <div class="s" style="font-size:.85rem">One Alexa account controls one TV: the one linked last (a Tapper TV or a GarysTV one). To control a different TV, link that one. Commands reach the TV only while GarysTV is on screen.</div></div>
      <div class="box"><h3>What you can say</h3><div class="s">"Alexa, ask Tapper to play ESPN" (or put on, or watch)<br>"Alexa, ask Tapper to go to channel 204"<br>"Alexa, ask Tapper for the next channel" / "previous channel"<br>"Alexa, ask Tapper to pause" / "resume" / "stop watching"</div></div>`;
    const url = $('#axUrl', pane), key = $('#axKey', pane);
    url._onFocus = () => url.focus();
    key._onFocus = () => key.focus();
    $('#axSave', pane).onclick = async () => {
      const body = { url: url.value.trim() };
      if (key.value.trim()) body.key = key.value.trim();
      try { await api.put('/api/alexa', body); AlexaVoice.refresh(); toast(body.url ? 'Saved. Now link this TV.' : 'Alexa turned off'); again(); } catch (e) { toast(e.message, 6000); }
    };
    const del = $('#axKeyDel', pane);
    if (del) del.onclick = async () => { try { await api.put('/api/alexa', { key: '' }); toast('Key removed'); again(); } catch (e) { toast(e.message); } };
    const state = $('#axState', pane);
    if (o.configured && tv) {
      api.post('/api/alexa/status', { tv }).then((r) => {
        if (!r.known) AlexaVoice.forget();
        state.innerHTML = r.linked ? '✅ Linked. Say "Alexa, ask Tapper to play ESPN".' : 'Not linked yet.';
      }).catch((e) => { state.textContent = e.message; });
    }
    const link = $('#axLink', pane);
    if (link) link.onclick = async () => {
      state.textContent = 'Asking the relay for a code...';
      try {
        const r = await api.post('/api/alexa/pair', { tv: AlexaVoice.creds(), name: AlexaVoice.name() });
        AlexaVoice.keep(r.tv);
        AlexaVoice.refresh(); // start listening now, so "linked" shows up here
        const code = r.code.replace(/^(\d{3})(\d{3})$/, '$1 $2');
        state.innerHTML = `Say: <b>"Alexa, ask Tapper to link code ${esc(code)}"</b> (within ${Math.round((r.expiresInSec || 600) / 60)} minutes).`;
      } catch (e) { state.textContent = e.message; }
    };
    const unlink = $('#axUnlink', pane);
    if (unlink) unlink.onclick = async () => {
      await api.post('/api/alexa/unlink', { tv: AlexaVoice.creds() }).catch(() => null);
      state.textContent = 'Unlinked.';
    };
  },

  async remote(pane) {
    let r;
    try { r = await api.get('/api/remote'); } catch (e) { pane.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
    const again = () => { if (document.body.contains(pane)) this.remote(pane); };
    const devices = r.logins.map((l) => `<div style="display:flex;gap:.8rem;align-items:center;margin:.3rem 0"><div style="flex:1"><b>${esc(l.device)}</b>${l.id === r.me ? ' (this one)' : ''}
      <span class="s">signed in ${fmt.when(l.created)} · last used ${fmt.when(l.lastSeen)} from ${esc(l.ip)}</span></div>
      <span class="btn nav" data-out="${esc(l.id)}" data-key="rm-out-${esc(l.id)}">Sign out</span></div>`).join('');
    pane.innerHTML = `<div class="box"><h3>Using GarysTV from another location</h3>
        <div class="s">On this home network nothing is asked, as always. From somewhere else (another house, over Tailscale or headscale), a device has to sign in once with this password; then it's remembered for a year. Without a password, other locations can't use this GarysTV at all.</div>
        <div style="margin:.6rem 0">${r.passwordSet ? '✅ A password is set: other locations can sign in.' : '🔒 No password: other locations are turned away.'}</div>
        <div class="actions"><div class="btn nav primary" id="rmSet" data-key="rm-set">${r.passwordSet ? 'Change the password' : 'Set a password'}</div>${r.passwordSet ? '<div class="btn nav" id="rmOff" data-key="rm-off">Turn off other locations</div>' : ''}</div></div>
      <div class="box"><h3>Devices signed in from other locations</h3>
        ${devices || '<div class="s">None.</div>'}
        ${r.logins.length > 1 ? '<div class="actions"><div class="btn nav" id="rmAll" data-key="rm-all">Sign them all out</div></div>' : ''}</div>`;
    $('#rmSet', pane).onclick = async () => {
      const pw = await Modal.prompt(r.passwordSet ? 'Change the password' : 'Set a password', 'Password for other locations (at least 6 characters)', '', 'Save');
      if (!pw) return;
      try { await api.put('/api/remote/password', { password: pw }); toast('Saved. Devices already signed in stay signed in.', 5000); again(); } catch (e) { toast(e.message); }
    };
    const off = $('#rmOff', pane);
    if (off) {
      off.onclick = async () => {
        if (!await Modal.confirm('Turn off other locations?', 'Every device signed in from another location is signed out, and none can sign in until you set a password again.', 'Turn off')) return;
        await api.put('/api/remote/password', { password: '' }).catch((e) => toast(e.message));
        again();
      };
    }
    const all = $('#rmAll', pane);
    if (all) all.onclick = () => api.del('/api/remote/logins').then(again).catch((e) => toast(e.message));
    $$('[data-out]', pane).forEach((el) => { el.onclick = () => api.del(`/api/remote/logins/${encodeURIComponent(el.dataset.out)}`).then(again).catch((e) => toast(e.message)); });
    this.linked(pane, again);
  },

  // Other GarysTVs linked with this one (core/peers.js): manage them from here; home and work also share plans.
  async linked(pane, again) {
    let o;
    try { o = await api.get('/api/peers'); } catch (e) { return; }
    const box = document.createElement('div');
    box.className = 'box';
    const rows = o.peers.map((p) => `<div style="display:flex;gap:.8rem;align-items:center;margin:.3rem 0;flex-wrap:wrap"><div style="flex:1;min-width:14rem"><b>${esc(p.name)}</b> <span class="s">${esc(p.url.replace(/^https?:\/\//, ''))} · ${p.share ? 'shares plans, lists and recordings' : 'manage only'}${p.seen ? ` · last heard from ${fmt.when(p.seen)}` : ''}</span></div>
      <span class="btn nav primary" data-manage="${esc(p.id)}" data-key="pe-m-${esc(p.id)}">Manage</span><span class="btn nav" data-unlink="${esc(p.id)}" data-key="pe-u-${esc(p.id)}">Unlink</span></div>`).join('');
    box.innerHTML = `<h3>Your other GarysTVs</h3>
      <div class="s">This one is called <b>${esc(o.me.name)}</b>. Link another GarysTV (at work, at your parents') to manage it from here: its guide, channels, lists, timers and settings, as if you were there. Home and work can also share: then they never both use a one-stream plan, and each lists the other's recordings.</div>
      ${rows || '<div class="s" style="margin:.5rem 0">None linked yet.</div>'}
      <div class="actions"><div class="btn nav" id="peAdd" data-key="pe-add">Link another GarysTV</div><div class="btn nav" id="peName" data-key="pe-name">Rename this one</div>${o.home ? '<div class="btn nav" id="peAllow" data-key="pe-allow">Let another GarysTV link (no password)</div>' : ''}</div>
      <div class="s">To link, the other GarysTV needs a password set under its own Other locations, and this one must reach it (both on your Tailscale / headscale network). Type its Tailscale address, like 100.64.0.5.</div>`;
    pane.append(box);
    $('#peAdd', box).onclick = async () => {
      const url = await Modal.prompt('Link another GarysTV', 'Its address (its Tailscale address, like 100.64.0.5)', '', 'Next');
      if (!url) return;
      const password = await Modal.prompt('Link another GarysTV', 'Its password (from its Settings > Other locations). Leave empty if it allowed this one\'s address.', '', 'Next');
      if (password == null) return;
      const share = await Modal.menu('Share with it?', '<div class="s">Share when both places use the same IPTV plans (home and work): they take turns with each plan and list each other\'s recordings. Don\'t share with a GarysTV that has its own plans (your parents\'): you can still manage it.</div>',
        [{ label: 'Manage only', value: 'no' }, { label: 'Share plans and recordings', value: 'yes' }]);
      if (!share) return;
      toast('Linking...');
      try { const p = await api.post('/api/peers', { url, password, share: share === 'yes' }); toast(`Linked with ${p.name}.`, 5000); again(); } catch (e) { toast(e.message, 8000); }
    };
    if ($('#peAllow', box)) $('#peAllow', box).onclick = async () => {
      const address = await Modal.prompt('Let another GarysTV link', 'Its Tailscale address, like 100.64.0.5. For the next 10 minutes it can link with this one without a password.', '', 'Allow');
      if (!address) return;
      try { await api.post('/api/peers/allow', { address }); toast('Allowed for 10 minutes. Now link from the other GarysTV and leave the password empty.', 8000); } catch (e) { toast(e.message, 8000); }
    };
    $('#peName', box).onclick = async () => {
      const name = await Modal.prompt('Rename this GarysTV', 'Name (for example, Home or Work)', o.me.name);
      if (!name) return;
      await api.put('/api/settings', { serverName: name }).catch((e) => toast(e.message));
      again();
    };
    $$('[data-manage]', box).forEach((el) => { el.onclick = () => manageGarysTV(o.peers.find((p) => p.id === el.dataset.manage)); });
    $$('[data-unlink]', box).forEach((el) => {
      el.onclick = async () => {
        const p = o.peers.find((x) => x.id === el.dataset.unlink);
        if (!await Modal.confirm(`Unlink ${p.name}?`, 'You can link it again later with its password.', 'Unlink')) return;
        await api.del(`/api/peers/${encodeURIComponent(p.id)}`).catch((e) => toast(e.message));
        again();
      };
    });
  },

  // ---------- updates ----------
  async updates(pane) {
    const st = App.state.status;
    const linux = st.platform === 'linux'; // a home server: it updates itself too, set here
    const server = `<div class="s">${window.GTV_SERVER ? 'The GarysTV this screen is connected to' : 'This GarysTV'} is version <b>${esc(st.version)}</b>${linux ? ' on the home server' : ''}.</div>`;
    if (Updates.android) {
      pane.innerHTML = '<div id="updApp"></div><div id="updServer"></div>';
      this.androidUpdates($('#updApp', pane), linux ? '' : server);
      if (linux) this.windowsUpdates($('#updServer', pane), '');
      return;
    }
    // Vega Fire TV: its screens are inside the app, and a sideloaded Vega app can't update itself.
    if (!window.GTVAndroid && window.ReactNativeWebView) {
      const mine = window.GTV_APP_VERSION || '';
      const behind = mine && st.version && mine !== st.version;
      pane.innerHTML = `<div class="box"><h3>Updates</h3>
        <div>This app: <b>${esc(mine || 'an early version')}</b> (Vega Fire TV)</div>
        <div>${behind ? `✨ The GarysTV it's connected to has <b>${esc(st.version)}</b>. Reinstall this app from a computer to get the newest screens.` : '✅ Same version as the GarysTV it\'s connected to.'}</div>
        <div class="s">Vega Fire TVs only take apps installed from a computer in Developer Mode, so this app can't update itself: reinstall the newest GarysTV-Vega.vpkg (steps in vega/README.md on GitHub). Fire TVs that run Fire OS update themselves.</div>
        ${linux ? '' : server}</div><div id="updServer"></div>`;
      if (linux) this.windowsUpdates($('#updServer', pane), '');
      return;
    }
    if (Updates.windowsApp || linux) return this.windowsUpdates(pane, server);
    pane.innerHTML = `<div class="box"><h3>Updates</h3>${server}
      <div>This screen comes from that GarysTV, so it changes whenever that is updated: there's nothing to install here.</div></div>`;
  },

  androidUpdates(pane, server) {
    const paint = () => {
      if (!document.body.contains(pane) || this.section !== 'updates') { Updates.listeners.delete(paint); return; }
      const i = Updates.info, s = Updates.state;
      const now = s === 'checking' ? 'Checking...'
        : s === 'downloading' ? `Downloading the update${Updates.detail >= 0 ? ` (${Updates.detail}%)` : ''}...`
          : s === 'confirm' ? 'Downloaded. Choose Install on the screen Android shows.'
            : s === 'permission' ? 'Allow GarysTV to install apps (the screen Android opened), then choose Install again.'
              : Updates.error ? `⚠️ ${esc(Updates.error)}`
                : !i ? 'Not checked yet.' : i.newer ? `✨ Version <b>${esc(i.version)}</b> is out.` : '✅ This is the newest version.';
      pane.innerHTML = `<div class="box"><h3>Updates</h3>
        <div>This app: <b>${esc(GTVAndroid.appVersion())}</b></div>
        <div>${now}</div>
        <div class="actions">${i && i.newer && !s ? '<div class="btn nav primary" id="updInstall" data-key="upd-install">Install the update</div>' : ''}<div class="btn nav" id="updCheck" data-key="upd-check">Check now</div></div>
        <label class="check"><input type="checkbox" id="updAuto" ${Updates.autoOffer ? 'checked' : ''}> When GarysTV starts, check for updates and offer to install them</label>
        <div class="s">Updates come from GarysTV's page on GitHub. Android always asks you to confirm an install; the first time it also asks to let GarysTV install apps.</div>
        ${server}</div>`;
      const keep = Nav.key();
      const inst = $('#updInstall', pane);
      if (inst) inst.onclick = () => Updates.install();
      $('#updCheck', pane).onclick = () => Updates.check();
      $('#updAuto', pane).onchange = (e) => { Updates.autoOffer = e.target.checked; };
      if (keep && keep.startsWith('upd-')) Nav.restore(keep);
    };
    Updates.listeners.add(paint);
    paint();
    if (!Updates.info && !Updates.state) Updates.check();
  },

  async windowsUpdates(pane, server) {
    let u;
    try { u = await api.get('/api/app-update'); } catch (e) { pane.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
    const p = u.plan || { when: App.state.settings.autoUpdate === false ? 'ask' : 'scheduled', day: 'daily', h: 3, m: 0 };
    const days = [['sun', 'Sundays'], ['mon', 'Mondays'], ['tue', 'Tuesdays'], ['wed', 'Wednesdays'], ['thu', 'Thursdays'], ['fri', 'Fridays'], ['sat', 'Saturdays'], ['daily', 'Every day']];
    const clock = (h, m) => fmt.time(new Date(2000, 0, 1, h, m));
    const slot = `${(days.find(([k]) => k === p.day) || days[0])[1]} at ${clock(p.h, p.m)}`;
    const when = p.when === 'scheduled' ? `It installs ${slot.replace('Every day', 'every day')}, then GarysTV starts again.`
      : p.when === 'anytime' ? (u.busy ? 'It installs as soon as nothing is recording or about to.' : 'It installs in a few minutes.') : 'Choose Restart and update now when it suits you.';
    // The home server (u.server) has nothing to download first: its helper fetches the update as it installs.
    const now = !u.supported ? esc(u.reason || (App.state.status.platform === 'linux' ? 'This home server was set up before it could update itself. Run the installer once more (sudo ./install/install-linux.sh) to switch it on.' : 'Updates work in the installed app.'))
      : u.installing ? `Installing version <b>${esc(u.available)}</b>. GarysTV starts again by itself in a minute or two.`
        : u.ready ? `✨ Version <b>${esc(u.available)}</b> is ${u.server ? 'out' : 'downloaded'}. ${when}`
          : u.available ? `Downloading version <b>${esc(u.available)}</b>${u.progress != null ? ` (${u.progress}%)` : ''}...`
            : u.error ? `⚠️ Couldn't check: ${esc(u.error)}`
              : u.checkedAt ? `✅ This is the newest version (checked ${fmt.when(u.checkedAt)}).` : 'Checking soon...';
    pane.innerHTML = `<div class="box"><h3>${u.server ? 'Home server updates' : 'Updates'}</h3>
      <div>${u.server ? 'The home server' : 'This app'}: <b>${esc(u.current || App.state.status.version)}</b></div>
      <div>${now}</div>${u.lastProblem ? `<div class="s" style="color:var(--yellow)">⚠️ ${esc(u.lastProblem)}</div>` : ''}
      <div class="actions">${u.ready && !u.installing ? `<div class="btn nav primary" id="updNow" data-key="upd-now">${u.server ? 'Update the home server now' : 'Restart and update now'}</div>` : ''}${u.supported ? '<div class="btn nav" id="updCheck" data-key="upd-check">Check now</div>' : ''}</div>
      <div class="s" style="margin-top:.6rem">GarysTV always checks for updates every few hours and tells you here. Choose when they go in:</div>
      <div id="updRows" style="display:grid;gap:.5rem;margin:.5rem 0;max-width:40rem"></div>
      <div class="s">Updates come from GarysTV's page on GitHub. They never go in while something is recording, about to record, or someone is watching; it waits up to two hours after the time you pick, else tries again next time. Timers, recordings and settings are kept. ${u.server ? 'The TVs lose the picture for a minute while it restarts, then carry on; if the new version doesn\'t start, the one before is put back.' : 'The TVs aren\'t affected.'}</div></div>${server}`;
    const rows = $('#updRows', pane);
    const put = (patch) => api.put('/api/settings', { autoUpdate: true, ...patch }).then(() => toast('Saved'));
    const times = [];
    for (let h = 0; h < 24; h++) for (const m of [0, 30]) times.push({ value: `${String(h).padStart(2, '0')}:${m ? '30' : '00'}`, label: clock(h, m) });
    const whens = [{ value: 'scheduled', label: 'Automatically, at a set time' }, { value: 'anytime', label: 'Automatically, as soon as ready' }, { value: 'ask', label: 'Only when I say (just tell me)' }];
    const at = (vals, v) => Math.max(0, vals.findIndex((x) => x.value === v));
    const hm = `${String(p.h).padStart(2, '0')}:${String(p.m).padStart(2, '0')}`;
    const dayRow = optionRow('Day', days.map(([value, label]) => ({ value, label })), at(days.map(([value]) => ({ value })), p.day), (v) => put({ updateDay: v }));
    const timeRow = optionRow('Time', times, Math.max(0, times.findIndex((t) => t.value === hm)), (v) => put({ updateTime: v }));
    const show = (w) => { dayRow.style.display = timeRow.style.display = w === 'scheduled' ? '' : 'none'; };
    rows.append(optionRow('Install updates', whens, at(whens, p.when), (v) => { show(v); put({ updatePlan: v }); }), dayRow, timeRow);
    [...rows.children].forEach((el, i) => { el.dataset.key = `upd-row${i}`; });
    show(p.when);
    const again = () => { if (document.body.contains(pane)) this.windowsUpdates(pane, server); };
    const go = $('#updNow', pane);
    if (go) go.onclick = () => api.post('/api/app-update/install').then(() => { toast(u.server ? 'Updating. The home server starts again in a minute or two.' : 'Updating. GarysTV starts again by itself.', 6000); setTimeout(again, 1500); }).catch((e) => toast(e.message));
    const chk = $('#updCheck', pane);
    if (chk) chk.onclick = () => { toast('Checking...'); api.post('/api/app-update/check').then(again).catch((e) => toast(e.message)); };
  },

  // ---------- backup & restore ----------
  // Everything you set up, in one file: to move GarysTV to another computer, or keep a copy.
  backup(pane) {
    // A Samsung TV can't save or open files; the Android app can (it asks where with Android's file picker).
    const tv = !!window.GTV_SERVER && !(window.GTVAndroid && GTVAndroid.saveFile);
    pane.innerHTML = `<div class="box"><h3>Save a backup</h3>
        <div class="s">You choose where it goes. It has your providers, guide sources, channel choices (shown, pinned, your numbers, guide listings), favorites lists, timers and settings in one file. Recordings and the downloaded guide aren't in it.</div>
        <label class="check"><input type="checkbox" id="bkLogins" class="nav" data-key="bk-logins"> Include IPTV logins and the TMDb key (for a new computer; keep the file private)</label>
        <div class="actions"><div class="btn nav primary" id="bkSave" data-key="bk-save">Save a backup file...</div></div></div>
      <div class="box"><h3>Restore a backup</h3>
        <div class="s">Replaces this GarysTV's setup with the one in the file. Recordings stay. Providers are scanned again and your channel choices are put back as the channels arrive (a few minutes for a big list). Logins left out of the file are kept from this computer when it has the same provider; otherwise add them in Antenna & Providers.</div>
        <input type="file" id="bkFile" accept=".json,application/json" style="display:none">
        <div class="actions"><div class="btn nav" id="bkLoad" data-key="bk-load">Choose a backup file...</div></div></div>
      ${tv ? '<div class="s">On a TV, saving and choosing files may not work: use the GarysTV app on the PC, or a web browser on a computer pointed at this GarysTV.</div>' : ''}`;
    const logins = $('#bkLogins', pane);
    $('#bkSave', pane).onclick = async () => {
      try {
        const b = await api.get(`/api/backup?logins=${logins.checked ? 1 : 0}`);
        const name = `GarysTV-backup-${new Date().toISOString().slice(0, 10)}${b.logins ? '-with-logins' : ''}.json`;
        const saved = await saveFile(name, JSON.stringify(b, null, 1));
        if (saved) toast(`Saved ${saved.where}`, 6000);
      } catch (e) { toast(e.message); }
    };
    const file = $('#bkFile', pane);
    $('#bkLoad', pane).onclick = () => file.click();
    file.onchange = async () => {
      const f = file.files[0];
      file.value = '';
      if (!f) return;
      let b;
      try { b = JSON.parse(await f.text()); } catch (_) { toast("That file can't be read as a GarysTV backup."); return; }
      if (!b || b.garystv !== 'backup') { toast("That isn't a GarysTV backup file."); return; }
      const what = `<div class="s">Made ${b.madeAt ? esc(new Date(b.madeAt).toLocaleString()) : 'at an unknown time'}${b.version ? ` by GarysTV ${esc(b.version)}` : ''}.<br>
        ${(b.sources || []).length} providers (${esc((b.sources || []).map((x) => x.name).join(', '))}), ${(b.favlists || []).length} favorites lists, ${(b.rules || []).length} timers, choices for ${(b.channels || []).length} channels.
        ${b.logins ? '<br>It includes logins.' : '<br>No logins in it.'}<br><br>This replaces what's set up here now.</div>`;
      if (!await Modal.menu('Restore this backup?', what, [{ label: 'Restore', value: true, cls: 'danger' }, { label: 'Cancel', value: false }])) return;
      try {
        const r = await api.post('/api/backup', b);
        await App.loadAll();
        toast(r.needLogin.length ? `Restored. Add the login for ${r.needLogin.join(', ')} in Antenna & Providers.` : 'Restored. Channels and the guide are coming in now.', 8000);
        App.render();
      } catch (e) { toast(e.message); }
    };
  },

  // ---------- CTA ----------
  // Live Chicago 'L' arrivals from the Tapper Train Tracker. Lookup is made for the remote:
  // stations down the left (yours first), arrivals on the right. The full site (map, search)
  // is there too for a mouse or touch screen. Back (remote), Esc or the Back button returns.
  CTA_URL: 'https://trains.tapper.co/',
  CTA_LINES: { Red: ['Red', '#c60c30'], Blue: ['Blue', '#00a1de'], Brn: ['Brown', '#62361b'], G: ['Green', '#009b3a'], Org: ['Orange', '#f9461c'], P: ['Purple', '#522398'], Pink: ['Pink', '#e27ea6'], Y: ['Yellow', '#f9e300'] },
  cta(pane) {
    pane.innerHTML = `<div class="box"><h3>CTA</h3>
        <div class="s">Live Chicago 'L' train arrivals, from the Tapper Train Tracker.</div>
        <div class="actions"><div class="btn nav primary" id="ctaLookup" data-key="cta-lookup">🚆 Lookup</div>
          <div class="btn nav" id="ctaMap" data-key="cta-map">🗺 Full map (mouse or touch)</div></div>
        <div class="s" style="font-size:.85rem">Lookup: ↑↓ pick a station, its trains show on the right; OK on ★ keeps it at the top. It opens on your first ★ station, or Clark/Division. Back (or Esc) comes back here.</div></div>`;
    $('#ctaLookup', pane).onclick = () => this.ctaBoard();
    $('#ctaMap', pane).onclick = () => this.ctaOpen();
  },

  ctaStore(key, value) {
    try {
      if (value === undefined) return JSON.parse(localStorage.getItem(`gtv.cta.${key}`) || 'null');
      localStorage.setItem(`gtv.cta.${key}`, JSON.stringify(value));
    } catch (_) { /* private mode */ }
    return null;
  },

  ctaBoard() {
    const base = this.CTA_URL;
    return Modal.open((m, close) => {
      m.classList.add('modal-full');
      m.innerHTML = `<div class="full-bar"><div class="btn nav" id="ctaBack" data-key="cta-back">← Back to GarysTV</div>
          <div class="btn nav" id="ctaStar" data-key="cta-star">☆ Keep at the top</div>
          <span class="s">CTA train arrivals</span></div>
        <div class="cta-body">
          <div class="cta-side"><div class="field" style="margin:0"><input id="ctaF" class="nav" data-key="cta-f" placeholder="🔍 Find a station..." autocomplete="off" spellcheck="false"></div>
            <div class="list" id="ctaList"><div class="empty">Loading stations...</div></div></div>
          <div class="cta-main" id="ctaArr"><div class="empty">Pick a station.</div></div>
        </div>`;
      let stations = [];
      let current = null; // opens on your first ★ station, else Clark/Division
      let filter = '';
      let timer = null;
      const saved = () => this.ctaStore('saved') || [];
      const lineChip = (l) => { const [name, color] = this.CTA_LINES[l] || [l, '#666']; return `<span class="cta-line" style="background:${color}${l === 'Y' ? ';color:#111;text-shadow:none' : ''}">${esc(name)}</span>`; };
      const mins = (t) => (t.approaching || t.secondsAway < 60 ? 'Due' : `${Math.round(t.secondsAway / 60)} min`);
      const star = () => { $('#ctaStar', m).textContent = saved().includes(current) ? '★ Kept at the top (OK to remove)' : '☆ Keep at the top'; };

      const showArrivals = async (id) => {
        if (!id) return;
        current = id;
        star();
        const st = stations.find((s) => s.id === id);
        const box = $('#ctaArr', m);
        if (!box) return;
        try {
          const r = await fetch(`${base}api/arrivals?station=${encodeURIComponent(id)}`, { cache: 'no-store' });
          const d = await r.json();
          if (!r.ok) throw new Error(d.error || `error ${r.status}`);
          if (current !== id || !document.body.contains(box)) return; // moved on meanwhile
          const groups = new Map();
          for (const t of d.trains || []) { if (!groups.has(t.platform)) groups.set(t.platform, []); groups.get(t.platform).push(t); }
          box.innerHTML = `<h2>${esc(d.station || (st && st.name) || '')} ${st ? st.lines.map(lineChip).join(' ') : ''}</h2>
            <div class="s">Updated ${esc(new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }))} · refreshes every 30 seconds</div>
            ${groups.size ? [...groups].map(([plat, list]) => `<div class="cta-plat"><h3>${esc(plat)}</h3>${list.slice(0, 6).map((t) => `
              <div class="cta-row">${lineChip(t.line)}<span class="cta-dest">${esc(t.destination)}</span>
                <span class="cta-min${mins(t) === 'Due' ? ' due' : ''}">${mins(t)}</span>${t.delayed ? '<span class="tag">Delayed</span>' : t.scheduled ? '<span class="tag">Scheduled</span>' : ''}</div>`).join('')}</div>`).join('')
              : '<div class="empty">No trains predicted right now.</div>'}`;
        } catch (e) {
          if (current === id && document.body.contains(box)) box.innerHTML = `<div class="empty">Couldn't get arrivals: ${esc(e.message)}</div>`;
        }
      };

      const paintList = () => {
        const keep = saved();
        const f = filter.toLowerCase();
        const list = stations.filter((s) => !f || s.name.toLowerCase().includes(f))
          .sort((a, b) => (keep.includes(b.id) - keep.includes(a.id)) || a.name.localeCompare(b.name));
        $('#ctaList', m).innerHTML = list.map((s) => `<div class="item nav${s.id === current ? ' picked' : ''}" data-st="${esc(s.id)}" data-key="cta-st-${esc(s.id)}">
          <div class="main"><div class="t">${keep.includes(s.id) ? '★ ' : ''}${esc(s.name.replace(/\s*\(.*\)$/, ''))}</div><div class="s">${s.lines.map(lineChip).join(' ')}</div></div></div>`).join('') || '<div class="empty">No station by that name.</div>';
        // Just moving onto a station shows its trains (after a moment, so scrolling past is quick).
        let wait;
        $$('[data-st]', m).forEach((el) => {
          el._onFocus = () => { clearTimeout(wait); wait = setTimeout(() => showArrivals(el.dataset.st), 400); };
          el.onclick = () => showArrivals(el.dataset.st);
        });
      };

      const fin = $('#ctaF', m);
      fin.onclick = () => fin.focus(); // OK brings up the keyboard
      fin.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown' || e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); fin.blur(); Nav.focus($('#ctaList .nav', m)); }
      });
      let ft;
      fin.oninput = () => { clearTimeout(ft); ft = setTimeout(() => { filter = fin.value.trim(); paintList(); }, 200); };

      $('#ctaBack', m).onclick = () => close();
      $('#ctaStar', m).onclick = () => {
        if (!current) return;
        const keep = saved();
        this.ctaStore('saved', keep.includes(current) ? keep.filter((x) => x !== current) : [...keep, current]);
        star();
        paintList();
      };

      fetch(`${base}api/stations`, { cache: 'no-store' }).then((r) => r.json()).then((list) => {
        if (!document.body.contains(m)) return;
        stations = Array.isArray(list) ? list : [];
        const first = saved().find((id) => stations.some((s) => s.id === id));
        current = first || (stations.find((s) => /^clark\/division/i.test(s.name)) || stations[0] || {}).id;
        paintList();
        const here = $(`[data-st="${current}"]`, m);
        if (here) Nav.focus(here);
        showArrivals(current);
      }).catch((e) => { $('#ctaList', m).innerHTML = `<div class="empty">Couldn't reach the train tracker: ${esc(e.message)}</div>`; });

      // Fresh times every 30 seconds while this is open.
      timer = setInterval(() => { if (!document.body.contains(m)) { clearInterval(timer); return; } showArrivals(current); }, 30000);
    });
  },

  ctaOpen() {
    return Modal.open((m, close) => {
      m.classList.add('modal-full');
      m.innerHTML = `<div class="full-bar"><div class="btn nav" id="ctaBack" data-key="cta-back">← Back to GarysTV</div>
          <span class="s">CTA train arrivals</span></div>
        <iframe class="full-frame nav" data-key="cta-page" src="${esc(this.CTA_URL)}" title="CTA train arrivals" allow="geolocation"></iframe>`;
      $('#ctaBack', m).onclick = () => close();
      // The Back button has the highlight first, so Back/Esc work straight away. ↓ (or a click)
      // moves into the train page to use it; the remote's Back still comes back to GarysTV on the
      // Fire TV (the app hands Back to GarysTV itself), and the Back button stays at the top.
      const frame = $('iframe', m);
      frame._onFocus = () => frame.focus();
    });
  },

  // ---------- status ----------
  // Settings > Status > Playback health (core/diagnostics.js): right now, then each recent viewing.
  async health() {
    let d;
    try { d = await api.get('/api/diag'); } catch (e) { const el = $('#health'); if (el) el.textContent = `Not available: ${e.message}`; return; }
    const el = $('#health');
    if (!el) return;
    const icon = { ok: '✅', minor: '⚠️', problem: '❌' };
    const when = (t) => new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const mins = (a, b) => { const s = Math.round((b - a) / 1000); return s < 60 ? `${s}s` : `${Math.round(s / 60)} min`; };
    const lines = [`${d.host}: processor ${d.cpu}% busy (${d.cores} cores)`];
    for (const l of d.live) {
      const pace = l.keepingUp == null ? 'starting' : l.keepingUp >= 0.9 ? 'keeping up' : `FALLING BEHIND (${Math.round(l.keepingUp * 100)}% of real time)`;
      lines.push(`  Live buffer ${l.name}: ${pace}, ${l.transcoding ? `converting with ${l.encoder}` : 'passed straight through'}, ${l.dropsLastHour} source drop${l.dropsLastHour === 1 ? '' : 's'} in the last hour`);
    }
    for (const w of d.watching) lines.push(`  Watching now on ${w.device}: ${w.name} · ${icon[w.level]} ${w.headline}`);
    lines.push('');
    if (!d.recent.length) lines.push('No viewings checked yet. Watch something for a minute and look again.');
    for (const r of d.recent) {
      lines.push(`${icon[r.level]} ${when(r.started)}  ${r.device}${r.ip ? ` (${r.ip})` : ''}  ·  ${r.name}  ·  ${mins(r.started, r.ended)}`);
      lines.push(`   ${r.headline}${r.detail ? `. ${r.detail}` : ''}`);
      for (const e of r.evidence) lines.push(`     - ${e}`);
    }
    el.textContent = lines.join('\n');
  },

  // Settings > Status > Restart: the server stops and starts again (POST /api/restart), then this
  // screen waits for it to answer again and reloads, so the TV is back on a fresh connection.
  async restartServer() {
    const st = App.state.status;
    const rec = st.recordingNow || 0;
    const name = MANAGING ? MANAGING.name : st.name || 'GarysTV';
    if (!(await Modal.confirm(`Restart ${name}?`, `GarysTV on ${name} stops and starts again, which takes about half a minute. Anyone watching loses the picture until it's back.${rec ? ` ${rec} recording${rec === 1 ? '' : 's'} in progress will stop.` : ''}`, 'Restart'))) return;
    try { await api.post('/api/restart', { force: true }); } catch (e) { toast(e.message, 6000); return; }
    toast(`Restarting ${name}. This screen comes back by itself.`, 10000);
    const ping = () => fetch(server('/api/ping'), { cache: 'no-store' }).then((r) => r.ok && r.json()).then((p) => !!(p && p.app)).catch(() => false);
    const started = Date.now();
    let wentDown = false;
    const tick = async () => {
      const up = await ping();
      if (!up) wentDown = true;
      // Back once it has gone away and answers again (or still answering after 20s: it restarted in between checks).
      if (up && (wentDown || Date.now() - started > 20000)) { location.reload(); return; }
      if (Date.now() - started > 180000) { toast(`${name} hasn't come back after 3 minutes. Check the computer it runs on.`, 10000); return; }
      setTimeout(tick, 2000);
    };
    setTimeout(tick, 1500);
  },

  status(pane) {
    const st = App.state.status;
    const here = window.GTV_SERVER ? `<div class="box"><h3>Connected to</h3><div id="whichPc">${esc(window.GTV_SERVER.replace(/^https?:\/\//, ''))}</div>
      <div class="s">If your channels or movies are missing, this TV may be on a different GarysTV (the PC instead of the home server).</div>
      <span class="btn nav" id="switchPc" data-key="switch">Connect to a different GarysTV</span>
      <span class="btn nav" id="restartPc" data-key="restart">Restart ${MANAGING ? `GarysTV at ${esc(MANAGING.name)}` : 'the GarysTV server'}</span>
      <div class="s">Restart it when channels won't start or playback is stuck. Everyone watching loses the picture for about half a minute.</div></div>`
      : `<div class="box"><h3>Restart</h3><span class="btn nav" id="restartPc" data-key="restart">Restart GarysTV${MANAGING ? ` at ${esc(MANAGING.name)}` : ''}</span>
      <div class="s">When channels won't start or playback is stuck. The TVs lose the picture for about half a minute.</div></div>`;
    const tools = st.tools || {};
    const where = window.GTV_SERVER ? ' on the computer running GarysTV' : '';
    // An Install button (Windows: winget), what's happening, or how to get it on the home server.
    const tool = (name) => {
      const t = tools[name] || {};
      if (t.busy) return '<br><span class="s">Installing... (VLC asks for permission on the PC)</span>';
      const err = t.error ? `<br><span class="s" style="color:var(--yellow)">${esc(t.error)}</span>` : '';
      if (tools.canInstall) return `${err}<br><span class="btn nav" data-install="${name}" data-key="inst-${name}">Install ${name === 'vlc' ? 'VLC' : 'ffmpeg'}</span>`;
      return st.platform === 'linux' ? `<br><span class="s">On the home server: sudo apt install ${name}</span>` : err;
    };
    pane.innerHTML = `
      <div class="box"><h3>Helpers</h3>
        <div>${st.ffmpeg ? `✅ ffmpeg found: <span class="s">${esc(st.ffmpeg)}</span>` : `⚠️ ffmpeg not found${where}. The built-in player and some IPTV recordings need it. Antenna recording works without it.${tool('ffmpeg')}`}</div>
        <div>${st.vlc ? `✅ VLC found: <span class="s">${esc(st.vlc)}</span>` : st.platform === 'linux' ? 'VLC: not needed on the home server.' : `VLC not found${where} (a backup player).${tool('vlc')}`}</div>
        ${window.GTVAndroid ? `<div>${GTVAndroid.hasVlc && GTVAndroid.hasVlc() ? '✅ The VLC app is on this TV, for when the built-in player has trouble.' : 'The VLC app is not on this TV. It is a backup player: get it from the app store, or choose Play in VLC (hold OK while watching) to be taken there.'}</div>` : ''}
        <div>💾 ${st.diskFree != null ? `${fmt.size(st.diskFree)} free in the recordings folder` : 'Disk space unknown'}</div>
        <div>⏺ ${st.recordingNow} recording right now</div></div>
      ${(st.plans || []).length ? `<div class="box"><h3>Plans in use right now</h3>${st.plans.map((p) => `<div><b>${esc(p.name)}</b> <span class="s">${p.using.length} of ${p.capacity}${p.refused ? ' · login refused by the provider just now (in use elsewhere?), other logins go first' : ''}</span>${p.using.length ? `: ${esc(p.using.join(', '))}` : ''}</div>`).join('')}
        <div class="s">Watching and recording each use one stream of a plan. When a plan is full, GarysTV uses the same channel on another plan.</div></div>` : ''}
      ${here}<div class="box"><h3>Playback health</h3><div class="s">Why live TV stuttered: the channel's own stream, the GarysTV computer, the network to the TV, or GarysTV itself. Move down onto it, then ↑↓ scroll.</div><pre class="log nav" data-key="status-health" id="health">Loading...</pre></div>
      <div class="box"><h3>Activity log</h3><div class="s">Move down onto the log, then ↑↓ scroll it.</div><pre class="log nav" data-key="status-log">${esc(st.log.join('\n')) || 'Nothing yet.'}</pre></div>`;
    this.health();
    $('#restartPc', pane).onclick = () => this.restartServer();
    if (here) {
      $('#switchPc', pane).onclick = () => window.GTV_SWITCH();
      api.get('/api/ping').then((p) => { const el = $('#whichPc'); if (el) el.innerHTML = `<b>${esc(p.name)}</b> at ${esc(window.GTV_SERVER.replace(/^https?:\/\//, ''))} · ${st.platform === 'linux' ? 'home server' : 'Windows PC'}`; }).catch(() => {});
    }
    $$('[data-install]', pane).forEach((el) => {
      el.onclick = async () => {
        try { await api.post(`/api/tools/${el.dataset.install}/install`); toast('Installing. This screen updates when it is done.', 5000); } catch (e) { toast(e.message); }
      };
    });
  },
};

// Lowest channel number first (5.1 before 12), then by name.
function byNumber(a, b) { return (parseFloat(a.number) || 1e9) - (parseFloat(b.number) || 1e9) || byName(a, b); }
// Names with numbers in order: PPV 2 before PPV 10.
function byName(a, b) { return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }); }

// What this TV opens to: { open: home | guide | live, list: last | "" (all) | * (all favorites) | a list's id }.
function startChoice() {
  let s = {};
  try { s = JSON.parse(localStorage.getItem('gtv.start') || '{}') || {}; } catch (_) { /* private mode */ }
  return { open: ['home', 'guide', 'live'].includes(s.open) ? s.open : 'home', list: typeof s.list === 'string' ? s.list : 'last' };
}
