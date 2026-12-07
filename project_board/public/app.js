'use strict';
/* Project Board – Oberfläche. Keine externen Bibliotheken, kein innerHTML mit Nutzerdaten. */
(() => {
  // ------------------------------------------------------------ Grundlagen
  const $ = (sel, root = document) => root.querySelector(sel);
  const main = $('#main');
  const COLORS = ['yellow', 'blue', 'green', 'pink', 'orange', 'purple', 'grey', 'white'];
  const COLOR_NAMES = { yellow: 'Gelb', blue: 'Blau', green: 'Grün', pink: 'Rosa', orange: 'Orange', purple: 'Lila', grey: 'Grau', white: 'Weiß' };
  const PENS = ['#ffffff', '#ffe066', '#ff6b6b', '#4dabf7', '#69db7c', '#f783ac', '#1d2433', '#ff922b'];
  const TYPE_NAMES = { whiteboard: 'Tafel', pinboard: 'Pinnwand', grid: 'Raster', text: 'Text' };
  const W = 1600; // logische Breite der Tafel

  /** Element bauen. Text immer über textContent. */
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'value') el.value = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    return el;
  }
  const rid = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'[b & 63]).join('');
  const fmtSize = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');
  const fmtDate = (t) => new Date(t).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' });
  const fileUrl = (fid, dl) => `api/boards/${encodeURIComponent(B.id)}/files/${encodeURIComponent(fid)}${dl ? '?dl=1' : ''}`;
  const isImg = (mime) => /^image\/(png|jpeg|gif|webp)$/.test(mime || '');

  let toastTimer;
  function toast(msg) {
    const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), 3500);
  }

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      method: opts.method || 'GET', credentials: 'same-origin',
      headers: { 'X-PB': '1', ...(opts.json ? { 'Content-Type': 'application/json' } : {}), ...(opts.headers || {}) },
      body: opts.json ? JSON.stringify(opts.json) : opts.body,
    });
    let data = null; try { data = await res.json(); } catch (_) { /* leer */ }
    if (!res.ok) throw Object.assign(new Error((data && data.error) || `Fehler ${res.status}`), { status: res.status });
    return data;
  }

  // ------------------------------------------------------------ Modal
  function openModal(build) {
    const modal = $('#modal'); const card = $('#modalCard');
    card.replaceChildren();
    const close = () => { modal.classList.add('hidden'); card.replaceChildren(); document.removeEventListener('keydown', onKey); };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    modal.onclick = (e) => { if (e.target === modal) close(); };
    build(card, close);
    modal.classList.remove('hidden');
    const first = card.querySelector('input, textarea, button.primary');
    if (first) setTimeout(() => first.focus(), 30);
    return close;
  }
  function confirmBox(text, okText = 'Löschen') {
    return new Promise((resolve) => {
      openModal((card, close) => {
        card.append(h('h2', { text: 'Bist du sicher?' }), h('p', { text }),
          h('div', { class: 'foot' },
            h('button', { class: 'btn', text: 'Abbrechen', onclick: () => { close(); resolve(false); } }),
            h('button', { class: 'btn primary', text: okText, onclick: () => { close(); resolve(true); } })));
      });
    });
  }
  function askText(title, label, value = '', okText = 'OK') {
    return new Promise((resolve) => {
      openModal((card, close) => {
        const inp = h('input', { value, maxlength: 120 });
        const ok = () => { const v = inp.value.trim(); close(); resolve(v || null); };
        inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') ok(); });
        card.append(h('h2', { text: title }), h('label', {}, label, inp),
          h('div', { class: 'foot' },
            h('button', { class: 'btn', text: 'Abbrechen', onclick: () => { close(); resolve(null); } }),
            h('button', { class: 'btn primary', text: okText, onclick: ok })));
      });
    });
  }

  // ------------------------------------------------------------ Zustand
  let ME = null;     // /api/me
  let B = null;      // aktuelles Board
  let ws = null; let wsTimer = null; let wsRetry = 0;
  let myWsId = null;
  const myStrokes = []; // für „Rückgängig“ auf der Tafel
  const pendingFocus = new Map(); // cid -> Funktion
  const secEls = new Map();

  function guestName() {
    try { return localStorage.getItem('pb_name') || ''; } catch (_) { return ''; }
  }

  // ------------------------------------------------------------ Start / Routing
  async function start() {
    $('#homeBtn').addEventListener('click', () => go(null));
    window.addEventListener('popstate', route);
    // Gastlink: ?board=ID#k=SCHLÜSSEL
    const params = new URLSearchParams(location.search);
    const hash = new URLSearchParams(location.hash.slice(1));
    const key = hash.get('k');
    const bid = params.get('board');
    if (key && bid) {
      history.replaceState(null, '', location.pathname + location.search); // Schlüssel aus der Adresszeile
      try { localStorage.setItem('pb_key_' + bid, key); } catch (_) { /* privat */ }
    }
    await loadMe();
    if (!ME.owner && bid && !ME.all && ME.boardId !== bid) {
      let k = key; try { k = k || localStorage.getItem('pb_key_' + bid); } catch (_) { /* */ }
      if (k) {
        try { await api('api/login', { method: 'POST', json: { boardId: bid, key: k } }); await loadMe(); }
        catch (e) { try { localStorage.removeItem('pb_key_' + bid); } catch (_) { /* */ } toast(e.message); }
      }
    }
    route();
  }
  async function loadMe() { ME = await api('api/me'); }

  function go(boardId) {
    const url = location.pathname + (boardId ? '?board=' + encodeURIComponent(boardId) : '');
    history.pushState(null, '', url);
    route();
  }
  function route() {
    const bid = new URLSearchParams(location.search).get('board');
    closeWs();
    B = null;
    $('#boardTitle').classList.add('hidden'); $('#shareBtn').classList.add('hidden'); $('#people').replaceChildren(); $('#conn').classList.add('hidden');
    if (bid) openBoard(bid); else showList();
  }

  // ------------------------------------------------------------ Anmeldung / Liste
  function showLogin() {
    document.title = 'Project Board';
    if (!ME.passwordLogin) {
      main.replaceChildren(h('div', { class: 'login-box' }, h('h2', { text: 'Kein Zugriff' }),
        h('p', { text: 'Bitte öffne den Gastlink, den du für ein Board bekommen hast.' })));
      return;
    }
    const pw = h('input', { type: 'password', autocomplete: 'current-password', placeholder: 'Gastpasswort' });
    const submit = async () => {
      try { await api('api/login', { method: 'POST', json: { password: pw.value } }); await loadMe(); route(); }
      catch (e) { toast(e.message); pw.select(); }
    };
    pw.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
    main.replaceChildren(h('div', { class: 'login-box' }, h('h2', { text: 'Anmelden' }),
      h('p', { class: 'hint', text: 'Gib das Gastpasswort ein, um alle Boards zu sehen.' }), pw,
      h('button', { class: 'btn primary', text: 'Anmelden', onclick: submit })));
  }

  async function showList() {
    document.title = 'Project Board';
    if (!ME.owner && !ME.all && !ME.boardId) { showLogin(); return; }
    if (!ME.owner && !ME.all && ME.boardId) { go(ME.boardId); return; }
    let list = [];
    try { list = await api('api/boards'); } catch (e) { toast(e.message); }
    const kids = [h('h1', { text: 'Boards' })];
    if (ME.canCreate) {
      const inp = h('input', { placeholder: 'Name des neuen Boards', maxlength: 120 });
      const tpl = h('select', {}, h('option', { value: 'full', text: 'Mit Tafel, Pinnwand, Raster & Text' }), h('option', { value: 'empty', text: 'Leer' }));
      const create = async () => {
        try { const b = await api('api/boards', { method: 'POST', json: { title: inp.value, template: tpl.value } }); go(b.id); }
        catch (e) { toast(e.message); }
      };
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') create(); });
      kids.push(h('div', { class: 'new-board' }, inp, tpl, h('button', { class: 'btn primary', text: 'Board erstellen', onclick: create })));
    }
    const grid = h('div', { class: 'board-list' });
    if (!list.length) grid.append(h('p', { class: 'empty', text: 'Noch keine Boards.' }));
    for (const b of list) {
      const del = ME.owner ? h('button', {
        class: 'btn small danger', text: 'Löschen', onclick: async (e) => {
          e.stopPropagation();
          if (!(await confirmBox(`„${b.title}“ mit allen Bereichen und Dateien endgültig löschen? Das kann man nicht rückgängig machen.`))) return;
          try { await api('api/boards/' + b.id, { method: 'DELETE' }); showList(); } catch (err) { toast(err.message); }
        },
      }) : null;
      grid.append(h('div', { class: 'board-tile', onclick: () => go(b.id) },
        h('h3', { text: b.title }),
        h('div', { class: 'meta', text: `${b.sections} Bereiche · geändert ${fmtDate(b.updatedAt)}${b.shared ? ' · Gastlink aktiv' : ''}` }),
        h('div', { class: 'actions' }, h('button', { class: 'btn small', text: 'Öffnen' }), del)));
    }
    kids.push(grid);
    if (!ME.owner) kids.push(h('p', {}, h('button', { class: 'btn small', text: 'Abmelden', onclick: async () => { await api('api/logout', { method: 'POST' }); await loadMe(); route(); } })));
    main.replaceChildren(...kids);
  }

  // ------------------------------------------------------------ Board öffnen + Echtzeit
  async function openBoard(id) {
    if (!ME.owner && !ME.all && ME.boardId !== id) { showLogin(); return; }
    if (!ME.owner && !guestName()) {
      const n = await askText('Wie heißt du?', 'Dein Name wird den anderen angezeigt', '', 'Weiter');
      try { localStorage.setItem('pb_name', n || 'Gast'); } catch (_) { /* */ }
    }
    main.replaceChildren(h('p', { class: 'empty', text: 'Lade Board …' }));
    connect(id);
  }

  function connect(id) {
    const u = new URL('ws', location.href);
    u.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    u.search = '?board=' + encodeURIComponent(id) + (ME.owner ? '' : '&name=' + encodeURIComponent(guestName()));
    u.hash = '';
    const sock = new WebSocket(u.toString());
    ws = sock;
    sock.onopen = () => { wsRetry = 0; setConn(true); };
    sock.onmessage = (ev) => { if (ws === sock) onMessage(JSON.parse(ev.data)); };
    sock.onclose = (ev) => {
      if (ws !== sock) return;
      setConn(false);
      if (ev.code === 4403 || ev.code === 4404) {
        toast(ev.reason || 'Kein Zugriff mehr'); ws = null;
        try { localStorage.removeItem('pb_key_' + id); } catch (_) { /* */ }
        setTimeout(async () => { try { await loadMe(); } catch (_) { /* */ } go(null); }, 1500);
        return;
      }
      if (!B && wsRetry > 2) { main.replaceChildren(h('p', { class: 'empty', text: 'Board nicht erreichbar oder kein Zugriff.' })); }
      wsTimer = setTimeout(() => connect(id), Math.min(10000, 500 * 2 ** wsRetry++));
    };
  }
  function closeWs() {
    clearTimeout(wsTimer);
    if (ws) { const s = ws; ws = null; s.close(); }
  }
  function setConn(on) {
    const c = $('#conn'); c.classList.remove('hidden'); c.classList.toggle('off', !on);
    c.title = on ? 'Verbunden – Änderungen werden live geteilt' : 'Keine Verbindung – verbinde neu …';
  }
  function send(op, onDone) {
    if (!ws || ws.readyState !== 1) { toast('Keine Verbindung – Änderung nicht gespeichert'); return; }
    const cid = rid();
    if (onDone) pendingFocus.set(cid, onDone);
    ws.send(JSON.stringify({ type: 'op', op, cid }));
  }

  function onMessage(msg) {
    if (msg.type === 'hello') { myWsId = msg.you; B = msg.board; renderBoard(); return; }
    if (msg.type === 'presence') { renderPeople(msg.people); return; }
    if (msg.type === 'error') { toast(msg.message); pendingFocus.delete(msg.cid); if (ws) ws.send(JSON.stringify({ type: 'sync' })); return; }
    if (msg.type === 'op' && B) {
      const mine = msg.from === myWsId;
      applyLocal(msg.op, mine);
      const cb = mine && pendingFocus.get(msg.cid);
      if (cb) { pendingFocus.delete(msg.cid); cb(msg.op); }
    }
  }

  function renderPeople(people) {
    const box = $('#people'); box.replaceChildren();
    for (const p of people.slice(0, 8)) {
      let hsh = 0; for (const ch of p.name) hsh = (hsh * 31 + ch.charCodeAt(0)) >>> 0;
      const av = h('div', { class: 'avatar', title: p.name + (p.id === myWsId ? ' (du)' : ''), text: p.name.trim().slice(0, 2).toUpperCase() || '?' });
      av.style.background = `hsl(${hsh % 360} 55% 45%)`;
      box.append(av);
    }
    if (people.length > 8) box.append(h('div', { class: 'avatar', text: '+' + (people.length - 8) }));
  }

  // ------------------------------------------------------------ Lokales Anwenden der (geprüften) Server-Operationen
  const sec = (id) => B.sections.find((s) => s.id === id);
  function applyLocal(op, mine) {
    const s = op.sectionId ? sec(op.sectionId) : null;
    switch (op.t) {
      case 'board.rename': B.title = op.title; if (document.activeElement !== $('#boardTitle')) $('#boardTitle').value = op.title; document.title = op.title + ' – Project Board'; return;
      case 'section.add': B.sections.push(op.section); renderBoard(); return;
      case 'section.update': Object.assign(s, op.patch); rerender(s); return;
      case 'section.remove': B.sections = B.sections.filter((x) => x.id !== op.sectionId); renderBoard(); return;
      case 'section.move': {
        const i = B.sections.indexOf(s); const j = op.dir === 'up' ? i - 1 : i + 1;
        [B.sections[i], B.sections[j]] = [B.sections[j], B.sections[i]]; renderBoard(); return;
      }
      case 'wb.stroke': if (!s.strokes.some((x) => x.id === op.stroke.id)) { s.strokes.push(op.stroke); redrawWb(s); } return;
      case 'wb.erase': { const ids = new Set(op.ids); s.strokes = s.strokes.filter((x) => !ids.has(x.id)); redrawWb(s); return; }
      case 'wb.clear': s.strokes = []; redrawWb(s); return;
      case 'pin.add': s.items.push(op.item); rerender(s); return;
      case 'pin.update': {
        const it = s.items.find((x) => x.id === op.id); if (!it) return;
        Object.assign(it, op.patch); s.items = s.items.filter((x) => x !== it); s.items.push(it); rerender(s); return;
      }
      case 'pin.remove': s.items = s.items.filter((x) => x.id !== op.id); rerender(s); return;
      case 'grid.col.add': s.columns.push(op.entry); rerender(s); return;
      case 'grid.row.add': s.rows.push(op.entry); rerender(s); return;
      case 'grid.col.update': case 'grid.row.update': {
        const e = (op.t === 'grid.col.update' ? s.columns : s.rows).find((x) => x.id === op.id); if (e) e.title = op.title; rerender(s); return;
      }
      case 'grid.col.remove': s.columns = s.columns.filter((x) => x.id !== op.id); s.cards = s.cards.filter((c) => c.col !== op.id); rerender(s); return;
      case 'grid.row.remove': s.rows = s.rows.filter((x) => x.id !== op.id); s.cards = s.cards.filter((c) => c.row !== op.id); rerender(s); return;
      case 'grid.col.move': {
        const i = s.columns.findIndex((x) => x.id === op.id); const j = op.dir === 'left' ? i - 1 : i + 1;
        [s.columns[i], s.columns[j]] = [s.columns[j], s.columns[i]]; rerender(s); return;
      }
      case 'grid.card.add': s.cards.push(op.card); rerender(s); return;
      case 'grid.card.update': { const c = s.cards.find((x) => x.id === op.id); if (c) Object.assign(c, op.patch); rerender(s); return; }
      case 'grid.card.remove': s.cards = s.cards.filter((x) => x.id !== op.id); rerender(s); return;
      case 'text.add': {
        if (s.blocks.some((x) => x.id === op.block.id)) return; // eigener, schon eingefügter Block
        const i = op.afterId ? s.blocks.findIndex((x) => x.id === op.afterId) : -1;
        s.blocks.splice(i < 0 ? s.blocks.length : i + 1, 0, op.block); rerender(s); return;
      }
      case 'text.update': {
        const bl = s.blocks.find((x) => x.id === op.id); if (!bl) return;
        const kindChanged = 'kind' in op.patch && op.patch.kind !== bl.kind;
        const doneChanged = 'done' in op.patch && op.patch.done !== bl.done;
        Object.assign(bl, op.patch);
        if (kindChanged || doneChanged) { rerender(s); return; }
        const ta = document.querySelector(`textarea[data-fkey="tb-${CSS.escape(bl.id)}"]`);
        if (ta && document.activeElement !== ta && !mine) { ta.value = bl.text; autoGrow(ta); }
        return;
      }
      case 'text.remove': s.blocks = op.blocks; rerender(s); return;
      default:
    }
  }

  // ------------------------------------------------------------ Board zeichnen
  function renderBoard() {
    const t = $('#boardTitle');
    t.classList.remove('hidden');
    if (document.activeElement !== t) t.value = B.title;
    t.onchange = () => send({ t: 'board.rename', title: t.value });
    t.onkeydown = (e) => { if (e.key === 'Enter') t.blur(); };
    document.title = B.title + ' – Project Board';
    const sb = $('#shareBtn');
    sb.classList.toggle('hidden', !ME.owner);
    sb.textContent = B.shared ? 'Gastlink ✓' : 'Gastlink';
    sb.onclick = shareDialog;

    const keep = rememberFocus();
    secEls.clear();
    const kids = [];
    for (const s of B.sections) { const el = renderSection(s); secEls.set(s.id, el); kids.push(el); }
    if (!B.sections.length) kids.push(h('p', { class: 'empty', text: 'Dieses Board ist leer. Füge unten einen Bereich hinzu.' }));
    kids.push(h('div', { class: 'add-section' },
      h('span', { class: 'hint', text: 'Bereich hinzufügen:' }),
      ...Object.entries(TYPE_NAMES).map(([type, name]) => h('button', { class: 'btn', text: '+ ' + name, onclick: () => send({ t: 'section.add', type }) }))));
    main.replaceChildren(...kids);
    restoreFocus(keep);
    for (const s of B.sections) if (s.type === 'whiteboard') redrawWb(s);
  }

  function rerender(s) {
    const old = secEls.get(s.id);
    if (!old) { renderBoard(); return; }
    const keep = rememberFocus();
    const scroll = old.querySelector('.pin-area, .grid-scroll');
    const pos = scroll ? [scroll.scrollLeft, scroll.scrollTop] : null;
    const el = renderSection(s);
    old.replaceWith(el); secEls.set(s.id, el);
    if (pos) { const sc = el.querySelector('.pin-area, .grid-scroll'); if (sc) [sc.scrollLeft, sc.scrollTop] = pos; }
    restoreFocus(keep);
    if (s.type === 'whiteboard') redrawWb(s);
  }
  function rememberFocus() {
    const a = document.activeElement;
    if (!a || !a.dataset || !a.dataset.fkey) return null;
    return { key: a.dataset.fkey, start: a.selectionStart, end: a.selectionEnd, value: a.value };
  }
  function restoreFocus(k) {
    if (!k) return;
    const el = document.querySelector(`[data-fkey="${CSS.escape(k.key)}"]`);
    if (!el) return;
    if (typeof k.value === 'string') el.value = k.value; // lokale, noch nicht gesendete Eingabe behalten
    el.focus();
    try { el.setSelectionRange(k.start, k.end); } catch (_) { /* */ }
    if (el.tagName === 'TEXTAREA') autoGrow(el);
  }

  function renderSection(s) {
    const title = h('input', { class: 'section-title', value: s.title, maxlength: 120, 'data-fkey': 'st-' + s.id, 'aria-label': 'Bereichstitel' });
    title.addEventListener('change', () => send({ t: 'section.update', sectionId: s.id, patch: { title: title.value } }));
    title.addEventListener('keydown', (e) => { if (e.key === 'Enter') title.blur(); });
    const head = h('div', { class: 'section-head' },
      h('span', { class: 'type', text: TYPE_NAMES[s.type] }), title,
      h('div', { class: 'toolbar' }, ...sectionTools(s),
        h('span', { class: 'sep' }),
        h('button', { class: 'btn icon', title: 'Nach oben', text: '↑', onclick: () => send({ t: 'section.move', sectionId: s.id, dir: 'up' }) }),
        h('button', { class: 'btn icon', title: 'Nach unten', text: '↓', onclick: () => send({ t: 'section.move', sectionId: s.id, dir: 'down' }) }),
        h('button', {
          class: 'btn icon danger', title: 'Bereich löschen', text: '✕', onclick: async () => {
            if (await confirmBox(`Bereich „${s.title || TYPE_NAMES[s.type]}“ mit allen Inhalten löschen?`)) send({ t: 'section.remove', sectionId: s.id });
          },
        })));
    const body = ({ whiteboard: wbBody, pinboard: pinBody, grid: gridBody, text: textBody })[s.type](s);
    const el = h('section', { class: 'section', 'data-sid': s.id }, head, body);
    if (s.type === 'whiteboard' || s.type === 'pinboard') el.append(resizeHandle(s, body));
    return el;
  }
  function sectionTools(s) {
    if (s.type === 'whiteboard') return wbTools(s);
    if (s.type === 'pinboard') return pinTools(s);
    if (s.type === 'grid') return [
      h('button', { class: 'btn small', text: '+ Spalte', onclick: () => send({ t: 'grid.col.add', sectionId: s.id, title: 'Neue Spalte' }) }),
      h('button', { class: 'btn small', text: '+ Zeile', onclick: () => send({ t: 'grid.row.add', sectionId: s.id, title: 'Neue Zeile' }) }),
    ];
    if (s.type === 'text') return [
      h('button', { class: 'btn small', text: '+ Titel', onclick: () => addText(s, 'h1') }),
      h('button', { class: 'btn small', text: '+ Untertitel', onclick: () => addText(s, 'h2') }),
      h('button', { class: 'btn small', text: '+ Absatz', onclick: () => addText(s, 'p') }),
      h('button', { class: 'btn small', text: '+ Liste', onclick: () => addText(s, 'list') }),
      h('button', { class: 'btn small', text: '+ Aufgabe', onclick: () => addText(s, 'todo') }),
    ];
    return [];
  }
  function resizeHandle(s, body) {
    const hd = h('div', { class: 'resize-handle', title: 'Höhe ändern (ziehen)' });
    hd.addEventListener('pointerdown', (e) => {
      e.preventDefault(); hd.setPointerCapture(e.pointerId);
      const y0 = e.clientY; const h0 = body.getBoundingClientRect().height;
      const ratio = s.type === 'whiteboard' ? (W / body.getBoundingClientRect().width) : 1;
      let nh = s.height;
      const move = (ev) => { nh = Math.max(240, Math.min(3000, Math.round((h0 + ev.clientY - y0) * ratio))); body.style.height = (nh / ratio) + 'px'; };
      const up = () => { hd.removeEventListener('pointermove', move); hd.removeEventListener('pointerup', up); send({ t: 'section.update', sectionId: s.id, patch: { height: nh } }); };
      hd.addEventListener('pointermove', move); hd.addEventListener('pointerup', up);
    });
    return hd;
  }

  // ------------------------------------------------------------ Tafel
  const wbState = new Map();
  const wbOf = (s) => { if (!wbState.has(s.id)) wbState.set(s.id, { tool: 'pen', color: s.bg === 'white' ? '#1d2433' : '#ffffff', width: 4 }); return wbState.get(s.id); };
  function wbTools(s) {
    const st = wbOf(s);
    const tool = (id, label, title) => h('button', { class: 'btn small' + (st.tool === id ? ' active' : ''), text: label, title, onclick: () => { st.tool = id; rerender(s); } });
    const sw = PENS.map((c) => { const b = h('button', { class: 'swatch' + (st.color === c ? ' active' : ''), title: c, onclick: () => { st.color = c; if (st.tool === 'eraser') st.tool = 'pen'; rerender(s); } }); b.style.background = c; return b; });
    const width = h('select', { title: 'Strichstärke', onchange: (e) => { st.width = Number(e.target.value); } },
      ...[[2, 'Fein'], [4, 'Normal'], [8, 'Dick'], [16, 'Sehr dick']].map(([v, n]) => h('option', { value: v, text: n, selected: st.width === v })));
    const bg = h('select', { title: 'Hintergrund', onchange: (e) => send({ t: 'section.update', sectionId: s.id, patch: { bg: e.target.value } }) },
      ...[['chalk', 'Kreidetafel'], ['dark', 'Dunkel'], ['white', 'Whiteboard']].map(([v, n]) => h('option', { value: v, text: n, selected: s.bg === v })));
    return [tool('pen', '✏️ Stift', 'Stift'), tool('marker', '🖍 Marker', 'Halbtransparenter Marker'), tool('eraser', '🧽 Radierer', 'Striche wegwischen'),
      ...sw, width, bg,
      h('button', { class: 'btn small', text: '↶', title: 'Eigenen letzten Strich zurücknehmen', onclick: () => {
        while (myStrokes.length) { const id = myStrokes.pop(); if (s.strokes.some((x) => x.id === id)) { send({ t: 'wb.erase', sectionId: s.id, ids: [id] }); return; } }
      } }),
      h('button', { class: 'btn small danger', text: 'Leeren', onclick: async () => { if (await confirmBox('Die ganze Tafel für alle leeren?', 'Leeren')) send({ t: 'wb.clear', sectionId: s.id }); } })];
  }
  function wbBody(s) {
    const wrap = h('div', { class: 'wb-wrap wb-' + (s.bg || 'chalk') });
    const cv = h('canvas', { 'data-wb': s.id, 'aria-label': 'Tafel zum Zeichnen' });
    wrap.append(cv);
    wrap.style.aspectRatio = `${W} / ${s.height}`;
    const st = wbOf(s);
    let cur = null; let erased = null;
    const pt = (e) => { const r = cv.getBoundingClientRect(); const k = W / r.width; return [Math.round((e.clientX - r.left) * k * 10) / 10, Math.round((e.clientY - r.top) * k * 10) / 10]; };
    cv.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      cv.setPointerCapture(e.pointerId);
      if (st.tool === 'eraser') { erased = new Set(); eraseAt(s, pt(e), erased); return; }
      const marker = st.tool === 'marker';
      cur = { id: rid(), c: st.color, w: marker ? st.width * 4 : st.width, a: marker ? 0.35 : 1, p: [pt(e)] };
      drawStroke(cv, cur);
    });
    cv.addEventListener('pointermove', (e) => {
      if (erased) { eraseAt(s, pt(e), erased); return; }
      if (!cur) return;
      const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
      for (const ev of evs) { const p = pt(ev); const l = cur.p[cur.p.length - 1]; if (Math.hypot(p[0] - l[0], p[1] - l[1]) >= 1.5) cur.p.push(p); }
      redrawWb(s, cur);
    });
    const end = () => {
      if (erased) { if (erased.size) send({ t: 'wb.erase', sectionId: s.id, ids: [...erased] }); erased = null; return; }
      if (!cur) return;
      const stroke = cur; cur = null;
      if (stroke.p.length > 3000) stroke.p = stroke.p.filter((_, i) => i % Math.ceil(stroke.p.length / 3000) === 0);
      s.strokes.push(stroke); myStrokes.push(stroke.id); if (myStrokes.length > 200) myStrokes.shift();
      send({ t: 'wb.stroke', sectionId: s.id, stroke });
      redrawWb(s);
    };
    cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end);
    return wrap;
  }
  function eraseAt(s, p, set) {
    const r = 12; let hit = false;
    for (const k of s.strokes) {
      if (set.has(k.id)) continue;
      if (k.p.some((q) => Math.hypot(q[0] - p[0], q[1] - p[1]) < r + k.w / 2)) { set.add(k.id); hit = true; }
    }
    if (hit) { s.strokes = s.strokes.filter((k) => !set.has(k.id)); redrawWb(s); }
  }
  function redrawWb(s, extra) {
    const cv = document.querySelector(`canvas[data-wb="${CSS.escape(s.id)}"]`);
    if (!cv) return;
    const r = cv.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const pw = Math.max(1, Math.round(r.width * dpr)); const ph = Math.max(1, Math.round(r.width * dpr * s.height / W));
    if (cv.width !== pw || cv.height !== ph) { cv.width = pw; cv.height = ph; }
    const ctx = cv.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, cv.width, cv.height);
    for (const k of s.strokes) drawStroke(cv, k, true);
    if (extra) drawStroke(cv, extra, true);
  }
  function drawStroke(cv, k, noClear) {
    const ctx = cv.getContext('2d'); const sc = cv.width / W;
    if (!noClear) { /* beim Start nur Punkt */ }
    ctx.save(); ctx.setTransform(sc, 0, 0, sc, 0, 0);
    ctx.globalAlpha = k.a ?? 1; ctx.strokeStyle = k.c; ctx.fillStyle = k.c; ctx.lineWidth = k.w; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    if (k.p.length === 1) { ctx.beginPath(); ctx.arc(k.p[0][0], k.p[0][1], k.w / 2, 0, Math.PI * 2); ctx.fill(); }
    else {
      ctx.beginPath(); ctx.moveTo(k.p[0][0], k.p[0][1]);
      for (let i = 1; i < k.p.length - 1; i++) { const mx = (k.p[i][0] + k.p[i + 1][0]) / 2; const my = (k.p[i][1] + k.p[i + 1][1]) / 2; ctx.quadraticCurveTo(k.p[i][0], k.p[i][1], mx, my); }
      const l = k.p[k.p.length - 1]; ctx.lineTo(l[0], l[1]); ctx.stroke();
    }
    ctx.restore();
  }
  let resizeT;
  window.addEventListener('resize', () => { clearTimeout(resizeT); resizeT = setTimeout(() => { if (B) for (const s of B.sections) if (s.type === 'whiteboard') redrawWb(s); }, 150); });

  // ------------------------------------------------------------ Dateien hochladen
  function pickFile(accept) {
    return new Promise((resolve) => {
      const fp = $('#filePicker');
      fp.value = ''; fp.accept = accept || '';
      fp.onchange = () => resolve(fp.files && fp.files[0] ? fp.files[0] : null);
      fp.click();
    });
  }
  async function upload(file) {
    if (!file) return null;
    if (file.size > ME.maxUploadMb * 1048576) { toast(`Datei zu groß (max. ${ME.maxUploadMb} MB)`); return null; }
    toast('Lade hoch: ' + file.name);
    try {
      return await api(`api/boards/${encodeURIComponent(B.id)}/files?name=${encodeURIComponent(file.name)}`, {
        method: 'POST', body: file, headers: { 'Content-Type': file.type || 'application/octet-stream' },
      });
    } catch (e) { toast(e.message); return null; }
  }

  // ------------------------------------------------------------ Pinnwand
  function pinTools(s) {
    const where = () => {
      const area = secEls.get(s.id) && secEls.get(s.id).querySelector('.pin-area');
      const x = (area ? area.scrollLeft : 0) + 30 + Math.random() * 120; const y = (area ? area.scrollTop : 0) + 30 + Math.random() * 80;
      return { x: Math.round(x), y: Math.round(y) };
    };
    const addFile = async (kind) => {
      const f = await pickFile(kind === 'image' ? 'image/png,image/jpeg,image/gif,image/webp' : '');
      const up = await upload(f); if (!up) return;
      if (kind === 'image' && !isImg(up.mime)) { toast('Kein unterstütztes Bild – als Datei angeheftet'); kind = 'file'; }
      send({ t: 'pin.add', sectionId: s.id, item: { kind, ...where(), title: up.name, color: 'white', file: { fileId: up.fileId } } });
    };
    return [
      h('button', { class: 'btn small', text: '+ Notiz', onclick: () => send({ t: 'pin.add', sectionId: s.id, item: { kind: 'note', ...where(), color: COLORS[Math.floor(Math.random() * 6)], title: 'Notiz' } }, (op) => editPin(s, op.item.id)) }),
      h('button', { class: 'btn small', text: '+ Bild', onclick: () => addFile('image') }),
      h('button', { class: 'btn small', text: '+ Datei', onclick: () => addFile('file') }),
    ];
  }
  function pinBody(s) {
    const area = h('div', { class: 'pin-area' });
    area.style.height = s.height + 'px';
    const canvas = h('div', { class: 'pin-canvas' });
    let maxX = 1400; let maxY = s.height;
    for (const it of s.items) {
      const el = pinItem(s, it);
      canvas.append(el);
      maxX = Math.max(maxX, it.x + it.w + 40); maxY = Math.max(maxY, it.y + 300);
    }
    canvas.style.width = maxX + 'px'; canvas.style.height = maxY + 'px';
    area.append(canvas);
    return area;
  }
  function pinItem(s, it) {
    const el = h('div', { class: 'pin-item bg-' + it.color, 'data-pin': it.id });
    el.style.left = it.x + 'px'; el.style.top = it.y + 'px'; el.style.width = it.w + 'px';
    const grip = h('div', { class: 'grip', title: 'Zum Verschieben ziehen' },
      h('span', { class: 'pin-title', text: it.title || (it.kind === 'note' ? 'Notiz' : (it.file && it.file.name) || '') }),
      h('button', { class: 'mini', title: 'Bearbeiten', text: '✎', onclick: () => editPin(s, it.id) }),
      h('button', { class: 'mini', title: 'Entfernen', text: '✕', onclick: async () => { if (await confirmBox('Element von der Pinnwand entfernen?', 'Entfernen')) send({ t: 'pin.remove', sectionId: s.id, id: it.id }); } }));
    el.append(grip);
    if (it.kind === 'note') { if (it.text) el.append(h('div', { class: 'body', text: it.text })); }
    else if (it.kind === 'image' && it.file) el.append(h('img', { src: fileUrl(it.file.fileId), alt: it.title || it.file.name, loading: 'lazy', draggable: 'false' }));
    else if (it.file) {
      el.append(h('div', { class: 'body' }, h('a', { href: fileUrl(it.file.fileId, true), text: '📎 ' + it.file.name, download: it.file.name }), h('div', { class: 'hint', text: fmtSize(it.file.size) })));
      if (it.text) el.append(h('div', { class: 'body', text: it.text }));
    }
    // Ziehen
    grip.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      e.preventDefault(); grip.setPointerCapture(e.pointerId);
      const x0 = e.clientX; const y0 = e.clientY; let nx = it.x; let ny = it.y;
      el.classList.add('dragging');
      const move = (ev) => { nx = Math.max(0, Math.round(it.x + ev.clientX - x0)); ny = Math.max(0, Math.round(it.y + ev.clientY - y0)); el.style.left = nx + 'px'; el.style.top = ny + 'px'; };
      const up = () => {
        grip.removeEventListener('pointermove', move); grip.removeEventListener('pointerup', up); grip.removeEventListener('pointercancel', up);
        el.classList.remove('dragging');
        if (nx !== it.x || ny !== it.y) send({ t: 'pin.update', sectionId: s.id, id: it.id, patch: { x: nx, y: ny } });
      };
      grip.addEventListener('pointermove', move); grip.addEventListener('pointerup', up); grip.addEventListener('pointercancel', up);
    });
    el.addEventListener('dblclick', (e) => { if (!e.target.closest('a,button')) editPin(s, it.id); });
    return el;
  }
  function colorPicker(current, onPick) {
    const box = h('div', { class: 'row' });
    const draw = (cur) => {
      box.replaceChildren(...COLORS.map((c) => h('button', { type: 'button', class: `swatch bg-${c}${c === cur ? ' active' : ''}`, title: COLOR_NAMES[c], onclick: () => { onPick(c); draw(c); } })));
    };
    draw(current);
    return box;
  }
  function editPin(s, id) {
    const it = s.items.find((x) => x.id === id); if (!it) return;
    openModal((card, close) => {
      let col = it.color;
      const title = h('input', { value: it.title, maxlength: 200 });
      const text = h('textarea', { maxlength: 5000 }); text.value = it.text || '';
      const width = h('select', {}, ...[[180, 'Schmal'], [220, 'Normal'], [300, 'Breit'], [420, 'Sehr breit']].map(([v, n]) => h('option', { value: v, text: n, selected: Math.abs(it.w - v) < 30 })));
      card.append(h('h2', { text: it.kind === 'note' ? 'Notiz bearbeiten' : 'Element bearbeiten' }),
        h('label', {}, 'Titel', title), h('label', {}, it.kind === 'note' ? 'Text' : 'Beschreibung (optional)', text),
        h('div', { class: 'row' }, h('label', {}, 'Breite', width)),
        h('label', {}, 'Farbe', colorPicker(col, (c) => { col = c; })),
        h('div', { class: 'foot' },
          h('button', { class: 'btn', text: 'Abbrechen', onclick: close }),
          h('button', { class: 'btn primary', text: 'Speichern', onclick: () => { send({ t: 'pin.update', sectionId: s.id, id, patch: { title: title.value, text: text.value, color: col, w: Number(width.value) } }); close(); } })));
    });
  }

  // ------------------------------------------------------------ Raster
  function gridBody(s) {
    const g = h('div', { class: 'grid' });
    g.style.gridTemplateColumns = `130px repeat(${s.columns.length}, 270px)`;
    g.append(h('div', { class: 'grid-corner' }));
    s.columns.forEach((c, i) => {
      const inp = h('input', { value: c.title, maxlength: 120, placeholder: 'Spalte', 'data-fkey': 'gc-' + c.id, 'aria-label': 'Spaltentitel' });
      inp.addEventListener('change', () => send({ t: 'grid.col.update', sectionId: s.id, id: c.id, title: inp.value }));
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); });
      g.append(h('div', { class: 'grid-colhead' }, inp,
        i > 0 ? h('button', { class: 'mini', title: 'Nach links', text: '◀', onclick: () => send({ t: 'grid.col.move', sectionId: s.id, id: c.id, dir: 'left' }) }) : null,
        i < s.columns.length - 1 ? h('button', { class: 'mini', title: 'Nach rechts', text: '▶', onclick: () => send({ t: 'grid.col.move', sectionId: s.id, id: c.id, dir: 'right' }) }) : null,
        s.columns.length > 1 ? h('button', { class: 'mini', title: 'Spalte löschen', text: '✕', onclick: async () => { if (await confirmBox(`Spalte „${c.title}“ mit allen Karten löschen?`)) send({ t: 'grid.col.remove', sectionId: s.id, id: c.id }); } }) : null));
    });
    for (const r of s.rows) {
      const inp = h('input', { value: r.title, maxlength: 120, placeholder: 'Zeile', 'data-fkey': 'gr-' + r.id, 'aria-label': 'Zeilentitel' });
      inp.addEventListener('change', () => send({ t: 'grid.row.update', sectionId: s.id, id: r.id, title: inp.value }));
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); });
      g.append(h('div', { class: 'grid-rowhead' }, inp,
        s.rows.length > 1 ? h('button', { class: 'mini', title: 'Zeile löschen', text: '✕ Zeile', onclick: async () => { if (await confirmBox(`Zeile „${r.title || 'ohne Titel'}“ mit allen Karten löschen?`)) send({ t: 'grid.row.remove', sectionId: s.id, id: r.id }); } }) : null));
      for (const c of s.columns) g.append(gridCell(s, c, r));
    }
    return h('div', { class: 'grid-scroll' }, g);
  }
  function cardsIn(s, colId, rowId) { return s.cards.filter((k) => k.col === colId && k.row === rowId).sort((a, b) => a.order - b.order); }
  function gridCell(s, c, r) {
    const cell = h('div', { class: 'grid-cell' });
    const list = cardsIn(s, c.id, r.id);
    for (const k of list) cell.append(cardEl(s, k));
    cell.append(h('button', { class: 'add-card', text: '+ Karte', onclick: () => send({ t: 'grid.card.add', sectionId: s.id, card: { col: c.id, row: r.id, title: 'Neue Karte' } }, (op) => editCard(s, op.card.id)) }));
    cell.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('text/pb-card')) { e.preventDefault(); cell.classList.add('drop'); } });
    cell.addEventListener('dragleave', () => cell.classList.remove('drop'));
    cell.addEventListener('drop', (e) => {
      e.preventDefault(); cell.classList.remove('drop');
      const id = e.dataTransfer.getData('text/pb-card'); if (!id) return;
      const others = list.filter((k) => k.id !== id);
      const target = e.target.closest('.card');
      let order;
      if (target) {
        const i = others.findIndex((k) => k.id === target.dataset.card);
        const prev = others[i - 1]; const t = others[i];
        order = t ? (prev ? (prev.order + t.order) / 2 : t.order - 1000) : Date.now();
      } else order = others.length ? others[others.length - 1].order + 1000 : Date.now();
      send({ t: 'grid.card.update', sectionId: s.id, id, patch: { col: c.id, row: r.id, order } });
    });
    return cell;
  }
  function cardEl(s, k) {
    const el = h('div', { class: 'card bg-' + k.color, draggable: 'true', 'data-card': k.id, tabindex: '0', role: 'button' },
      h('h4', { text: k.title }), k.subtitle ? h('div', { class: 'sub', text: k.subtitle }) : null, k.text ? h('div', { class: 'txt', text: k.text }) : null);
    const img = (k.attachments || []).find((a) => isImg(a.mime));
    if (img) el.append(h('img', { src: fileUrl(img.fileId), alt: img.name, loading: 'lazy', draggable: 'false' }));
    const others = (k.attachments || []).length - (img ? 1 : 0);
    const n = (k.attachments || []).length;
    if (others > 0 || n > 1) el.append(h('div', { class: 'att', text: `📎 ${n} ${n === 1 ? 'Anhang' : 'Anhänge'}` }));
    el.addEventListener('click', () => editCard(s, k.id));
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter') editCard(s, k.id); });
    el.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/pb-card', k.id); e.dataTransfer.effectAllowed = 'move'; });
    return el;
  }
  function editCard(s, id) {
    const k = s.cards.find((x) => x.id === id); if (!k) return;
    openModal((card, close) => {
      let col = k.color; let atts = [...(k.attachments || [])];
      const title = h('input', { value: k.title, maxlength: 200 });
      const sub = h('input', { value: k.subtitle || '', maxlength: 200, placeholder: 'optional' });
      const text = h('textarea', { maxlength: 10000, placeholder: 'Beschreibung, Notizen …' }); text.value = k.text || '';
      const colSel = h('select', {}, ...s.columns.map((c) => h('option', { value: c.id, text: c.title || 'Spalte', selected: c.id === k.col })));
      const rowSel = h('select', {}, ...s.rows.map((r, i) => h('option', { value: r.id, text: r.title || `Zeile ${i + 1}`, selected: r.id === k.row })));
      const attBox = h('div', { class: 'att-list' });
      const drawAtts = () => {
        attBox.replaceChildren(...atts.map((a) => h('div', { class: 'att-item' },
          isImg(a.mime) ? h('img', { src: fileUrl(a.fileId), alt: '' }) : h('span', { text: '📄' }),
          h('a', { href: fileUrl(a.fileId, !isImg(a.mime)), target: '_blank', rel: 'noopener', text: a.name }),
          h('span', { class: 'hint', text: fmtSize(a.size) }),
          h('button', { class: 'mini', type: 'button', title: 'Anhang entfernen', text: '✕', onclick: () => { atts = atts.filter((x) => x !== a); drawAtts(); } }))));
        if (!atts.length) attBox.append(h('p', { class: 'hint', text: 'Keine Anhänge.' }));
      };
      drawAtts();
      const addAtt = async () => { const up = await upload(await pickFile('')); if (up) { atts.push(up); drawAtts(); } };
      card.append(h('h2', { text: 'Karte bearbeiten' }),
        h('label', {}, 'Titel', title), h('label', {}, 'Untertitel', sub), h('label', {}, 'Text', text),
        h('div', { class: 'row' }, h('label', {}, 'Spalte', colSel), h('label', {}, 'Zeile', rowSel)),
        h('label', {}, 'Farbe', colorPicker(col, (c) => { col = c; })),
        h('label', {}, 'Bilder & Dateien', attBox), h('div', {}, h('button', { class: 'btn small', type: 'button', text: '+ Bild/Datei anhängen', onclick: addAtt })),
        h('div', { class: 'foot' },
          h('button', { class: 'btn danger left', text: 'Karte löschen', onclick: async () => { close(); if (await confirmBox(`Karte „${k.title}“ löschen?`)) send({ t: 'grid.card.remove', sectionId: s.id, id }); } }),
          h('button', { class: 'btn', text: 'Abbrechen', onclick: close }),
          h('button', {
            class: 'btn primary', text: 'Speichern', onclick: () => {
              const patch = { title: title.value, subtitle: sub.value, text: text.value, color: col, attachments: atts.map((a) => ({ fileId: a.fileId })) };
              if (colSel.value !== k.col || rowSel.value !== k.row) { patch.col = colSel.value; patch.row = rowSel.value; patch.order = Date.now(); }
              send({ t: 'grid.card.update', sectionId: s.id, id, patch }); close();
            },
          })));
    });
  }

  // ------------------------------------------------------------ Text
  const textTimers = new Map();
  function autoGrow(ta) { ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 'px'; }
  function focusBlock(id, atEnd = true, now = false) {
    const run = () => {
      const ta = document.querySelector(`textarea[data-fkey="tb-${CSS.escape(id)}"]`);
      if (ta) { ta.focus(); const n = atEnd ? ta.value.length : 0; ta.setSelectionRange(n, n); }
    };
    if (now) run(); else setTimeout(run, 0);
  }
  function addText(s, kind, afterId, text = '') {
    if (!ws || ws.readyState !== 1) { toast('Keine Verbindung'); return; }
    // sofort lokal einfügen, damit man direkt weiterschreiben kann
    const block = { id: rid(), kind, text };
    if (kind === 'todo') block.done = false;
    const i = afterId ? s.blocks.findIndex((x) => x.id === afterId) : -1;
    s.blocks.splice(i < 0 ? s.blocks.length : i + 1, 0, block);
    rerender(s);
    focusBlock(block.id, false, true);
    send({ t: 'text.add', sectionId: s.id, kind, afterId: afterId || null, text, id: block.id });
  }
  function flushText(s, bl, ta) {
    clearTimeout(textTimers.get(bl.id)); textTimers.delete(bl.id);
    if (ta.value !== bl.text) { bl.text = ta.value; send({ t: 'text.update', sectionId: s.id, id: bl.id, patch: { text: ta.value } }); }
  }
  function textBody(s) {
    const area = h('div', { class: 'text-area' });
    s.blocks.forEach((bl, idx) => {
      const ta = h('textarea', { rows: 1, maxlength: 20000, 'data-fkey': 'tb-' + bl.id, placeholder: ({ h1: 'Titel', h2: 'Untertitel', h3: 'Zwischenüberschrift', p: 'Text schreiben …', list: 'Listenpunkt', todo: 'Aufgabe' })[bl.kind] });
      ta.value = bl.text;
      ta.addEventListener('input', () => {
        autoGrow(ta);
        clearTimeout(textTimers.get(bl.id));
        textTimers.set(bl.id, setTimeout(() => flushText(s, bl, ta), 500));
      });
      ta.addEventListener('blur', () => flushText(s, bl, ta));
      ta.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey && bl.kind !== 'p') {
          e.preventDefault(); flushText(s, bl, ta);
          addText(s, ['list', 'todo'].includes(bl.kind) ? bl.kind : 'p', bl.id);
        } else if (e.key === 'Backspace' && ta.value === '' && s.blocks.length > 1) {
          e.preventDefault();
          const prev = s.blocks[idx - 1];
          send({ t: 'text.remove', sectionId: s.id, id: bl.id }, () => { if (prev) focusBlock(prev.id); });
        }
      });
      const kind = h('select', { title: 'Art', onchange: (e) => send({ t: 'text.update', sectionId: s.id, id: bl.id, patch: { kind: e.target.value } }) },
        ...[['h1', 'Titel'], ['h2', 'Untertitel'], ['h3', 'Überschrift 3'], ['p', 'Absatz'], ['list', 'Liste'], ['todo', 'Aufgabe']].map(([v, n]) => h('option', { value: v, text: n, selected: bl.kind === v })));
      let prefix = null;
      if (bl.kind === 'list') prefix = h('span', { class: 'bullet', text: '•' });
      if (bl.kind === 'todo') {
        prefix = h('input', { type: 'checkbox', class: 'bullet', checked: !!bl.done, 'aria-label': 'Erledigt' });
        prefix.addEventListener('change', () => send({ t: 'text.update', sectionId: s.id, id: bl.id, patch: { done: prefix.checked } }));
      }
      area.append(h('div', { class: `tblock k-${bl.kind}${bl.done && bl.kind === 'todo' ? ' done' : ''}` }, prefix, ta,
        h('div', { class: 'tools' }, kind,
          h('button', { class: 'mini', title: 'Absatz darunter einfügen', text: '+', onclick: () => addText(s, 'p', bl.id) }),
          h('button', { class: 'mini', title: 'Block löschen', text: '✕', onclick: () => send({ t: 'text.remove', sectionId: s.id, id: bl.id }) }))));
    });
    requestAnimationFrame(() => area.querySelectorAll('textarea').forEach(autoGrow));
    return area;
  }

  // ------------------------------------------------------------ Gastlink
  function shareDialog() {
    openModal((card, close) => {
      const draw = () => {
        card.replaceChildren(h('h2', { text: 'Gastlink für dieses Board' }));
        card.append(h('p', { class: 'hint', text: 'Mit dem Gastlink können Personen ohne Home-Assistant-Konto genau dieses Board ansehen und bearbeiten. Wer den Link hat, hat Zugriff – teile ihn nur mit Personen, denen du vertraust.' }));
        if (!ME.publicUrl) card.append(h('p', { class: 'warn', text: 'Es ist noch keine Gast-Adresse (public_url) eingerichtet. Ohne sie funktioniert der Link nicht von außen. Siehe Doku der App.' }));
        if (B.shareKey) {
          const url = `${ME.publicUrl || 'https://DEINE-GAST-ADRESSE'}/?board=${encodeURIComponent(B.id)}#k=${encodeURIComponent(B.shareKey)}`;
          card.append(h('div', { class: 'share-url', text: url }),
            h('div', { class: 'foot' },
              h('button', { class: 'btn danger left', text: 'Link widerrufen', onclick: () => change('DELETE') }),
              h('button', { class: 'btn', text: 'Neuen Link erzeugen', title: 'Alter Link funktioniert dann nicht mehr', onclick: () => change('POST') }),
              h('button', { class: 'btn primary', text: 'Kopieren', onclick: async () => { try { await navigator.clipboard.writeText(url); toast('Link kopiert'); } catch (_) { toast('Bitte manuell markieren und kopieren'); } } })));
        } else {
          card.append(h('div', { class: 'foot' }, h('button', { class: 'btn', text: 'Schließen', onclick: close }), h('button', { class: 'btn primary', text: 'Gastlink erstellen', onclick: () => change('POST') })));
        }
      };
      const change = async (method) => {
        try { const r = await api(`api/boards/${encodeURIComponent(B.id)}/share`, { method }); B.shareKey = r.shareKey; B.shared = !!r.shareKey; $('#shareBtn').textContent = B.shared ? 'Gastlink ✓' : 'Gastlink'; draw(); toast(method === 'DELETE' ? 'Gastlink widerrufen' : 'Neuer Gastlink erstellt'); }
        catch (e) { toast(e.message); }
      };
      draw();
    });
  }

  start().catch((e) => { main.replaceChildren(h('p', { class: 'empty', text: 'Fehler beim Laden: ' + e.message })); });
})();
