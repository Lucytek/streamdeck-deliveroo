'use strict';
// Deliveroo Tracker - plugin Stream Deck senza dipendenze esterne.
// Legge lo stato dell'ordine dalla pagina Deliveroo aperta in una finestra
// del browser dedicata (profilo separato), tramite la porta di debug locale.

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

const ACTION_UUID = 'dev.local.deliveroo-tracker.order';
const DEBUG_PORT = 9333;
const HOME_URL = 'https://deliveroo.it/it/';
const ORDERS_URL = 'https://deliveroo.it/it/orders';
const POLL_MS = 15000;          // lettura dello stato
const LIST_CHECK_MS = 60000;    // controllo di nuovi ordini nella lista ordini
const DONE_RETURN_MS = 10 * 60000; // dopo la consegna, ritorno alla lista ordini
const MIN_FRAME_MS = 80;        // velocità massima dell'animazione sul tasto
const DONE_STATUSES = new Set(['Consegnato', 'Annullato']);

let PLUGIN_DIR = path.resolve(__dirname, '..');
try { PLUGIN_DIR = fs.realpathSync(PLUGIN_DIR); } catch { /* keep as is */ }
const PROJECT_DIR = path.resolve(PLUGIN_DIR, '..');
const PROFILE_DIR = path.join(PROJECT_DIR, 'browser-profile');
const LOG_FILE = path.join(PROJECT_DIR, 'logs', 'tracker.log');
const LOGO_USER = path.join(PROJECT_DIR, 'logo.png');        // immagine scelta dall'utente (facoltativa)
const LOGO_CACHE = path.join(PROJECT_DIR, 'logo-cache.png'); // icona ufficiale scaricata dal sito

// ---------------------------------------------------------------- logging
function log(...parts) {
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    try {
      if (fs.statSync(LOG_FILE).size > 512 * 1024) fs.renameSync(LOG_FILE, LOG_FILE + '.old');
    } catch { /* no log yet */ }
    const line = `[${new Date().toISOString()}] ${parts.map(p => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ')}\n`;
    fs.appendFileSync(LOG_FILE, line);
  } catch { /* logging must never crash the plugin */ }
}

// ------------------------------------------------- minimal WebSocket client
class MiniWS extends EventEmitter {
  constructor(url) {
    super();
    this.buf = Buffer.alloc(0);
    this.frags = [];
    this.socket = null;
    const u = new URL(url);
    const req = http.request({
      host: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
        'Sec-WebSocket-Version': '13',
      },
    });
    req.on('upgrade', (res, socket, head) => {
      this.socket = socket;
      socket.on('data', d => { this.buf = Buffer.concat([this.buf, d]); this._parse(); });
      socket.on('close', () => this.emit('close'));
      socket.on('error', e => this.emit('error', e));
      this.emit('open');
      if (head && head.length) { this.buf = Buffer.concat([this.buf, head]); this._parse(); }
    });
    req.on('response', res => this.emit('error', new Error('handshake rifiutato: ' + res.statusCode)));
    req.on('error', e => this.emit('error', e));
    req.end();
  }

  _parse() {
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const op = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2); off = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        len = Number(b.readBigUInt64BE(2)); off = 10;
      }
      let mask = null;
      if (masked) {
        if (b.length < off + 4) return;
        mask = b.subarray(off, off + 4); off += 4;
      }
      if (b.length < off + len) return;
      const payload = Buffer.from(b.subarray(off, off + len));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      this.buf = b.subarray(off + len);

      if (op === 0x8) { this.close(); return; }
      if (op === 0x9) { this._send(0xA, payload); continue; }
      if (op === 0xA) continue;
      this.frags.push(payload);
      if (fin) {
        const msg = Buffer.concat(this.frags).toString('utf8');
        this.frags = [];
        this.emit('message', msg);
      }
    }
  }

  _send(op, payload) {
    if (!this.socket || this.socket.destroyed) return;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2); header[1] = 0x80 | len;
    } else if (len < 65536) {
      header = Buffer.alloc(4); header[1] = 0x80 | 126; header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10); header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = 0x80 | op;
    const mask = crypto.randomBytes(4);
    const body = Buffer.from(payload);
    for (let i = 0; i < body.length; i++) body[i] ^= mask[i % 4];
    this.socket.write(Buffer.concat([header, mask, body]));
  }

  send(text) { this._send(0x1, Buffer.from(String(text), 'utf8')); }

  close() {
    try { this._send(0x8, Buffer.alloc(0)); } catch { /* ignore */ }
    try { if (this.socket) this.socket.end(); } catch { /* ignore */ }
  }
}

// ------------------------------------------------------- browser (CDP) side
function httpJson(method, urlPath, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: DEBUG_PORT, path: urlPath, method, timeout: timeoutMs }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', c => { data += c; });
      res.on('end', () => { try { resolve(JSON.parse(data)); } catch { resolve(data); } });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

// Opens one DevTools session on a tab, runs fn(call) and closes it.
function cdpSession(wsUrl, fn, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const ws = new MiniWS(wsUrl);
    const pending = new Map();
    let nextId = 1;
    let done = false;
    const finish = (err, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ws.close();
      for (const p of pending.values()) p.reject(new Error('sessione chiusa'));
      pending.clear();
      if (err) reject(err); else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error('cdp timeout')), timeoutMs);
    const call = (method, params = {}) => {
      const pr = new Promise((res, rej) => {
        const id = nextId++;
        pending.set(id, { resolve: res, reject: rej });
        ws.send(JSON.stringify({ id, method, params }));
      });
      pr.catch(() => {}); // an abandoned call must not surface as an unhandled rejection
      return pr;
    };
    ws.on('error', e => finish(e));
    ws.on('close', () => finish(new Error('cdp chiuso')));
    ws.on('message', raw => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message)); else p.resolve(msg.result);
    });
    ws.on('open', () => {
      Promise.resolve().then(() => fn(call)).then(v => finish(null, v), e => finish(e));
    });
  });
}

async function evaluate(call, expression, awaitPromise = false) {
  const r = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error((d.exception && d.exception.description) || d.text || 'errore nella pagina');
  }
  return r.result ? r.result.value : null;
}

const cdpEvaluate = (wsUrl, expression, timeoutMs = 4000) =>
  cdpSession(wsUrl, call => evaluate(call, expression), timeoutMs);

// Runs in the page: text for the status, plus the URL of the status animation (a GIF).
const EXTRACT_JS = `(() => {
  const root = document.querySelector('main') || document.body;
  const heads = [...document.querySelectorAll('h1,h2,h3,[role="heading"]')]
    .map(e => (e.innerText || '').trim()).filter(Boolean).slice(0, 10);
  const gifs = [...document.querySelectorAll('img')]
    .map(e => String(e.currentSrc || e.src || ''))
    .filter(s => /^https:\\/\\/[^?#]+\\.gif(\\?|#|$)/i.test(s));
  // Only the order-status animation; other GIFs on the page are tracking pixels.
  const gif = gifs.find(s => /order-status|animation/i.test(s)) || '';
  return { url: location.href, title: document.title, heads, text: (root ? root.innerText : '').slice(0, 4000),
    gif: gif.split(/[?#]/)[0] };
})()`;

// Runs in a Deliveroo page: reads the orders list (same site, same login) without navigating.
// The order in progress links to its tracking page (/orders/<id>/status); past ones do not.
const ACTIVE_JS = `(async () => {
  const r = await fetch('/it/orders', { credentials: 'include', cache: 'no-store' });
  if (/\\/login/i.test(r.url)) return { login: true, active: null };
  const doc = new DOMParser().parseFromString(await r.text(), 'text/html');
  const done = /consegnat|annullat|rimborsat|delivered|cancel/i;
  const a = [...doc.querySelectorAll('a[href*="/orders/"]')].find(a =>
    /\\/orders\\/\\d+\\/status/.test(a.getAttribute('href') || '') && !done.test(a.textContent || ''));
  return { login: false, active: a ? new URL(a.getAttribute('href'), location.origin).href : null };
})()`;

const orderId = url => ((url || '').match(/\/orders\/(\d+)/) || [])[1] || null;

async function navigate(wsUrl, url) {
  await cdpSession(wsUrl, call => call('Page.navigate', { url }), 8000);
}

// Runs in the page: decodes the GIF and draws every frame, faded, behind the status text
// on a 144x144 canvas. Works on in-memory data only (no network, nothing added to the page).
const RENDER_FN = `async (b64, v) => {
  const S = 144;
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const dec = new ImageDecoder({ data: bytes.buffer, type: 'image/gif' });
  await dec.tracks.ready;
  await dec.completed;
  const n = dec.tracks.selectedTrack.frameCount;
  const step = Math.max(1, Math.ceil(n / v.maxFrames));
  const c = new OffscreenCanvas(S, S);
  const g = c.getContext('2d');
  const frames = [], delays = [];
  for (let i = 0; i < n; i++) {
    const { image } = await dec.decode({ frameIndex: i });
    const ms = Math.max(20, (image.duration || 100000) / 1000);
    if (i % step !== 0) { delays[delays.length - 1] += ms; image.close(); continue; }
    g.shadowColor = 'transparent'; g.shadowBlur = 0; g.shadowOffsetY = 0;
    g.globalAlpha = 1; g.fillStyle = v.color; g.fillRect(0, 0, S, S);
    const k = Math.max(S / image.displayWidth, S / image.displayHeight);
    const w = image.displayWidth * k, h = image.displayHeight * k;
    g.globalAlpha = v.fade;
    g.drawImage(image, (S - w) / 2, (S - h) / 2, w, h);
    image.close();
    g.globalAlpha = 1;
    g.textAlign = 'center'; g.fillStyle = '#ffffff';
    g.shadowColor = 'rgba(0,0,0,0.9)'; g.shadowBlur = 6; g.shadowOffsetY = 1;
    g.font = '700 ' + v.size + 'px "Segoe UI", Arial, sans-serif';
    v.lines.forEach((l, j) => g.fillText(l, S / 2, v.startY + j * 26));
    if (v.eta) { g.font = '800 ' + v.etaSize + 'px "Segoe UI", Arial, sans-serif'; g.fillText(v.eta, S / 2, 118); }
    const buf = new Uint8Array(await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer());
    let s = '';
    for (let o = 0; o < buf.length; o += 8192) s += String.fromCharCode.apply(null, buf.subarray(o, o + 8192));
    frames.push(btoa(s)); delays.push(ms);
  }
  return { frames, delays };
}`;

const GIF_HOSTS = /(^|\.)roocdn\.com$|(^|\.)deliveroo\.[a-z.]+$/i;
const gifCache = new Map(); // url -> base64 of the GIF file

// Downloads the status GIF (only from Deliveroo's own hosts, at most 3 MB) and caches it.
async function fetchGif(url) {
  if (gifCache.has(url)) return gifCache.get(url);
  const u = new URL(url);
  if (u.protocol !== 'https:' || !GIF_HOSTS.test(u.hostname)) throw new Error('host GIF non previsto: ' + u.hostname);
  const res = await fetch(u, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error('download GIF: ' + res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > 3 * 1024 * 1024 || buf.subarray(0, 3).toString('latin1') !== 'GIF') throw new Error('GIF non valida');
  if (gifCache.size > 12) gifCache.clear();
  gifCache.set(url, buf.toString('base64'));
  return gifCache.get(url);
}

// Returns { frames: [png base64], delays: [ms] }: the whole animation with the text already on it.
async function renderAnimation(wsUrl, gifUrl, view, timeoutMs = 30000) {
  const b64 = await fetchGif(gifUrl);
  const v = Object.assign({ fade: 0.45, maxFrames: 40 }, layout(view));
  return cdpSession(wsUrl, call =>
    evaluate(call, `(${RENDER_FN})(${JSON.stringify(b64)}, ${JSON.stringify(v)})`, true), timeoutMs);
}

const isDeliveroo = url => /^https?:\/\/([\w-]+\.)*deliveroo\.[a-z.]+\//i.test(url || '');
const isOrderPage = url => /\/orders?\/[\w-]+/i.test(url || '');

async function listDeliverooPages() {
  const targets = await httpJson('GET', '/json/list');
  if (!Array.isArray(targets)) return [];
  return targets.filter(t => t.type === 'page' && isDeliveroo(t.url));
}

function findBrowser() {
  const candidates = [
    path.join(process.env.LOCALAPPDATA || '', 'Programs\\Opera GX\\opera.exe'),
    'C:\\Program Files\\Opera GX\\opera.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  return candidates.find(p => p && fs.existsSync(p)) || null;
}

function launchBrowser(minimized) {
  const exe = findBrowser();
  if (!exe) { log('nessun browser trovato'); return false; }
  // One profile per browser: a profile created by Chrome must not be reused by Opera.
  const profileDir = `${PROFILE_DIR}-${path.basename(exe, '.exe')}`;
  fs.mkdirSync(profileDir, { recursive: true });
  const args = [
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    // keep the page working when the window is minimised or covered
    '--disable-backgrounding-occluded-windows',
    '--disable-features=CalculateNativeWinOcclusion',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    ORDERS_URL,
  ];
  const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
  child.on('error', e => log('errore avvio browser', String(e)));
  child.unref();
  log('browser avviato', exe, minimized ? '(ridotto a icona)' : '');
  // Opera ignores the usual "start minimised" hints, so minimise it through DevTools once it is up.
  if (minimized) minimizeWhenReady().catch(e => log('riduzione a icona non riuscita', String(e && e.message ? e.message : e)));
  return true;
}

async function minimizeWhenReady() {
  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 500));
    let ver, page;
    try {
      ver = await httpJson('GET', '/json/version');
      page = (await httpJson('GET', '/json/list')).find(t => t.type === 'page');
    } catch { continue; }
    if (!ver || !ver.webSocketDebuggerUrl || !page) continue;
    await cdpSession(ver.webSocketDebuggerUrl, async call => {
      const w = await call('Browser.getWindowForTarget', { targetId: page.id });
      await call('Browser.setWindowBounds', { windowId: w.windowId, bounds: { windowState: 'minimized' } });
    });
    return;
  }
  throw new Error('browser non raggiungibile');
}

// --------------------------------------------------------------------- logo
// Idle image: logo.png chosen by the user, otherwise the site's own icon (downloaded once).
function readLogo() {
  for (const file of [LOGO_USER, LOGO_CACHE]) {
    try {
      const buf = fs.readFileSync(file);
      if (buf.length > 100) return 'data:image/png;base64,' + buf.toString('base64');
    } catch { /* try next */ }
  }
  return null;
}

async function downloadLogo() {
  const headers = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36', accept: 'text/html,image/png,*/*' };
  const html = await (await fetch(HOME_URL, { headers })).text();
  const tag = (html.match(/<link[^>]+rel=["']apple-touch-icon[^"']*["'][^>]*>/i) || [])[0] || '';
  const href = (tag.match(/href=["']([^"']+)["']/i) || [])[1];
  if (!href) throw new Error('icona non trovata nella pagina');
  const res = await fetch(new URL(href, HOME_URL), { headers });
  if (!res.ok) throw new Error('download icona: ' + res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 100 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('il file scaricato non è un PNG');
  fs.writeFileSync(LOGO_CACHE, buf);
  log('logo scaricato', String(href), buf.length);
}

// ------------------------------------------------------------ status parsing
const STATUS_RULES = [
  { re: /annullat|cancell?ed|rimborsat/i, label: 'Annullato', color: '#b91c1c' },
  { re: /consegnato|delivered|buon appetito|enjoy your/i, label: 'Consegnato', color: '#166534' },
  { re: /sta arrivando|in arrivo|nelle vicinanze|è qui|e' qui|is nearby|has arrived|arriving/i, label: 'In arrivo', color: '#15803d' },
  { re: /in consegna|ha ritirato|in viaggio|sta portando|on (its|the|their) way|picked up|heading to you/i, label: 'In consegna', color: '#1d4ed8' },
  { re: /prepara|in preparazione|preparing|being prepared|cucinando/i, label: 'In preparazione', color: '#c2410c' },
  { re: /confermat|accettat|accepted|confirmed/i, label: 'Confermato', color: '#a16207' },
  { re: /in attesa|ricevuto|waiting|received|pending/i, label: 'In attesa', color: '#57534e' },
];

function findEta(text) {
  if (!text) return '';
  const mins = text.match(/\b(\d{1,3})\s*(?:[-–—]\s*(\d{1,3})\s*)?min/i);
  if (mins) return mins[2] ? `${mins[1]}-${mins[2]} min` : `${mins[1]} min`;
  const range = text.match(/\b([01]?\d|2[0-3])[:.]([0-5]\d)\s*[-–—]\s*([01]?\d|2[0-3])[:.]([0-5]\d)\b/);
  if (range) return `${range[1]}:${range[2]}-${range[3]}:${range[4]}`;
  const single = text.match(/\b([01]?\d|2[0-3])[:.]([0-5]\d)\b/);
  if (single) return `${single[1]}:${single[2]}`;
  return '';
}

function matchStatus(text) {
  if (!text) return null;
  return STATUS_RULES.find(r => r.re.test(text)) || null;
}

// data: { url, title, heads[], text }
function parseOrder(data) {
  if (!data || !isOrderPage(data.url)) {
    return { kind: 'noorder', status: 'Nessun ordine', eta: '', color: '#3f3f46' };
  }
  const heads = (data.heads || []).join('\n');
  // Headings describe the current step; the body may list every step of the timeline.
  const rule = matchStatus(heads) || matchStatus(data.title) || matchStatus(data.text);
  const eta = findEta(heads) || findEta(data.text);
  if (rule) {
    const done = rule.label === 'Consegnato' || rule.label === 'Annullato';
    return { kind: 'order', status: rule.label, eta: done ? '' : eta, color: rule.color };
  }
  const fallback = (data.heads && data.heads[0]) || 'Ordine';
  return { kind: 'order', status: fallback, eta, color: '#0f766e' };
}

// ---------------------------------------------------------------- rendering
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));

function wrap(text, max, maxLines) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = '';
  for (const w of words) {
    if (!cur) cur = w;
    else if ((cur + ' ' + w).length <= max) cur += ' ' + w;
    else { lines.push(cur); cur = w; }
  }
  if (cur) lines.push(cur);
  const out = lines.slice(0, maxLines).map(l => (l.length > max ? l.slice(0, max - 1) + '…' : l));
  if (lines.length > maxLines) out[maxLines - 1] = out[maxLines - 1].slice(0, max - 1) + '…';
  return out;
}

// Text layout shared by the SVG renderer and the in-page canvas renderer.
function layout(view) {
  const lines = wrap(view.status || '', 13, 2);
  const longest = Math.max(1, ...lines.map(l => l.length));
  const eta = view.eta || '';
  return {
    color: view.color || '#3f3f46',
    lines,
    size: Math.min(22, Math.floor(130 / (longest * 0.6))),
    eta,
    etaSize: eta.length > 7 ? 22 : 36,
    startY: eta ? (lines.length > 1 ? 38 : 50) : (lines.length > 1 ? 62 : 80),
  };
}

function keySvg(view) {
  const v = layout(view);
  const font = 'text-anchor="middle" fill="#ffffff" font-family="Segoe UI, Arial, sans-serif"';
  const statusSvg = v.lines.map((l, i) =>
    `<text x="72" y="${v.startY + i * 26}" font-size="${v.size}" font-weight="700" ${font}>${esc(l)}</text>`).join('');
  const etaSvg = v.eta ? `<text x="72" y="118" font-size="${v.etaSize}" font-weight="800" ${font}>${esc(v.eta)}</text>` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144">`
    + `<rect width="144" height="144" fill="${v.color}"/>${statusSvg}${etaSvg}</svg>`;
}

const svgDataUri = svg => 'data:image/svg+xml;base64,' + Buffer.from(svg, 'utf8').toString('base64');

// --------------------------------------------------------------- demo mode
const DEMO = [
  { kind: 'order', status: 'Confermato', eta: '35 min', color: '#a16207' },
  { kind: 'order', status: 'In preparazione', eta: '25 min', color: '#c2410c' },
  { kind: 'order', status: 'In consegna', eta: '12 min', color: '#1d4ed8' },
  { kind: 'order', status: 'In arrivo', eta: '2 min', color: '#15803d' },
  { kind: 'order', status: 'Consegnato', eta: '', color: '#166534' },
];

// --------------------------------------------------------- Stream Deck side
function main(argv) {
  const arg = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const port = arg('-port');
  const pluginUUID = arg('-pluginUUID');
  const registerEvent = arg('-registerEvent');

  const contexts = new Map(); // context -> settings
  let lastImage = '';
  let lastRaw = '';
  let demoStep = 0;
  let demoTimer = null;
  let polling = false;
  let anim = null; // { key, frames, delays, i, timer } while an animation is playing on the key

  function stopAnim() {
    if (anim && anim.timer) clearTimeout(anim.timer);
    anim = null;
  }

  function playAnim(key, frames, delays) {
    stopAnim();
    const a = { key, frames, delays, i: 0, timer: null };
    anim = a;
    const tick = () => {
      if (anim !== a) return;
      pushImage('data:image/png;base64,' + a.frames[a.i], false);
      const wait = Math.max(MIN_FRAME_MS, a.delays[a.i] || 100);
      a.i = (a.i + 1) % a.frames.length;
      if (a.frames.length > 1) a.timer = setTimeout(tick, wait);
    };
    tick();
  }

  const sd = new MiniWS(`ws://127.0.0.1:${port}`);
  const send = obj => sd.send(JSON.stringify(obj));

  function pushImage(image, force) {
    if (!force && image === lastImage) return;
    lastImage = image;
    for (const context of contexts.keys()) {
      send({ event: 'setTitle', context, payload: { title: '', target: 0 } });
      send({ event: 'setImage', context, payload: { image, target: 0 } });
    }
  }

  // Idle (no order / browser closed) shows the logo; an order shows status text on its colour.
  function show(view, force) {
    stopAnim();
    if (view.kind === 'noorder' || view.kind === 'off') {
      const logo = readLogo();
      if (logo) { pushImage(logo, force); return; }
    }
    pushImage(svgDataUri(keySvg(view)), force);
  }

  const demoOn = () => [...contexts.values()].some(s => s && s.demo);
  // Opt-in: by default the Deliveroo window opens only when the key is pressed.
  const autoStartOn = () => [...contexts.values()].some(s => s && s.autoStart === true);
  const LOGIN_VIEW = { kind: 'login', status: 'Accedi a Deliveroo', eta: '', color: '#57534e' };
  let launchedOnce = false;
  let lastListCheck = 0;
  let doneSince = 0;
  let loginNeeded = false;

  function syncDemo() {
    if (demoOn() && !demoTimer) {
      demoStep = 0;
      show(DEMO[0], true);
      demoTimer = setInterval(() => { demoStep = (demoStep + 1) % DEMO.length; show(DEMO[demoStep], true); }, 4000);
    } else if (!demoOn() && demoTimer) {
      clearInterval(demoTimer); demoTimer = null;
      poll(true);
    }
  }

  async function poll(force) {
    if (polling || !contexts.size || demoOn()) return;
    polling = true;
    try {
      let pages;
      try {
        pages = await listDeliverooPages();
      } catch {
        // Dedicated window not running: open it at plugin start only if the user opted in.
        if (autoStartOn() && !launchedOnce) {
          launchedOnce = true;
          launchBrowser(true);
          setTimeout(() => poll(true), 8000);
        }
        show({ kind: 'off', status: 'Deliveroo', eta: '', color: '#134e4a' }, force);
        return;
      }
      launchedOnce = true;
      const page = pages.find(p => isOrderPage(p.url)) || pages[0];
      if (!page) { show(parseOrder(null), force); return; }
      const ws = page.webSocketDebuggerUrl;

      let data = null;
      let view = parseOrder(null);
      if (isOrderPage(page.url)) {
        data = await cdpEvaluate(ws, EXTRACT_JS);
        view = parseOrder(data);
        const raw = JSON.stringify({ url: data && data.url, heads: data && data.heads, gif: data && data.gif });
        if (raw !== lastRaw) {
          lastRaw = raw;
          // Only what is needed to tune the status detection; never the full page text.
          log('pagina', { url: data && data.url, title: data && data.title, heads: (data && data.heads || []).slice(0, 3),
            gif: data && data.gif, view });
        }
      }

      // No order in progress on screen: look for one in the orders list and open it.
      const finished = view.kind !== 'order' || DONE_STATUSES.has(view.status);
      if (finished) {
        const now = Date.now();
        if (force || now - lastListCheck >= LIST_CHECK_MS) {
          lastListCheck = now;
          const r = await cdpSession(ws, call => evaluate(call, ACTIVE_JS, true), 20000);
          if (r && r.login !== loginNeeded) log(r.login ? 'accesso a Deliveroo richiesto' : 'accesso a Deliveroo ok');
          loginNeeded = !!(r && r.login);
          if (r && r.active && orderId(r.active) !== orderId(page.url)) {
            log('ordine in corso trovato, apro il tracking', orderId(r.active));
            doneSince = 0;
            await navigate(ws, r.active);
            setTimeout(() => poll(true), 5000);
            return;
          }
        }
        if (view.kind === 'order') {
          // Delivered or cancelled: show it for a while, then go back to the list for the next order.
          if (!doneSince) doneSince = now;
          if (now - doneSince >= DONE_RETURN_MS) {
            doneSince = 0;
            log('ordine concluso, torno alla lista ordini');
            await navigate(ws, ORDERS_URL);
            show(parseOrder(null), true);
            return;
          }
        } else {
          doneSince = 0;
          show(loginNeeded ? LOGIN_VIEW : view, force);
          return;
        }
      } else {
        doneSince = 0;
      }

      if (!data.gif) { show(view, force); return; }

      // Same status, ETA and GIF as the animation already playing: nothing to do.
      const key = JSON.stringify([data.gif, view.status, view.eta, view.color]);
      if (anim && anim.key === key && !force) return;
      try {
        const r = await renderAnimation(ws, data.gif, view);
        if (!r || !r.frames || !r.frames.length) throw new Error('nessun fotogramma');
        if (demoOn() || !contexts.size) return;
        lastImage = '';
        playAnim(key, r.frames, r.delays);
      } catch (e) {
        log('animazione non disponibile', String(e && e.message ? e.message : e));
        // Keep the animation already playing (minutes may lag one cycle) rather than flicker to text.
        if (!anim) show(view, force);
      }
    } catch (e) {
      log('errore poll', String(e && e.message ? e.message : e));
    } finally {
      polling = false;
    }
  }

  async function onKeyDown() {
    if (demoOn()) return;
    let pages = null;
    try { pages = await listDeliverooPages(); } catch { /* browser not running */ }
    if (pages === null) {
      // First press starts tracking in the background; a second press shows the window.
      launchedOnce = true;
      launchBrowser(true);
      setTimeout(() => poll(true), 8000);
      return;
    }
    const page = pages.find(p => isOrderPage(p.url)) || pages[0];
    try {
      if (page) await httpJson('GET', `/json/activate/${page.id}`);
      else await httpJson('PUT', `/json/new?${encodeURI(ORDERS_URL)}`);
    } catch (e) { log('errore keyDown', String(e)); }
    poll(true);
  }

  sd.on('open', () => {
    send({ event: registerEvent, uuid: pluginUUID });
    log('plugin connesso a Stream Deck');
    setInterval(() => poll(false), POLL_MS);
    if (!readLogo()) {
      downloadLogo().then(() => { lastImage = ''; poll(true); }, e => log('logo non scaricato', String(e && e.message ? e.message : e)));
    }
  });
  sd.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.action && msg.action !== ACTION_UUID) return;
    switch (msg.event) {
      case 'willAppear':
        contexts.set(msg.context, (msg.payload && msg.payload.settings) || {});
        lastImage = '';
        if (demoOn()) syncDemo(); else poll(true);
        break;
      case 'willDisappear':
        contexts.delete(msg.context);
        syncDemo();
        break;
      case 'didReceiveSettings':
        contexts.set(msg.context, (msg.payload && msg.payload.settings) || {});
        syncDemo();
        break;
      case 'keyDown':
        onKeyDown();
        break;
      default:
        break;
    }
  });
  sd.on('error', e => log('errore Stream Deck', String(e)));
  sd.on('close', () => { log('Stream Deck ha chiuso la connessione'); process.exit(0); });
}

process.on('uncaughtException', e => log('uncaughtException', String(e && e.stack ? e.stack : e)));
process.on('unhandledRejection', e => log('unhandledRejection', String(e && e.stack ? e.stack : e)));

if (process.argv.includes('-port')) main(process.argv);

module.exports = {
  MiniWS, parseOrder, findEta, keySvg, wrap, layout, cdpEvaluate, cdpSession, renderAnimation, fetchGif,
  httpJson, isOrderPage, isDeliveroo, downloadLogo, launchBrowser, orderId, ACTIVE_JS, readLogo, EXTRACT_JS, DEBUG_PORT, LOGO_CACHE,
};
