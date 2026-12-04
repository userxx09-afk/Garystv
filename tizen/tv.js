// TV side of GarysTV (Samsung/Tizen and Fire TV). Loaded before the shared screens.
//  1. Finds the GarysTV PC or home server on the home network (or asks for its address)
//     and sets window.GTV_SERVER; the screens wait on window.GTV_READY before starting.
//  2. Turns the TV remote's buttons into the keys the screens already understand.
//     The Fire TV app (firetv/) passes its remote buttons in as Samsung codes via GTV_REMOTE.
/* global tizen, GTVAndroid, Player, setHints:writable */
(function () {
  const PORT = 5480;
  const SAVED = 'gtv.server';
  const SAVED_NAME = 'gtv.server.name'; // the server's computer name, to find it again if its address changes
  const isTizen = typeof tizen !== 'undefined';
  const isAndroid = typeof GTVAndroid !== 'undefined';
  // Vega Fire TV (the newer Linux sticks): the page runs in the Vega app's WebView (vega/).
  const isVega = !isAndroid && typeof window.ReactNativeWebView !== 'undefined';
  const fireRemote = isAndroid || isVega; // the same Fire TV remote either way
  let resolveReady;
  window.GTV_READY = new Promise((r) => { resolveReady = r; });
  window.GTV_EXIT = () => {
    try {
      if (isAndroid) GTVAndroid.exit();
      else if (isVega) window.ReactNativeWebView.postMessage('exit');
      else tizen.application.getCurrentApplication().exit();
    } catch (_) { /* not on a TV */ }
  };

  // Vega: the app hands over what it kept (the last server) and the stick's IP (vega/App.tsx).
  const vega = () => (isVega && window.GTV_VEGA) || {};
  const store = {
    get() {
      let v = null;
      try { v = localStorage.getItem(SAVED); } catch (_) { /* no page storage */ }
      return v || vega().server || null;
    },
    set(v) {
      try { localStorage.setItem(SAVED, v); } catch (_) { /* private mode */ }
      // Vega: the page's storage may not last, so the app keeps it too.
      if (isVega) { try { window.GTV_VEGA = { ...vega(), server: v }; window.ReactNativeWebView.postMessage(`save:${v}`); } catch (_) { /* old app */ } }
    },
    name() {
      let v = null;
      try { v = localStorage.getItem(SAVED_NAME); } catch (_) { /* no page storage */ }
      return v || vega().name || null;
    },
    setName(v) {
      try { localStorage.setItem(SAVED_NAME, v || ''); } catch (_) { /* private mode */ }
      if (isVega) { try { window.GTV_VEGA = { ...vega(), name: v || '' }; window.ReactNativeWebView.postMessage(`savename:${v || ''}`); } catch (_) { /* old app */ } }
    },
  };
  const bare = (base) => String(base || '').replace(/^https?:\/\//, '').replace(`:${PORT}`, '');
  const sameName = (a, b) => !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase();

  // ---------- remote buttons ----------
  const REGISTER = ['ColorF0Red', 'ColorF1Green', 'ColorF2Yellow', 'ColorF3Blue', 'ChannelUp', 'ChannelDown',
    'MediaPlayPause', 'MediaPlay', 'MediaPause', 'MediaStop', 'MediaFastForward', 'MediaRewind', 'Info', 'Guide', 'Tools', 'PreviousChannel', 'Caption',
    '0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];
  if (isTizen) {
    try { tizen.tvinputdevice.registerKeyBatch(REGISTER); } catch (_) {
      REGISTER.forEach((k) => { try { tizen.tvinputdevice.registerKey(k); } catch (__) { /* key not on this model */ } });
    }
  }

  const watching = () => typeof Player !== 'undefined' && Player.mode === 'full';
  // keyCode -> key the screens understand (a function picks by what's on screen)
  const KEYS = {
    10009: 'Escape', // Back
    13: 'Enter', 37: 'ArrowLeft', 38: 'ArrowUp', 39: 'ArrowRight', 40: 'ArrowDown',
    403: 'r', // red: record
    404: 'd', // green: My Recordings
    405: 't', // yellow: Timers
    406: 's', // blue: Search
    458: 'g', // Guide
    457: 'i', // Info
    10135: 'm', // Tools: favorites in the Guide
    10252: ' ', 415: ' ', 19: ' ', // play/pause
    413: 'Escape', // stop
    417: () => (watching() ? 'ArrowRight' : ']'), // fast-forward: skip 30s, or next day in the guide
    412: () => (watching() ? 'ArrowLeft' : '['), // rewind: back 10s, or previous day
    427: () => (watching() ? 'ChannelUp' : 'PageUp'), // CH ▲
    428: () => (watching() ? 'ChannelDown' : 'PageDown'), // CH ▼
    10221: 'Caption', // CC (Samsung); Fire TV / Android CAPTIONS is sent as this too
    10190: 'PreviousChannel', // PRE-CH (Samsung); Fire TV / Android LAST CHANNEL is sent as this too
    // Vega Fire TV remote (its WebView's own codes)
    27: 'Escape', // Back
    179: ' ', // play/pause
    228: () => (watching() ? 'ArrowRight' : ']'), // fast-forward
    227: () => (watching() ? 'ArrowLeft' : '['), // rewind
  };
  for (let d = 0; d <= 9; d++) KEYS[48 + d] = String(d);
  // Fire TV: OK held down (the Android side tells a hold from a press): the menu for wherever you are.
  KEYS[10001] = 'ContextMenu';

  const send = (key) => (document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));

  // Samsung and Vega: OK held down (the menu for wherever you are); letting go first is a press.
  // The remote repeats the key while it's held, so a repeat means a hold. Vega also tells by time:
  // still down after HOLD_MS (once this TV has shown it sends key-ups) is a hold. Without either
  // (an old TV that sends no key-up) it counts as a press after a moment. A text box gets OK
  // straight away, for its keyboard. (The Fire OS app tells a hold from a press itself: 10001.)
  const holdKeys = isTizen || isVega;
  const HOLD_MS = isVega ? 650 : 1500;
  const UPS = 'gtv.okKeyUp';
  let sawKeyUp = false;
  try { sawKeyUp = localStorage.getItem(UPS) === '1'; } catch (_) { /* no page storage */ }
  const hold = { timer: null, held: false, waiting: false };
  const menuNow = () => { hold.held = true; clearTimeout(hold.timer); send('ContextMenu'); };
  function okHold(e) {
    if (!holdKeys || e.gtvRemote || !(e.keyCode === 13 || e.key === 'Enter') || connect.open) return false;
    const a = document.activeElement;
    if (a && ['INPUT', 'SELECT', 'TEXTAREA'].includes(a.tagName)) return false;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.type === 'keyup') {
      if (!sawKeyUp) { sawKeyUp = true; try { localStorage.setItem(UPS, '1'); } catch (_) { /* private mode */ } }
      clearTimeout(hold.timer);
      if (hold.waiting && !hold.held) send('Enter');
      hold.waiting = false;
    } else if (!hold.waiting) {
      Object.assign(hold, { waiting: true, held: false });
      if (e.repeat) { menuNow(); return true; } // already held when the page started listening
      hold.timer = setTimeout(() => {
        if (!hold.waiting || hold.held) return;
        if (sawKeyUp) menuNow(); // still down: a hold (its key-up then does nothing)
        else { hold.waiting = false; send('Enter'); }
      }, HOLD_MS);
    } else if (!hold.held) {
      menuNow();
    }
    return true;
  }
  window.addEventListener('keyup', okHold, true);

  // Vega: hold ← to go to the top of the list (app.js does it from key repeats; the Vega WebView
  // may not repeat a held key, so here it's ← still down after a moment). Not while watching (← rewinds).
  const left = { timer: null };
  if (isVega) {
    window.addEventListener('keydown', (e) => {
      if (e.keyCode !== 37 || e.repeat || connect.open || watching()) return;
      const a = document.activeElement;
      if (a && ['INPUT', 'SELECT', 'TEXTAREA'].includes(a.tagName)) return;
      clearTimeout(left.timer);
      left.timer = sawKeyUp ? setTimeout(() => { if (typeof App !== 'undefined' && App.toTop) App.toTop(); }, 700) : null;
    }, true);
    window.addEventListener('keyup', (e) => {
      if (e.keyCode !== 37) return;
      clearTimeout(left.timer);
      if (!sawKeyUp) { sawKeyUp = true; try { localStorage.setItem(UPS, '1'); } catch (_) { /* private mode */ } }
    }, true);
  }

  function onRemote(e) {
    if (!e.isTrusted && !e.gtvRemote) return; // our own re-sent key (gtvRemote: a simulated remote press, for testing)
    if (connect.open) {
      e.stopImmediatePropagation(); // the screens aren't running yet
      if (connect.onKey(e)) e.preventDefault();
      return;
    }
    if (okHold(e)) return;
    let key = KEYS[e.keyCode];
    if (typeof key === 'function') key = key();
    if (!key || key === e.key) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (key === 'ChannelUp' || key === 'ChannelDown') { Player.surf(key === 'ChannelUp' ? 1 : -1); return; }
    send(key);
  }
  window.addEventListener('keydown', onRemote, true);
  // Fire TV: buttons the Android side catches (Back, ≡, play/pause, rewind...), as Samsung codes.
  window.GTV_REMOTE = (keyCode) => onRemote({ keyCode, key: '', gtvRemote: true, preventDefault() {}, stopImmediatePropagation() {} });

  // Show remote buttons in the hint bar instead of keyboard keys.
  const HINT = fireRemote
    // Fire TV remotes: no colored or guide buttons (Home has My Recordings, Timers, Search and the Guide); ≡ records.
    ? { R: ['≡'], M: ['HOLD OK', '', 'Menu'], D: null, T: null, S: null, G: null, Esc: ['BACK'], 'PgUp/PgDn': ['CH ▲▼'], '[ ]': ['⏪ ⏩'], Tab: null, Del: null, Type: ['OK', '', 'Type'] }
    : { R: ['●', 'k-red'], D: ['●', 'k-green'], T: ['●', 'k-yellow'], S: ['●', 'k-blue'], G: ['GUIDE'], M: ['TOOLS'], Esc: ['BACK'],
      'PgUp/PgDn': ['CH ▲▼'], '[ ]': ['⏪ ⏩'], Tab: null, Del: null, Type: ['OK', '', 'Type'] };
  function tvHints(list) {
    return list.flatMap(([k, label, cls]) => {
      if (!(k in HINT)) return [[k, label, cls]];
      if (!HINT[k]) return [];
      const [nk, ncls, nlabel] = HINT[k];
      return [[nk, nlabel || label, ncls || cls, k]]; // k: what a click on the hint presses
    });
  }

  // ---------- finding the GarysTV server ----------
  async function ping(base, ms = 1500) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), ms);
    try {
      const res = await fetch(`${base}/api/ping`, { signal: ac.signal, cache: 'no-store' });
      const j = await res.json();
      return j && j.app === 'GarysTV' ? { base, name: j.name, server: j.platform === 'linux', addresses: j.addresses || [] } : null;
    } catch (_) {
      return null;
    } finally {
      clearTimeout(t);
    }
  }

  const toInt = (ip) => ip.split('.').reduce((n, o) => n * 256 + +o, 0);
  const toIp = (n) => [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join('.');
  const maskBits = (mask) => (/^\d+\.\d+\.\d+\.\d+$/.test(mask || '') ? toInt(mask).toString(2).replace(/0+$/, '').length : 24);

  // -> { ip, bits } (bits: the network's size, e.g. 24 for 255.255.255.0), or null.
  function myAddress() {
    return new Promise((resolve) => {
      if (isAndroid) {
        try {
          const [ip, bits] = String(GTVAndroid.ipAddress() || '').split('/'); // "192.168.5.40/22"
          return resolve(ip ? { ip, bits: +bits || 24 } : null);
        } catch (_) { return resolve(null); }
      }
      if (isVega) {
        // The app tells us the stick's address. If it couldn't, search next to the last server
        // (same home network, e.g. after the server got a new address from the router).
        const ip = vega().ip || (store.get() || '').replace(/^https?:\/\//, '').replace(/:\d+$/, '');
        return resolve(/^\d+\.\d+\.\d+\.\d+$/.test(ip) && ip !== '0.0.0.0' ? { ip, bits: 24 } : null);
      }
      if (!isTizen) {
        // Testing in a normal browser: use the address this page came from.
        const h = location.hostname;
        return resolve(/^\d+\.\d+\.\d+\.\d+$/.test(h) ? { ip: h, bits: 24 } : null);
      }
      const tryProp = (props) => {
        if (!props.length) return resolve(null);
        try {
          tizen.systeminfo.getPropertyValue(props[0], (n) => (n && n.ipAddress ? resolve({ ip: n.ipAddress, bits: maskBits(n.subnetMask) }) : tryProp(props.slice(1))), () => tryProp(props.slice(1)));
        } catch (_) { tryProp(props.slice(1)); }
      };
      tryProp(['ETHERNET_NETWORK', 'WIFI_NETWORK']);
    });
  }

  // Fire TV: the Android side checks which addresses have the GarysTV port open (quick, many at
  // once), then only those are asked. A web page asking hundreds of empty addresses at once is slow
  // enough that the real answer can miss its time limit.
  let scanned = null;
  window.GTV_SCANNED = (open) => { if (scanned) scanned(open); };
  const openOnAndroid = (hosts) => new Promise((resolve) => { scanned = resolve; GTVAndroid.scan(hosts.join(','), PORT); });

  async function probe(hosts, onFound) {
    const found = [];
    const ask = isAndroid && GTVAndroid.scan ? await openOnAndroid(hosts) : hosts;
    let next = 0;
    await Promise.all(Array.from({ length: 32 }, async () => {
      while (next < ask.length) {
        const hit = await ping(`http://${ask[next++]}:${PORT}`, 2500);
        if (hit) { found.push(hit); onFound(hit); }
      }
    }));
    return found;
  }

  // Ask the addresses on the TV's network whether they're running GarysTV. Home networks are
  // usually x.x.x.1-254, but some routers hand out a bigger one (a /22 is four of those), so look
  // next to the TV first, then the rest of the network (up to a /22; wider would take too long).
  async function scan(onFound) {
    const me = await myAddress();
    if (!me) return [];
    if (me.ip.startsWith('127.')) return probe(['127.0.0.1'], onFound);
    const size = 2 ** (32 - Math.max(22, Math.min(30, me.bits)));
    const start = Math.floor(toInt(me.ip) / size) * size;
    const near = Math.floor(toInt(me.ip) / 256) * 256;
    const inNet = (n) => n > start && n < start + size - 1; // not the network or broadcast address
    const first = Array.from({ length: 256 }, (_, i) => near + i).filter(inNet);
    const rest = Array.from({ length: size }, (_, i) => start + i).filter((n) => inNet(n) && (n < near || n >= near + 256));
    const found = await probe(first.map(toIp), onFound);
    return found.length || !rest.length ? found : probe(rest.map(toIp), onFound);
  }

  // The saved server stopped answering (the router gave it a new address): find it again by its
  // computer name. First by name (the router or the PC itself may answer for it), then by
  // asking around the home network. -> the ping answer, with base set to its IP address, or null.
  async function refind(name, { search = true } = {}) {
    if (!name) return null;
    const asked = [`http://${name}:${PORT}`];
    if (!/\./.test(name)) asked.push(`http://${name.toLowerCase()}.local:${PORT}`);
    const byName = (await Promise.all(asked.map((b) => ping(b, 3000)))).find((h) => h && sameName(h.name, name));
    if (byName) {
      // Keep its IP address (quicker next time); the name is the fallback.
      for (const ip of byName.addresses) {
        const hit = await ping(`http://${ip}:${PORT}`, 2000);
        if (hit && sameName(hit.name, name)) return hit;
      }
      return byName;
    }
    if (!search) return null;
    return (await scan(() => {})).find((h) => sameName(h.name, name)) || null;
  }

  function normalize(addr) {
    let a = String(addr || '').trim().replace(/\/+$/, '');
    if (!a) return null;
    if (!/^https?:\/\//.test(a)) a = `http://${a}`;
    if (!/:\d+$/.test(a.replace(/^https?:\/\//, ''))) a += `:${PORT}`;
    return a;
  }

  // ---------- connect screen ----------
  const connect = {
    open: false, el: null, found: [], focus: 0,
    taps: [], toSettings: false, // three quick OKs (or taps) on the logo: open Settings once connected

    show(message) {
      this.open = true;
      this.found = [];
      const saved = store.get();
      this.el = document.createElement('div');
      this.el.id = 'connect';
      this.el.innerHTML = `
        <div class="cx">
          <button class="cx-f cx-logo-btn" id="cxLogo" aria-label="GarysTV"><img src="logo.jpg" alt="" class="cx-logo"></button>
          <h1>Garys<span>TV</span></h1>
          <p class="cx-msg">${message || 'Looking for GarysTV on your home network...'}</p>
          <div class="cx-list" id="cxList"></div>
          <div class="cx-row">
            <input id="cxAddr" class="cx-f" placeholder="GarysTV address, e.g. 192.168.1.20" value="${saved ? saved.replace(/^https?:\/\//, '').replace(`:${PORT}`, '') : ''}">
            <button class="cx-f" id="cxGo">Connect</button>
          </div>
          <button class="cx-f" id="cxScan">Search again</button>
          <p class="cx-help">Make sure the computer running GarysTV (the home server or the PC) is on, and on the same home network as this TV. On a Windows PC, when Windows asks whether GarysTV may use the network, choose <b>Allow</b>. The address is shown in GarysTV &gt; Settings &gt; Recording.</p>
        </div>`;
      document.body.appendChild(this.el);
      this.el.querySelector('#cxGo').onclick = () => this.tryAddress(this.el.querySelector('#cxAddr').value);
      this.el.querySelector('#cxScan').onclick = () => this.search();
      this.el.querySelector('#cxLogo').onclick = () => this.logoTap();
      this.setFocus(1);
      this.search();
    },

    fields() { return [...this.el.querySelectorAll('.cx-f')]; },
    setFocus(i) {
      const f = this.fields();
      this.focus = Math.max(0, Math.min(f.length - 1, i));
      f.forEach((el, n) => el.classList.toggle('focus', n === this.focus));
      f[this.focus].focus();
    },

    // Returns true when it handled the key; otherwise the key types into the address box.
    onKey(e) {
      let k = KEYS[e.keyCode] || e.key;
      if (typeof k === 'function') k = '';
      const f = this.fields();
      const typing = document.activeElement && document.activeElement.tagName === 'INPUT';
      // ←→ only to a button level with this one (the address box's Connect), never on to the
      // line below or above (→ used to act like ↓ here).
      const level = (i) => { const a = f[this.focus].getBoundingClientRect(), b = f[i] && f[i].getBoundingClientRect(); return b && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 4; };
      if (k === 'ArrowDown') this.setFocus(this.focus + 1);
      else if (k === 'ArrowUp') this.setFocus(this.focus - 1);
      else if (k === 'ArrowRight' && !typing) { if (level(this.focus + 1)) this.setFocus(this.focus + 1); }
      else if (k === 'ArrowLeft' && !typing) { if (level(this.focus - 1)) this.setFocus(this.focus - 1); }
      else if (k === 'Enter') { if (f[this.focus].tagName === 'INPUT') this.tryAddress(f[this.focus].value); else f[this.focus].click(); }
      else if (k === 'Escape' && e.keyCode === 10009 && typing && document.activeElement.value) document.activeElement.value = document.activeElement.value.slice(0, -1); // remote Back deletes a character
      else if (k === 'Escape') window.GTV_EXIT();
      else return false;
      return true;
    },

    async search() {
      const msg = this.el.querySelector('.cx-msg');
      const list = this.el.querySelector('#cxList');
      msg.textContent = 'Looking for GarysTV on your home network...';
      list.innerHTML = '';
      this.found = [];
      const want = store.name();
      let picked = false;
      const found = await scan((hit) => {
        if (this.found.some((f) => f.base === hit.base)) return;
        this.found.push(hit);
        const b = document.createElement('button');
        b.className = 'cx-f cx-pc';
        b.innerHTML = `<b>${hit.name.replace(/[<>&]/g, '')}</b><small>${hit.server ? 'Home server (always on)' : 'Windows PC'} · ${hit.base.replace(/^https?:\/\//, '')}</small>`;
        b.onclick = () => this.done(hit.base);
        if (hit.server) list.prepend(b); else list.appendChild(b); // the always-on server first
        if (this.found.length === 1) this.setFocus(1);
        // The one this TV was on before, at its new address: no need to ask.
        if (!picked && this.open && sameName(hit.name, want)) { picked = true; msg.textContent = `Found ${hit.name}. Connecting...`; this.done(hit.base, hit.name); }
      });
      if (!this.open || picked) return;
      if (found.length === 1) { msg.textContent = `Found ${found[0].name}. Connecting...`; return this.done(found[0].base, found[0].name); } // the usual home: one PC, no question to ask
      msg.textContent = found.length ? 'Pick your GarysTV:' : "GarysTV wasn't found. Type its address below, or check the steps at the bottom.";
      if (!found.length) this.setFocus(1);
    },

    // Three OKs on the logo within 2 seconds: go to Settings. Connects to the GarysTV shown first in
    // the list (else the saved or typed address) and opens on Settings. If none is found yet, Settings
    // opens as soon as one is.
    logoTap() {
      const now = Date.now();
      this.taps = this.taps.filter((t) => now - t < 2000).concat(now);
      if (this.taps.length < 3) return;
      this.taps = [];
      this.toSettings = true;
      const msg = this.el.querySelector('.cx-msg');
      const first = this.el.querySelector('.cx-pc');
      if (first) { msg.textContent = 'Opening Settings...'; return first.click(); }
      const typed = this.el.querySelector('#cxAddr').value.trim();
      if (typed) return this.tryAddress(typed);
      msg.textContent = "Settings will open as soon as GarysTV is found. Pick it below or type its address.";
    },

    async tryAddress(value) {
      const base = normalize(value);
      if (!base) return;
      const msg = this.el.querySelector('.cx-msg');
      msg.textContent = `Connecting to ${base.replace(/^https?:\/\//, '')}...`;
      const hit = await ping(base, 4000);
      if (hit) this.done(hit.base, hit.name);
      else msg.textContent = `Couldn't reach GarysTV at ${base.replace(/^https?:\/\//, '')}. Check the address and that GarysTV is running.`;
    },

    done(base, name) {
      if (this.toSettings) history.replaceState(history.state, '', '#settings'); // app.js opens the screen named here
      store.set(base);
      if (name) store.setName(name);
      this.open = false;
      this.el.remove();
      start(base, name);
    },
  };

  // Forget this GarysTV and look again (a home with both the PC and the home server running).
  window.GTV_SWITCH = () => { store.set(''); store.setName(''); location.reload(); };

  function start(base, name) {
    window.GTV_SERVER = base;
    window.GTV_SERVER_NAME = name || store.name() || '';
    watch();
    if (typeof setHints === 'function') {
      const orig = setHints;
      setHints = (list) => orig(tvHints(list)); // eslint-disable-line no-global-assign
    }
    resolveReady();
  }

  document.addEventListener('DOMContentLoaded', async () => {
    document.documentElement.classList.add('tv');
    if (fireRemote) document.documentElement.classList.add('firetv');
    const saved = store.get();
    const name = store.name();
    // The last server, if it answers. Twice: a TV just waking up may not be on Wi-Fi yet.
    const hit = saved && (await ping(saved, 3000) || await ping(saved, 3000));
    if (hit && (!name || sameName(hit.name, name))) { store.setName(hit.name); return start(saved, hit.name); }
    // Not there, or a different GarysTV has that address now: look for this TV's one by name.
    const again = name && await refind(name, { search: false });
    if (again) { store.set(again.base); return start(again.base, again.name); }
    if (hit) { store.setName(hit.name); return start(saved, hit.name); }
    // The connect screen searches the network and connects by itself if it finds the same name.
    connect.show(saved ? (name ? `Looking for ${name}. Its address may have changed (it was ${bare(saved)})...` : `Can't reach GarysTV at ${bare(saved)}. Is it turned on?`) : null);
  });

  // While the app is open: if the server stops answering (it got a new address from the router),
  // find it again by name and carry on there.
  let watchOn = false;
  function watch() {
    if (watchOn) return;
    watchOn = true;
    let misses = 0, lastSearch = 0;
    setInterval(async () => {
      if (document.hidden || connect.open || !window.GTV_SERVER) return;
      if (await ping(window.GTV_SERVER, 4000)) { misses = 0; return; }
      if (++misses < 2) return;
      const name = window.GTV_SERVER_NAME || store.name();
      const search = Date.now() - lastSearch > 5 * 60000; // a whole-network search at most every 5 minutes
      if (search) lastSearch = Date.now();
      const hit = await refind(name, { search });
      if (hit && hit.base !== window.GTV_SERVER) { store.set(hit.base); store.setName(hit.name); location.reload(); }
    }, 60000);
  }
})();
