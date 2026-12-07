'use strict';
/*
 * Project Board – Home Assistant App
 *
 * Zwei Zugänge:
 *  - Ingress (Port 8099): nur vom Supervisor-Ingress-Proxy (172.30.32.2).
 *    Home Assistant hat den Benutzer dann bereits angemeldet. Voller Zugriff.
 *  - Gastzugang (Port 8100): z. B. über einen Cloudflare-Hostnamen.
 *    Nur mit Gastlink (geheimer Schlüssel pro Board) oder Gastpasswort.
 */

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const DEV = process.env.PB_DEV === '1';
const DATA_DIR = process.env.PB_DATA_DIR || '/data';
const BOARD_DIR = path.join(DATA_DIR, 'boards');
const FILE_DIR = path.join(DATA_DIR, 'files');
const PUBLIC_DIR = path.join(__dirname, 'public');
const INGRESS_PORT = Number(process.env.PB_INGRESS_PORT || 8099);
const GUEST_PORT = Number(process.env.PB_GUEST_PORT || 8100);
const INGRESS_PROXY_IP = '172.30.32.2';

// ---------------------------------------------------------------- Optionen
function loadOptions() {
  let o = {};
  try { o = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'options.json'), 'utf8')); } catch (_) { /* keine Optionen */ }
  const opt = {
    guestPassword: typeof o.guest_password === 'string' ? o.guest_password : '',
    publicUrl: typeof o.public_url === 'string' ? o.public_url.trim().replace(/\/+$/, '') : '',
    maxUploadMb: Number.isFinite(o.max_upload_mb) ? Math.min(Math.max(o.max_upload_mb, 1), 200) : 25,
    guestsCanCreateBoards: o.guests_can_create_boards === true,
  };
  if (opt.guestPassword && opt.guestPassword.length < 10) {
    console.warn('[WARN] guest_password ist kürzer als 10 Zeichen und wird deshalb ignoriert.');
    opt.guestPassword = '';
  }
  if (opt.publicUrl && !/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(opt.publicUrl)) {
    console.warn('[WARN] public_url muss mit https:// beginnen (z. B. https://board.example.de) und wird ignoriert.');
    opt.publicUrl = '';
  }
  return opt;
}
const OPT = loadOptions();
const MAX_UPLOAD = OPT.maxUploadMb * 1024 * 1024;

// ---------------------------------------------------------------- Hilfen
const rid = (n = 12) => crypto.randomBytes(n).toString('base64url');
const isId = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{6,64}$/.test(s);
const str = (v, max) => (typeof v === 'string' ? v : '').slice(0, max);
const num = (v, min, max, def) => { const n = Number(v); return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : def; };
const COLORS = ['yellow', 'blue', 'green', 'pink', 'orange', 'purple', 'grey', 'white'];
const color = (v, def = 'yellow') => (COLORS.includes(v) ? v : def);
const hex = (v, def = '#ffffff') => (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v) ? v : def);
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const safeEq = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('too large'), { code: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req) {
  const b = await readBody(req, 256 * 1024);
  try { return JSON.parse(b.toString('utf8') || '{}'); } catch (_) { throw Object.assign(new Error('bad json'), { code: 400 }); }
}

// ---------------------------------------------------------------- Speicher
const boards = new Map(); // id -> board
const saveTimers = new Map();

async function ensureDirs() {
  await fsp.mkdir(BOARD_DIR, { recursive: true });
  await fsp.mkdir(FILE_DIR, { recursive: true });
}
async function loadBoards() {
  for (const f of await fsp.readdir(BOARD_DIR)) {
    if (!f.endsWith('.json')) continue;
    try {
      const b = JSON.parse(await fsp.readFile(path.join(BOARD_DIR, f), 'utf8'));
      if (isId(b.id)) boards.set(b.id, b);
    } catch (e) { console.error('[ERR] Board nicht lesbar:', f, e.message); }
  }
  console.log(`[INFO] ${boards.size} Board(s) geladen.`);
}
async function writeBoard(b) {
  const file = path.join(BOARD_DIR, b.id + '.json');
  const tmp = file + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(b));
  await fsp.rename(tmp, file);
}
function scheduleSave(b) {
  b.updatedAt = Date.now();
  if (saveTimers.has(b.id)) return;
  saveTimers.set(b.id, setTimeout(() => {
    saveTimers.delete(b.id);
    if (boards.has(b.id)) writeBoard(b).catch((e) => console.error('[ERR] Speichern fehlgeschlagen:', e.message));
  }, 800));
}
async function flushAll() {
  for (const [id, t] of saveTimers) { clearTimeout(t); saveTimers.delete(id); const b = boards.get(id); if (b) await writeBoard(b); }
}

// ---------------------------------------------------------------- Board-Modell
function newSection(type, title) {
  const s = { id: rid(), type, title: str(title, 120) || ({ whiteboard: 'Tafel', pinboard: 'Pinnwand', grid: 'Projektraster', text: 'Notizen' })[type] };
  if (type === 'whiteboard') { s.height = 520; s.bg = 'chalk'; s.strokes = []; }
  if (type === 'pinboard') { s.height = 560; s.items = []; }
  if (type === 'grid') {
    s.columns = [{ id: rid(), title: 'To do' }, { id: rid(), title: 'In Arbeit' }, { id: rid(), title: 'Erledigt' }];
    s.rows = [{ id: rid(), title: '' }];
    s.cards = [];
  }
  if (type === 'text') s.blocks = [{ id: rid(), kind: 'h1', text: '' }, { id: rid(), kind: 'p', text: '' }];
  return s;
}
function createBoard(title, template) {
  const b = { id: rid(), title: str(title, 120).trim() || 'Neues Board', createdAt: Date.now(), updatedAt: Date.now(), shareKey: null, sections: [] };
  if (template !== 'empty') b.sections.push(newSection('whiteboard'), newSection('pinboard'), newSection('grid'), newSection('text'));
  boards.set(b.id, b);
  return b;
}
function publicBoard(b, ctx) {
  const copy = { ...b };
  delete copy.shareKey;
  copy.shared = !!b.shareKey;
  if (ctx.owner && b.shareKey) copy.shareKey = b.shareKey;
  return copy;
}

const LIMITS = { sections: 40, strokes: 4000, points: 3000, items: 400, cards: 800, cols: 30, rows: 50, blocks: 400, attachments: 20 };

function cleanPoints(pts) {
  if (!Array.isArray(pts)) return [];
  const out = [];
  for (const p of pts.slice(0, LIMITS.points)) {
    if (!Array.isArray(p)) continue;
    out.push([Math.round(num(p[0], -100, 5000, 0) * 10) / 10, Math.round(num(p[1], -100, 5000, 0) * 10) / 10]);
  }
  return out;
}
function cleanAttachment(a, b) {
  if (!a || !isId(a.fileId)) return null;
  const meta = (b.files || {})[a.fileId];
  if (!meta) return null;
  return { fileId: a.fileId, name: meta.name, mime: meta.mime, size: meta.size };
}
function findSection(b, id, type) {
  const s = b.sections.find((x) => x.id === id);
  if (!s || (type && s.type !== type)) throw Object.assign(new Error('Bereich nicht gefunden'), { code: 404 });
  return s;
}
function findIn(list, id) {
  const x = list.find((e) => e.id === id);
  if (!x) throw Object.assign(new Error('Element nicht gefunden'), { code: 404 });
  return x;
}

/**
 * Wendet eine Operation an. Gibt die bereinigte Operation zurück, die an
 * alle Clients verteilt wird. Alles von Clients wird hier geprüft.
 */
function applyOp(b, op, ctx) {
  const t = op && op.t;
  const S = (type) => findSection(b, op.sectionId, type);
  switch (t) {
    case 'board.rename': { b.title = str(op.title, 120).trim() || b.title; return { t, title: b.title }; }

    case 'section.add': {
      if (b.sections.length >= LIMITS.sections) throw new Error('Zu viele Bereiche');
      if (!['whiteboard', 'pinboard', 'grid', 'text'].includes(op.type)) throw new Error('Unbekannter Typ');
      const s = newSection(op.type, op.title);
      b.sections.push(s);
      return { t, section: s };
    }
    case 'section.update': {
      const s = S();
      const p = op.patch || {};
      const out = {};
      if ('title' in p) out.title = s.title = str(p.title, 120);
      if ('height' in p && (s.type === 'whiteboard' || s.type === 'pinboard')) out.height = s.height = num(p.height, 240, 3000, s.height);
      if ('bg' in p && s.type === 'whiteboard') out.bg = s.bg = ['chalk', 'white', 'dark'].includes(p.bg) ? p.bg : 'chalk';
      return { t, sectionId: s.id, patch: out };
    }
    case 'section.remove': {
      const s = S();
      b.sections = b.sections.filter((x) => x !== s);
      return { t, sectionId: s.id };
    }
    case 'section.move': {
      const s = S();
      const i = b.sections.indexOf(s);
      const j = op.dir === 'up' ? i - 1 : i + 1;
      if (j < 0 || j >= b.sections.length) return null;
      [b.sections[i], b.sections[j]] = [b.sections[j], b.sections[i]];
      return { t, sectionId: s.id, dir: op.dir === 'up' ? 'up' : 'down' };
    }

    // ---- Tafel
    case 'wb.stroke': {
      const s = S('whiteboard');
      if (s.strokes.length >= LIMITS.strokes) throw new Error('Tafel ist voll – bitte leeren');
      const k = op.stroke || {};
      const stroke = { id: isId(k.id) ? k.id : rid(), c: hex(k.c), w: num(k.w, 1, 60, 3), a: num(k.a, 0.1, 1, 1), p: cleanPoints(k.p), by: ctx.name };
      if (stroke.p.length < 1) return null;
      if (s.strokes.some((x) => x.id === stroke.id)) return null;
      s.strokes.push(stroke);
      return { t, sectionId: s.id, stroke };
    }
    case 'wb.erase': {
      const s = S('whiteboard');
      const ids = new Set((Array.isArray(op.ids) ? op.ids : []).filter(isId).slice(0, 500));
      s.strokes = s.strokes.filter((x) => !ids.has(x.id));
      return { t, sectionId: s.id, ids: [...ids] };
    }
    case 'wb.clear': { const s = S('whiteboard'); s.strokes = []; return { t, sectionId: s.id }; }

    // ---- Pinnwand
    case 'pin.add': {
      const s = S('pinboard');
      if (s.items.length >= LIMITS.items) throw new Error('Pinnwand ist voll');
      const k = op.item || {};
      const kind = ['note', 'image', 'file'].includes(k.kind) ? k.kind : 'note';
      const item = {
        id: rid(), kind, x: num(k.x, 0, 4000, 40), y: num(k.y, 0, 3000, 40), w: num(k.w, 120, 800, kind === 'image' ? 280 : 220),
        color: color(k.color), title: str(k.title, 200), text: str(k.text, 5000), by: ctx.name,
      };
      if (kind !== 'note') {
        const a = cleanAttachment(k.file, b);
        if (!a) throw new Error('Datei fehlt');
        item.file = a;
      }
      s.items.push(item);
      return { t, sectionId: s.id, item };
    }
    case 'pin.update': {
      const s = S('pinboard');
      const it = findIn(s.items, op.id);
      const p = op.patch || {}; const out = {};
      if ('x' in p) out.x = it.x = num(p.x, 0, 4000, it.x);
      if ('y' in p) out.y = it.y = num(p.y, 0, 3000, it.y);
      if ('w' in p) out.w = it.w = num(p.w, 120, 800, it.w);
      if ('color' in p) out.color = it.color = color(p.color, it.color);
      if ('title' in p) out.title = it.title = str(p.title, 200);
      if ('text' in p) out.text = it.text = str(p.text, 5000);
      // nach vorne holen
      s.items = s.items.filter((x) => x !== it); s.items.push(it);
      return { t, sectionId: s.id, id: it.id, patch: out };
    }
    case 'pin.remove': {
      const s = S('pinboard');
      s.items = s.items.filter((x) => x.id !== op.id);
      return { t, sectionId: s.id, id: str(op.id, 64) };
    }

    // ---- Raster (Spalten × Zeilen mit Karten)
    case 'grid.col.add':
    case 'grid.row.add': {
      const s = S('grid');
      const list = t === 'grid.col.add' ? s.columns : s.rows;
      if (list.length >= (t === 'grid.col.add' ? LIMITS.cols : LIMITS.rows)) throw new Error('Limit erreicht');
      const e = { id: rid(), title: str(op.title, 120) };
      list.push(e);
      return { t, sectionId: s.id, entry: e };
    }
    case 'grid.col.update':
    case 'grid.row.update': {
      const s = S('grid');
      const e = findIn(t === 'grid.col.update' ? s.columns : s.rows, op.id);
      e.title = str(op.title, 120);
      return { t, sectionId: s.id, id: e.id, title: e.title };
    }
    case 'grid.col.remove':
    case 'grid.row.remove': {
      const s = S('grid');
      const isCol = t === 'grid.col.remove';
      const list = isCol ? s.columns : s.rows;
      if (list.length <= 1) throw new Error('Mindestens eine Spalte/Zeile bleibt');
      findIn(list, op.id);
      if (isCol) s.columns = s.columns.filter((x) => x.id !== op.id); else s.rows = s.rows.filter((x) => x.id !== op.id);
      s.cards = s.cards.filter((c) => (isCol ? c.col : c.row) !== op.id);
      return { t, sectionId: s.id, id: op.id };
    }
    case 'grid.col.move': {
      const s = S('grid');
      const i = s.columns.findIndex((x) => x.id === op.id);
      const j = op.dir === 'left' ? i - 1 : i + 1;
      if (i < 0 || j < 0 || j >= s.columns.length) return null;
      [s.columns[i], s.columns[j]] = [s.columns[j], s.columns[i]];
      return { t, sectionId: s.id, id: op.id, dir: op.dir === 'left' ? 'left' : 'right' };
    }
    case 'grid.card.add': {
      const s = S('grid');
      if (s.cards.length >= LIMITS.cards) throw new Error('Zu viele Karten');
      const k = op.card || {};
      findIn(s.columns, k.col); findIn(s.rows, k.row);
      const card = {
        id: rid(), col: k.col, row: k.row, order: Date.now(), title: str(k.title, 200) || 'Neue Karte', subtitle: str(k.subtitle, 200),
        text: str(k.text, 10000), color: color(k.color, 'white'), attachments: [], by: ctx.name,
      };
      s.cards.push(card);
      return { t, sectionId: s.id, card };
    }
    case 'grid.card.update': {
      const s = S('grid');
      const c = findIn(s.cards, op.id);
      const p = op.patch || {}; const out = {};
      for (const [k, max] of [['title', 200], ['subtitle', 200], ['text', 10000]]) if (k in p) out[k] = c[k] = str(p[k], max);
      if ('color' in p) out.color = c.color = color(p.color, c.color);
      if ('col' in p) { findIn(s.columns, p.col); out.col = c.col = p.col; }
      if ('row' in p) { findIn(s.rows, p.row); out.row = c.row = p.row; }
      if ('order' in p) out.order = c.order = num(p.order, -1e15, 1e15, c.order);
      if ('attachments' in p && Array.isArray(p.attachments)) {
        out.attachments = c.attachments = p.attachments.slice(0, LIMITS.attachments).map((a) => cleanAttachment(a, b)).filter(Boolean);
      }
      return { t, sectionId: s.id, id: c.id, patch: out };
    }
    case 'grid.card.remove': {
      const s = S('grid');
      s.cards = s.cards.filter((x) => x.id !== op.id);
      return { t, sectionId: s.id, id: str(op.id, 64) };
    }

    // ---- Text
    case 'text.add': {
      const s = S('text');
      if (s.blocks.length >= LIMITS.blocks) throw new Error('Zu viele Textblöcke');
      const kind = ['h1', 'h2', 'h3', 'p', 'list', 'todo'].includes(op.kind) ? op.kind : 'p';
      const wanted = isId(op.id) && !s.blocks.some((x) => x.id === op.id) ? op.id : rid();
      const block = { id: wanted, kind, text: str(op.text, 20000) };
      if (kind === 'todo') block.done = false;
      const i = s.blocks.findIndex((x) => x.id === op.afterId);
      s.blocks.splice(i < 0 ? s.blocks.length : i + 1, 0, block);
      return { t, sectionId: s.id, block, afterId: i < 0 ? null : op.afterId };
    }
    case 'text.update': {
      const s = S('text');
      const bl = findIn(s.blocks, op.id);
      const p = op.patch || {}; const out = {};
      if ('text' in p) out.text = bl.text = str(p.text, 20000);
      if ('kind' in p && ['h1', 'h2', 'h3', 'p', 'list', 'todo'].includes(p.kind)) out.kind = bl.kind = p.kind;
      if ('done' in p) out.done = bl.done = !!p.done;
      return { t, sectionId: s.id, id: bl.id, patch: out };
    }
    case 'text.remove': {
      const s = S('text');
      s.blocks = s.blocks.filter((x) => x.id !== op.id);
      if (!s.blocks.length) s.blocks.push({ id: rid(), kind: 'p', text: '' });
      return { t, sectionId: s.id, id: str(op.id, 64), blocks: s.blocks };
    }
    default:
      throw new Error('Unbekannte Operation');
  }
}

// ---------------------------------------------------------------- Gäste / Sitzungen
const sessions = new Map(); // token -> { scope: 'all' | boardId, name, exp }
const SESSION_MS = 7 * 24 * 3600 * 1000;
const loginFails = { global: [], byIp: new Map() };

function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
function getSession(req) {
  const tok = cookies(req).pb_session;
  if (!tok) return null;
  const s = sessions.get(tok);
  if (!s || s.exp < Date.now()) { sessions.delete(tok); return null; }
  return s;
}
function newSession(res, req, scope) {
  const tok = rid(32);
  sessions.set(tok, { scope, exp: Date.now() + SESSION_MS });
  const secure = req.headers['x-forwarded-proto'] === 'https' || !!req.headers['cf-visitor'] ? '; Secure' : '';
  res.setHeader('Set-Cookie', `pb_session=${tok}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${secure}`);
}
function clientIp(req) {
  return String(req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '');
}
function tooManyFails(ip) {
  const now = Date.now(); const win = 15 * 60 * 1000;
  loginFails.global = loginFails.global.filter((t) => now - t < win);
  const list = (loginFails.byIp.get(ip) || []).filter((t) => now - t < win);
  loginFails.byIp.set(ip, list);
  return list.length >= 8 || loginFails.global.length >= 60;
}
function noteFail(ip) {
  loginFails.global.push(Date.now());
  const l = loginFails.byIp.get(ip) || []; l.push(Date.now()); loginFails.byIp.set(ip, l);
}
setInterval(() => {
  const now = Date.now();
  for (const [k, s] of sessions) if (s.exp < now) sessions.delete(k);
  for (const [k, l] of loginFails.byIp) if (!l.some((t) => now - t < 15 * 60 * 1000)) loginFails.byIp.delete(k);
}, 10 * 60 * 1000).unref();

/** Ermittelt die Rechte für eine Anfrage. */
function context(req, kind) {
  if (kind === 'ingress') {
    const name = str(decodeHeader(req.headers['x-remote-user-display-name'] || req.headers['x-remote-user-name']), 60) || 'HA-Benutzer';
    return { owner: true, all: true, name };
  }
  const s = getSession(req);
  if (!s) return { owner: false, all: false, boardId: null, name: 'Gast' };
  return { owner: false, all: s.scope === 'all', boardId: s.scope === 'all' ? null : s.scope, name: 'Gast' };
}
function decodeHeader(v) {
  if (!v) return '';
  try { return decodeURIComponent(escape(String(v))); } catch (_) { return String(v); }
}
const canBoard = (ctx, id) => ctx.owner || ctx.all || ctx.boardId === id;

/** Schutz gegen Cross-Site-Anfragen: Origin muss zur eigenen Adresse passen. */
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // kein Browser-Cross-Site-Kontext
  let host;
  try { host = new URL(origin).host; } catch (_) { return false; }
  const allowed = [req.headers['x-forwarded-host'], req.headers.host].filter(Boolean).map((h) => String(h).split(',')[0].trim());
  return allowed.includes(host);
}

// ---------------------------------------------------------------- Dateien
const INLINE_TYPES = { 'image/png': 1, 'image/jpeg': 1, 'image/gif': 1, 'image/webp': 1, 'application/pdf': 0 };
function guessMime(name, declared) {
  const ext = path.extname(name).toLowerCase();
  const map = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
    '.pdf': 'application/pdf', '.txt': 'text/plain', '.csv': 'text/csv', '.zip': 'application/zip',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.stl': 'model/stl', '.3mf': 'model/3mf',
  };
  return map[ext] || (typeof declared === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(declared) && !/html|xml|javascript|svg/i.test(declared) ? declared : 'application/octet-stream');
}
function sniffImage(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.slice(0, 3).toString() === 'GIF') return 'image/gif';
  if (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'image/webp';
  return null;
}
function cleanName(n) {
  const s = String(n || 'datei').replace(/[\u0000-\u001f\u007f/\\]/g, '_').replace(/^\.+/, '').slice(0, 160);
  return s || 'datei';
}

// ---------------------------------------------------------------- Statische Dateien
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
};
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'";
function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
}

// ---------------------------------------------------------------- Echtzeit
const rooms = new Map(); // boardId -> Set(ws)
function broadcast(boardId, msg) {
  const set = rooms.get(boardId);
  if (!set) return;
  const data = JSON.stringify(msg);
  for (const ws of set) if (ws.readyState === 1) ws.send(data);
}
function presence(boardId) {
  const set = rooms.get(boardId);
  const people = set ? [...set].map((ws) => ({ id: ws.pbId, name: ws.pbName })) : [];
  broadcast(boardId, { type: 'presence', people });
}
function kickBoard(boardId, ownerOnly) {
  const set = rooms.get(boardId);
  if (!set) return;
  for (const ws of set) if (!ownerOnly || !ws.pbCtx.owner) ws.close(4403, 'Zugriff entzogen');
}

// ---------------------------------------------------------------- HTTP
function makeHandler(kind) {
  return async (req, res) => {
    try {
      securityHeaders(res);
      if (kind === 'ingress' && !DEV && req.socket.remoteAddress !== INGRESS_PROXY_IP && req.socket.remoteAddress !== '::ffff:' + INGRESS_PROXY_IP) {
        res.writeHead(403); res.end('Nur über Home Assistant Ingress erreichbar'); return;
      }
      const url = new URL(req.url, 'http://x');
      const p = url.pathname;

      if (req.method === 'GET' && STATIC[p]) {
        const [f, type] = STATIC[p];
        const data = await fsp.readFile(path.join(PUBLIC_DIR, f));
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
        res.end(data); return;
      }
      if (!p.startsWith('/api/')) { res.writeHead(404); res.end('Nicht gefunden'); return; }

      const ctx = context(req, kind);
      const mutating = req.method !== 'GET' && req.method !== 'HEAD';
      if (mutating && (!sameOrigin(req) || req.headers['x-pb'] !== '1')) { sendJson(res, 403, { error: 'Ungültige Herkunft' }); return; }

      // --- Sitzung / Anmeldung
      if (p === '/api/me' && req.method === 'GET') {
        sendJson(res, 200, {
          owner: ctx.owner, all: ctx.all, boardId: ctx.boardId || null, name: ctx.name,
          passwordLogin: !ctx.owner && !!OPT.guestPassword, publicUrl: OPT.publicUrl, maxUploadMb: OPT.maxUploadMb,
          canCreate: ctx.owner || (ctx.all && OPT.guestsCanCreateBoards),
        });
        return;
      }
      if (p === '/api/login' && req.method === 'POST') {
        if (kind === 'ingress') { sendJson(res, 200, { ok: true }); return; }
        const ip = clientIp(req);
        if (tooManyFails(ip)) { sendJson(res, 429, { error: 'Zu viele Versuche. Bitte 15 Minuten warten.' }); return; }
        const body = await readJson(req);
        if (body.boardId && body.key) {
          const b = boards.get(body.boardId);
          if (b && b.shareKey && safeEq(String(body.key), b.shareKey)) { newSession(res, req, b.id); sendJson(res, 200, { ok: true, boardId: b.id }); return; }
        } else if (body.password && OPT.guestPassword && safeEq(String(body.password), OPT.guestPassword)) {
          newSession(res, req, 'all'); sendJson(res, 200, { ok: true }); return;
        }
        noteFail(ip);
        await new Promise((r) => setTimeout(r, 600));
        sendJson(res, 401, { error: 'Link ungültig oder Passwort falsch' });
        return;
      }
      if (p === '/api/logout' && req.method === 'POST') {
        const tok = cookies(req).pb_session; if (tok) sessions.delete(tok);
        res.setHeader('Set-Cookie', 'pb_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
        sendJson(res, 200, { ok: true }); return;
      }

      // --- Boards
      if (p === '/api/boards' && req.method === 'GET') {
        if (!ctx.owner && !ctx.all) {
          if (ctx.boardId && boards.has(ctx.boardId)) { const b = boards.get(ctx.boardId); sendJson(res, 200, [{ id: b.id, title: b.title, updatedAt: b.updatedAt, sections: b.sections.length }]); return; }
          sendJson(res, 401, { error: 'Anmeldung nötig' }); return;
        }
        const list = [...boards.values()].sort((a, b) => b.updatedAt - a.updatedAt)
          .map((b) => ({ id: b.id, title: b.title, updatedAt: b.updatedAt, sections: b.sections.length, shared: !!b.shareKey }));
        sendJson(res, 200, list); return;
      }
      if (p === '/api/boards' && req.method === 'POST') {
        if (!(ctx.owner || (ctx.all && OPT.guestsCanCreateBoards))) { sendJson(res, 403, { error: 'Keine Berechtigung' }); return; }
        if (boards.size >= 500) { sendJson(res, 400, { error: 'Zu viele Boards' }); return; }
        const body = await readJson(req);
        const b = createBoard(body.title, body.template);
        await writeBoard(b);
        sendJson(res, 200, publicBoard(b, ctx)); return;
      }

      const m = p.match(/^\/api\/boards\/([A-Za-z0-9_-]{6,64})(\/.*)?$/);
      if (m) {
        const b = boards.get(m[1]);
        const sub = m[2] || '';
        if (!b || !canBoard(ctx, b.id)) { sendJson(res, ctx.owner || ctx.all || ctx.boardId ? 404 : 401, { error: 'Board nicht gefunden oder kein Zugriff' }); return; }

        if (sub === '' && req.method === 'GET') { sendJson(res, 200, publicBoard(b, ctx)); return; }
        if (sub === '' && req.method === 'DELETE') {
          if (!ctx.owner) { sendJson(res, 403, { error: 'Nur in Home Assistant möglich' }); return; }
          kickBoard(b.id, false);
          boards.delete(b.id);
          clearTimeout(saveTimers.get(b.id)); saveTimers.delete(b.id);
          await fsp.rm(path.join(BOARD_DIR, b.id + '.json'), { force: true });
          await fsp.rm(path.join(FILE_DIR, b.id), { recursive: true, force: true });
          sendJson(res, 200, { ok: true }); return;
        }
        if (sub === '/share' && (req.method === 'POST' || req.method === 'DELETE')) {
          if (!ctx.owner) { sendJson(res, 403, { error: 'Nur in Home Assistant möglich' }); return; }
          b.shareKey = req.method === 'POST' ? rid(24) : null;
          // alte Gast-Sitzungen dieses Boards ungültig machen
          for (const [k, s] of sessions) if (s.scope === b.id) sessions.delete(k);
          kickBoard(b.id, true);
          scheduleSave(b);
          sendJson(res, 200, { shareKey: b.shareKey }); return;
        }
        if (sub === '/files' && req.method === 'POST') {
          const name = cleanName(url.searchParams.get('name'));
          const declared = String(req.headers['content-type'] || '');
          const buf = await readBody(req, MAX_UPLOAD);
          if (!buf.length) { sendJson(res, 400, { error: 'Leere Datei' }); return; }
          let mime = guessMime(name, declared);
          const sniffed = sniffImage(buf);
          if (mime.startsWith('image/') && sniffed !== mime) mime = sniffed || 'application/octet-stream';
          const fileId = rid();
          const dir = path.join(FILE_DIR, b.id);
          await fsp.mkdir(dir, { recursive: true });
          await fsp.writeFile(path.join(dir, fileId), buf);
          b.files = b.files || {};
          b.files[fileId] = { name, mime, size: buf.length, by: ctx.name, at: Date.now() };
          scheduleSave(b);
          sendJson(res, 200, { fileId, name, mime, size: buf.length }); return;
        }
        const fm = sub.match(/^\/files\/([A-Za-z0-9_-]{6,64})$/);
        if (fm && req.method === 'GET') {
          const meta = (b.files || {})[fm[1]];
          if (!meta) { sendJson(res, 404, { error: 'Datei nicht gefunden' }); return; }
          const inline = INLINE_TYPES[meta.mime] === 1 && url.searchParams.get('dl') !== '1';
          const enc = encodeURIComponent(meta.name);
          res.writeHead(200, {
            'Content-Type': meta.mime,
            'Content-Length': meta.size,
            'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${enc}"; filename*=UTF-8''${enc}`,
            'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
            'Cache-Control': 'private, max-age=86400',
          });
          fs.createReadStream(path.join(FILE_DIR, b.id, fm[1])).on('error', () => res.destroy()).pipe(res);
          return;
        }
      }
      sendJson(res, 404, { error: 'Nicht gefunden' });
    } catch (e) {
      const code = e.code === 413 ? 413 : e.code === 400 ? 400 : 500;
      if (code === 500) console.error('[ERR]', e);
      if (!res.headersSent) sendJson(res, code, { error: code === 413 ? `Datei zu groß (max. ${OPT.maxUploadMb} MB)` : code === 400 ? 'Ungültige Anfrage' : 'Serverfehler' });
      else res.destroy();
    }
  };
}

function attachWs(server, kind) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const reject = (code) => { socket.write(`HTTP/1.1 ${code} Forbidden\r\nConnection: close\r\n\r\n`); socket.destroy(); };
    if (kind === 'ingress' && !DEV && req.socket.remoteAddress !== INGRESS_PROXY_IP && req.socket.remoteAddress !== '::ffff:' + INGRESS_PROXY_IP) return reject(403);
    if (!sameOrigin(req)) return reject(403);
    const url = new URL(req.url, 'http://x');
    if (url.pathname !== '/ws') return reject(404);
    const boardId = url.searchParams.get('board');
    const ctx = context(req, kind);
    if (!boards.has(boardId) || !canBoard(ctx, boardId)) return reject(403);
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.pbCtx = ctx; ws.pbBoard = boardId; ws.pbId = rid(6);
      ws.pbName = ctx.owner ? ctx.name : (str(url.searchParams.get('name'), 40).trim() || 'Gast');
      if (!ctx.owner) ctx.name = ws.pbName + ' (Gast)';
      ws.isAlive = true;
      if (!rooms.has(boardId)) rooms.set(boardId, new Set());
      rooms.get(boardId).add(ws);
      ws.send(JSON.stringify({ type: 'hello', you: ws.pbId, board: publicBoard(boards.get(boardId), ctx) }));
      presence(boardId);

      let tokens = 200; let last = Date.now();
      ws.on('pong', () => { ws.isAlive = true; });
      ws.on('message', (raw) => {
        // einfache Drosselung: max. ~100 Operationen/Sekunde
        const now = Date.now(); tokens = Math.min(200, tokens + (now - last) / 10); last = now;
        if (tokens < 1) return; tokens -= 1;
        let msg; try { msg = JSON.parse(raw.toString('utf8')); } catch (_) { return; }
        const b = boards.get(ws.pbBoard);
        if (!b) { ws.close(4404, 'Board gelöscht'); return; }
        if (msg.type === 'op') {
          try {
            const op = applyOp(b, msg.op, ws.pbCtx);
            if (op) { scheduleSave(b); broadcast(b.id, { type: 'op', op, from: ws.pbId, cid: str(msg.cid, 40) }); }
          } catch (e) {
            ws.send(JSON.stringify({ type: 'error', message: e.code === 404 ? 'Element existiert nicht mehr' : e.message, cid: str(msg.cid, 40) }));
          }
        } else if (msg.type === 'sync') {
          ws.send(JSON.stringify({ type: 'hello', you: ws.pbId, board: publicBoard(b, ws.pbCtx) }));
        }
      });
      ws.on('close', () => {
        const set = rooms.get(boardId);
        if (set) { set.delete(ws); if (!set.size) rooms.delete(boardId); }
        presence(boardId);
      });
    });
  });
  const iv = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false; ws.ping();
      // Gast-Sitzung widerrufen? Dann trennen.
      if (!ws.pbCtx.owner) {
        const b = boards.get(ws.pbBoard);
        if (!b || (!ws.pbCtx.all && !b.shareKey)) ws.close(4403, 'Zugriff entzogen');
      }
    }
  }, 30000);
  iv.unref();
}

// ---------------------------------------------------------------- Start
(async () => {
  await ensureDirs();
  await loadBoards();
  if (!boards.size) { const b = createBoard('Mein erstes Board'); await writeBoard(b); }

  const ingress = http.createServer(makeHandler('ingress'));
  attachWs(ingress, 'ingress');
  ingress.listen(INGRESS_PORT, () => console.log(`[INFO] Ingress auf Port ${INGRESS_PORT}`));

  const guest = http.createServer(makeHandler('guest'));
  attachWs(guest, 'guest');
  guest.listen(GUEST_PORT, () => console.log(`[INFO] Gastzugang auf Port ${GUEST_PORT} (${OPT.guestPassword ? 'Passwort aktiv' : 'nur Gastlinks'})`));

  for (const s of [ingress, guest]) { s.requestTimeout = 10 * 60 * 1000; s.headersTimeout = 30000; }

  const stop = async () => { console.log('[INFO] Beende, speichere…'); await flushAll(); process.exit(0); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
})().catch((e) => { console.error('[FATAL]', e); process.exit(1); });
