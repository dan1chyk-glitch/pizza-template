#!/usr/bin/env node
'use strict';

/**
 * Pizza ordering — веб-замовлення (шаблон).
 * Без залежностей: Node 22+ (node:http + node:sqlite).
 *
 * ENV:
 *   PORT                — порт (Railway підставляє автоматично)
 *   TELEGRAM_BOT_TOKEN  — токен бота від @BotFather (необов'язково)
 *   TELEGRAM_CHAT_ID    — ID групи/чату, куди падають замовлення
 *   ADMIN_TOKEN         — пароль для /admin (за замовчуванням випадковий)
 *   TZ                  — часовий пояс для часу замовлень (Europe/Kyiv)
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 3000);
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const CHAT_ID = process.env.TELEGRAM_CHAT_ID || '';
const WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET || '';
const PREP_MINUTES = Number(process.env.PREP_MINUTES || 15);
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || crypto.randomBytes(8).toString('hex');

const menu = JSON.parse(fs.readFileSync(path.join(ROOT, 'menu.json'), 'utf8'));
if (process.env.STORE_NAME) menu.store.name = process.env.STORE_NAME;
if (process.env.STORE_ADDRESS) menu.store.address = process.env.STORE_ADDRESS;
if (process.env.STORE_HOURS) menu.store.hours = process.env.STORE_HOURS;
const PRICE = new Map(menu.pizzas.map(p => [p.id, p.price]));
const PIZZA = new Map(menu.pizzas.map(p => [p.id, p]));

function kyivDateStr(ts = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ts));
}
function isPromoActive(p, ts = Date.now()) {
  if (!p.promo) return false;
  const d = kyivDateStr(ts);
  return d >= p.promo.from && d <= p.promo.to;
}
function priceOf(p, ts = Date.now()) {
  return isPromoActive(p, ts) && p.promo.price != null ? p.promo.price : p.price;
}

const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const db = new DatabaseSync(path.join(dataDir, 'orders.db'));
db.exec(`
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  comment TEXT NOT NULL DEFAULT '',
  pickup TEXT NOT NULL DEFAULT 'asap',
  items TEXT NOT NULL,
  total INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'new',
  public_token TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created_at);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);

try { db.exec("ALTER TABLE orders ADD COLUMN public_token TEXT NOT NULL DEFAULT ''"); } catch {}
try { db.exec("ALTER TABLE orders ADD COLUMN eta TEXT NOT NULL DEFAULT ''"); } catch {}
try { db.exec("ALTER TABLE orders ADD COLUMN lunch INTEGER NOT NULL DEFAULT 0"); } catch {}
try { db.exec("ALTER TABLE orders ADD COLUMN tg_message_id INTEGER NOT NULL DEFAULT 0"); } catch {}
db.exec(`CREATE TABLE IF NOT EXISTS client_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL,
  sender TEXT NOT NULL DEFAULT 'shop',
  text TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pending_replies (
  message_id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL,
  created_at TEXT NOT NULL
);`);

const statements = {
  insert: db.prepare(`INSERT INTO orders (created_at, name, phone, comment, pickup, items, total, public_token)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
  list: db.prepare(`SELECT * FROM orders ORDER BY id DESC LIMIT 100`),
  byId: db.prepare(`SELECT * FROM orders WHERE id = ?`),
  setStatus: db.prepare(`UPDATE orders SET status = ? WHERE id = ?`),
  setEta: db.prepare(`UPDATE orders SET eta = ? WHERE id = ?`),
  setLunch: db.prepare(`UPDATE orders SET lunch = 1 WHERE id = ?`),
  setTgMessage: db.prepare(`UPDATE orders SET tg_message_id = ? WHERE id = ?`),
  insertClientMsg: db.prepare(`INSERT INTO client_messages (order_id, sender, text, created_at) VALUES (?, ?, ?, ?)`),
  clientMsgs: db.prepare(`SELECT * FROM client_messages WHERE order_id = ? ORDER BY id ASC`),
  insertPending: db.prepare(`INSERT INTO pending_replies (message_id, order_id, created_at) VALUES (?, ?, ?)`),
  findPending: db.prepare(`SELECT * FROM pending_replies WHERE message_id = ?`),
  deletePending: db.prepare(`DELETE FROM pending_replies WHERE message_id = ?`),
  active: db.prepare(`SELECT * FROM orders WHERE status != 'done' ORDER BY id DESC LIMIT 25`),
  getSetting: db.prepare(`SELECT value FROM settings WHERE key = ?`),
  setSetting: db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`),
};

// ---------- helpers ----------
const nowKyiv = () => new Date().toLocaleString('uk-UA', { timeZone: 'Europe/Kyiv', hour12: false });

const kyivTime = (iso) => iso ? new Date(iso).toLocaleTimeString('uk-UA', { timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit' }) : '';
const LUNCH_FROM = 15, LUNCH_TO = 16;
function kyivParts(ts = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date(ts));
  const m = {}; for (const p of parts) m[p.type] = p.value;
  return { y: +m.year, mo: +m.month, d: +m.day, h: +m.hour % 24, mi: +m.minute };
}
function kyivOffsetMinutes(ts = Date.now()) {
  const p = kyivParts(ts);
  return Math.round((Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi) - ts) / 60000);
}
function kyivTodayAt(hour, minute) {
  const p = kyivParts();
  const guess = Date.UTC(p.y, p.mo - 1, p.d, hour, minute);
  return new Date(guess - kyivOffsetMinutes(guess) * 60000).toISOString();
}
function isLunchBreak(ts = Date.now()) {
  const p = kyivParts(ts);
  const m = p.h * 60 + p.mi;
  return m >= LUNCH_FROM * 60 && m < LUNCH_TO * 60;
}
function orderUnits(order) {
  const arr = typeof order.items === 'string' ? JSON.parse(order.items) : order.items;
  return (arr || []).reduce((s, i) => s + (Number(i.qty) || 0), 0);
}


function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('payload too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}

function validItems(items) {
  if (!Array.isArray(items) || items.length === 0 || items.length > 30) return null;
  const clean = [];
  for (const it of items) {
    const id = String(it?.id || '');
    const qty = Number(it?.qty);
    if (!PRICE.has(id) || !Number.isInteger(qty) || qty < 1 || qty > 50) return null;
    clean.push({ id, qty });
  }
  return clean;
}

// ---------- Telegram ----------
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function statusKeyboard(orderId, status, withReply) {
  const rows = [];
  if (status !== 'done') {
    if (status === 'accepted') {
      rows.push([{ text: '🍕 Готово', callback_data: `st:${orderId}:done` }]);
    } else {
      rows.push([
        { text: '✅ Прийнято', callback_data: `st:${orderId}:accepted` },
        { text: '🍕 Готово', callback_data: `st:${orderId}:done` },
      ]);
    }
  }
  if (withReply) rows.push([{ text: '💬 Відповісти на коментар', callback_data: `rp:${orderId}` }]);
  return { inline_keyboard: rows };
}

function orderText(order) {
  const lines = (typeof order.items === 'string' ? JSON.parse(order.items) : order.items).map(i => {
    const p = menu.pizzas.find(x => x.id === i.id);
    return `• ${escapeHtml(p.name)} × ${i.qty} — ${priceOf(p) * i.qty} ₴`;
  });
  const statusLabel = order.status === 'accepted' ? '✅ Прийнято'
    : order.status === 'done' ? '🍕 Готово'
    : '';
  return [
    `🍕 <b>Замовлення №${order.id}</b>`,
    `🕒 ${escapeHtml(order.created_at)} (Київ)`,
    '',
    ...lines,
    '',
    `<b>Разом: ${order.total} ₴</b>`,
    `Самовивіз: ${escapeHtml(menu.store.address)}`,
    order.name ? `Ім'я: ${escapeHtml(order.name)}` : '',
    order.phone ? `Телефон: ${escapeHtml(order.phone)}` : 'Телефон: не вказано',
    order.comment ? `Коментар: ${escapeHtml(order.comment)}` : '',
    statusLabel ? `\n<b>Статус: ${statusLabel}</b>` : '',
    order.lunch ? '🕐 Замовлено під час обідньої перерви (15:00–16:00)' : '',
    order.eta && (order.status === 'accepted' || order.status === 'new')
      ? `⏱ Готово орієнтовно о ${kyivTime(order.eta)} (${orderUnits(order)} × ${PREP_MINUTES} хв` + (order.lunch ? ', після обідньої перерви)' : ')')
      : '',
  ].filter(Boolean).join('\n');
}

async function tg(method, payload) {
  if (!BOT_TOKEN) return null;
  try {
    const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });
    return await r.json();
  } catch (e) {
    console.error(`telegram ${method} failed:`, e.message);
    return null;
  }
}

async function notifyTelegram(order) {
  if (!BOT_TOKEN || !CHAT_ID) return false;
  const res = await tg('sendMessage', {
    chat_id: CHAT_ID,
    text: orderText(order),
    parse_mode: 'HTML',
    reply_markup: statusKeyboard(order.id, order.status || 'new', Boolean(order.comment)),
  });
  if (res && res.ok && order.id && res.result && res.result.message_id) {
    statements.setTgMessage.run(res.result.message_id, order.id);
    console.log('[notify] card', order.id, res.result.message_id);
  }
  return Boolean(res && res.ok);
}


function boardText(rows) {
  if (!rows.length) return '🍕 <b>Активні замовлення</b>\n\n✅ Немає активних замовлень';
  const lines = rows.map(o => {
    const items = (typeof o.items === 'string' ? JSON.parse(o.items) : o.items)
      .map(i => { const p = menu.pizzas.find(x => x.id === i.id); return (p ? p.name : i.id) + '×' + i.qty; }).join(', ');
    const st = o.status === 'accepted' ? '👨‍🍳 Готуємо' : '⏳ Очікує';
    const eta = o.eta ? ' · до ' + kyivTime(o.eta) : '';
    return '<b>#' + o.id + '</b> ' + String(o.created_at).slice(-5) + ' · ' + st + eta + '\n' + escapeHtml(items);
  });
  return '🍕 <b>Активні замовлення</b> (' + rows.length + ')\n\n' + lines.join('\n');
}

async function ensurePinned(mid) {
  if (!BOT_TOKEN || !CHAT_ID) return;
  const p = statements.getSetting.get('board_pinned');
  if (p && p.value === '1') return;
  const pin = await tg('pinChatMessage', { chat_id: CHAT_ID, message_id: Number(mid), disable_notification: true });
  if (pin && pin.ok) { statements.setSetting.run('board_pinned', '1'); return; }
  console.error('pin board failed:', JSON.stringify(pin).slice(0, 200));
}

async function updateBoard() {
  if (!BOT_TOKEN || !CHAT_ID) return;
  const rows = statements.active.all();
  const text = boardText(rows);
  const stored = statements.getSetting.get('board_message_id');
  if (stored && stored.value) {
    const r = await tg('editMessageText', { chat_id: CHAT_ID, message_id: Number(stored.value), text, parse_mode: 'HTML' });
    if (r && (r.ok || String(r.description || '').includes('not modified'))) { await ensurePinned(stored.value); return; }
  }
  const sent = await tg('sendMessage', { chat_id: CHAT_ID, text, parse_mode: 'HTML', disable_notification: true });
  if (sent && sent.ok) {
    const mid = sent.result.message_id;
    statements.setSetting.run('board_message_id', String(mid));
    await ensurePinned(mid);
  } else {
    console.error('board send failed:', JSON.stringify(sent).slice(0, 200));
  }
}

async function handleTelegramUpdate(update) {
  const msg = update && update.message;
  if (msg && msg.text && msg.reply_to_message) {
    const pending = statements.findPending.get(msg.reply_to_message.message_id);
    if (pending) {
      const text = String(msg.text).trim().slice(0, 1000);
      if (text) {
        statements.insertClientMsg.run(pending.order_id, 'shop', text, nowKyiv());
        statements.deletePending.run(pending.message_id);
        await tg('sendMessage', {
          chat_id: msg.chat.id,
          text: '✅ Відповідь для клієнта по замовленню #' + pending.order_id + ' надіслана. Він побачить її на сторінці статусу.',
          reply_to_message_id: msg.message_id,
        });
      }
    }
    return;
  }
  const cq = update && update.callback_query;
  if (!cq || !cq.data) return;
  if (String(cq.data).startsWith('rp:')) {
    const oid = Number(String(cq.data).slice(3));
    const ord = Number.isInteger(oid) ? statements.byId.get(oid) : null;
    if (!ord) { await tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Замовлення не знайдено' }); return; }
    await tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Відповідай на це повідомлення нижче 👇' });
    const sent = await tg('sendMessage', {
      chat_id: cq.message ? cq.message.chat.id : CHAT_ID,
      text: '💬 Відповідь клієнту по замовленню #' + oid + (ord.comment ? '\nКоментар клієнта: ' + escapeHtml(ord.comment) : '') + '\n\nНапиши відповідь реплаєм (відповіддю) на це повідомлення:',
      parse_mode: 'HTML',
      reply_markup: { force_reply: true, input_field_placeholder: 'Відповідь клієнту…', selective: true },
    });
    if (sent && sent.ok) { statements.insertPending.run(sent.result.message_id, oid, nowKyiv()); console.log('[reply] prompt', sent.result.message_id, 'order', oid); }
    return;
  }
  const [tag, idStr, status] = String(cq.data).split(':');
  const id = Number(idStr);
  if (tag !== 'st' || !Number.isInteger(id) || (status !== 'accepted' && status !== 'done')) return;
  const order = statements.byId.get(id);
  if (!order) {
    await tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Замовлення не знайдено' });
    return;
  }
  if (order.status === 'done') {
    await tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Замовлення вже готове' });
    return;
  }
  const progressed = order.status === 'new' || (order.status === 'accepted' && status === 'done');
  if (!progressed) {
    await tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Вже прийнято' });
    return;
  }
  statements.setStatus.run(status, id);
  if (status === 'accepted' && !order.eta) {
    const units = Math.max(1, orderUnits(order));
    statements.setEta.run(new Date(Date.now() + PREP_MINUTES * units * 60000).toISOString(), id);
  }
  const updated = statements.byId.get(id);
  await tg('answerCallbackQuery', {
    callback_query_id: cq.id,
    text: status === 'accepted' ? 'Прийнято в роботу ✅' : 'Готово 🍕',
  });
  if (cq.message) {
    await tg('editMessageText', {
      chat_id: cq.message.chat.id,
      message_id: cq.message.message_id,
      text: orderText(updated),
      parse_mode: 'HTML',
      reply_markup: statusKeyboard(id, status, Boolean(updated.comment)),
    });
  }
  await updateBoard();
}

// ---------- HTML ----------
function page(title, body) {
  return `<!doctype html><html lang="uk"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
:root{--red:#d32f2f;--green:#1f8a3b;--brand:#ffd21f;--dark:#161616;--bg:#fffdf6;}
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--dark)}
header{background:var(--brand);color:#111;padding:16px;border-bottom:4px solid var(--red)}
header h1{margin:0;font-size:22px;font-weight:900;letter-spacing:.2px}
header p{margin:6px 0 0;font-size:13px;color:#3a3a3a}
main{max-width:1050px;margin:0 auto;padding:14px}
.grid{display:grid;gap:14px;grid-template-columns:repeat(auto-fill,minmax(240px,1fr))}
.card{background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 2px 10px rgba(0,0,0,.07);display:flex;flex-direction:column}
.pic{height:170px;display:flex;align-items:center;justify-content:center;font-size:46px;color:#fff;font-weight:800;overflow:hidden;background:#f6ecdc}
.pic img{width:100%;height:100%;object-fit:contain;display:block;background:#fff;transition:transform .25s}
.card:hover .pic img{transform:scale(1.04)}
.card .body{padding:14px;display:flex;flex-direction:column;gap:8px;flex:1}
.card h3{margin:0;font-size:18px;font-weight:800}
.card .meta{font-size:12px;color:#777}
.card .ing{font-size:12px;color:#555;line-height:1.35;flex:1}
.row{display:flex;align-items:center;justify-content:space-between;gap:8px}
.price{font-size:21px;font-weight:900;color:var(--green)}
button{border:0;border-radius:12px;padding:10px 14px;font-size:15px;font-weight:700;cursor:pointer;background:var(--green);color:#fff}
.tabs{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px}
.tabs button{background:#fff;color:#111;border:2px solid var(--brand)}
.tabs button.on{background:var(--brand)}
button.ghost{background:#eee;color:#111}
button:disabled{opacity:.5;cursor:default}
.bar{position:sticky;bottom:0;background:#fff;border-top:1px solid #eee;padding:10px 14px;display:flex;justify-content:space-between;align-items:center;gap:10px}
.bar b{font-size:18px}
.modal{position:fixed;inset:0;background:rgba(0,0,0,.5);display:none;align-items:flex-end;justify-content:center;padding:0}
.modal.open{display:flex}
.sheet{background:#fff;border-radius:18px 18px 0 0;padding:16px;width:100%;max-width:520px;max-height:92vh;overflow:auto}
.sheet h2{margin:0 0 10px;font-size:20px}
label{display:block;font-size:13px;margin:10px 0 4px;color:#444}
input,textarea{width:100%;padding:11px;border:1px solid #ddd;border-radius:10px;font-size:15px}
.small{font-size:12px;color:#777}
.total{font-size:22px;font-weight:800;margin:12px 0}
.err{color:#c62828;font-size:13px;margin-top:8px}
.ok{text-align:center;padding:30px 10px}
.ok h2{font-size:24px}
.status{font-size:20px;font-weight:800;margin:12px 0;padding:12px;border-radius:12px;background:#fff3e0;text-align:center}
.status.ready{background:#e8f5e9}
.tl{display:flex;gap:6px;margin:10px 0;font-size:12px;justify-content:center;flex-wrap:wrap}
.tl span{padding:5px 9px;border-radius:999px;background:#eee;color:#777}
.tl span.on{background:var(--red);color:#fff}
.overlay{position:fixed;inset:0;background:rgba(0,0,0,.72);display:none;align-items:center;justify-content:center;z-index:99;padding:16px}
.overlay.open{display:flex}
.card-ready{background:#fff;border-radius:20px;padding:22px;max-width:340px;text-align:center}
.pizza-bounce{font-size:84px;line-height:1;animation:bounce .7s infinite alternate}
@keyframes bounce{from{transform:translateY(0) rotate(-8deg)}to{transform:translateY(-16px) rotate(8deg)}}
</style></head><body>${body}</body></html>`;
}

const indexHtml = () => page(menu.store.name, `
<header>
  <h1>🍕 ${escapeHtml(menu.store.name)}</h1>
  <p>${escapeHtml(menu.store.address)} · ${escapeHtml(menu.store.hours)}</p>
</header>
<div id="promoBar" style="display:none;background:#e32027;color:#fff;text-align:center;padding:9px 12px;font-weight:800;font-size:14px"></div>
<main>
  <div class="tabs" id="tabs"></div>
  <div class="grid" id="grid"></div>
</main>
<div class="bar"><span id="barInfo">Кошик порожній</span><button id="checkout" disabled>Оформити</button></div>
<div class="modal" id="modal"><div class="sheet" id="sheet"></div></div>
<div class="overlay" id="doneOverlay"><div class="card-ready">
  <div class="pizza-bounce">🍕</div>
  <h2>Ваша піца готова!</h2>
  <p>Забирайте: ${escapeHtml(menu.store.address)}</p>
  <button class="ghost" id="dismissReady">Ок</button>
</div></div>
<script>
const state = { cart: {}, pizzas: [], group: '' };
const $ = s => document.querySelector(s);
const fmtPrice = n => Number.isInteger(n) ? String(n) : Number(n).toFixed(2).replace('.', ',');

// --- сповіщення про готовність ---
let audioCtx = null;
function ensureAudio(){
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch(e) {}
}
function chime(){
  if (!audioCtx) return;
  const now = audioCtx.currentTime;
  [ [880, 0], [1175, 0.18], [1568, 0.36] ].forEach(([f, t]) => {
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.type = 'sine'; o.frequency.value = f;
    g.gain.setValueAtTime(0.0001, now + t);
    g.gain.exponentialRampToValueAtTime(0.25, now + t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, now + t + 0.35);
    o.connect(g); g.connect(audioCtx.destination);
    o.start(now + t); o.stop(now + t + 0.4);
  });
  if (navigator.vibrate) navigator.vibrate([150, 100, 150]);
}
function showReady(){
  const ov = document.getElementById('doneOverlay');
  if (ov) ov.classList.add('open');
  chime();
  if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
}
let readyShown = false;
function pollStatus(id, token){
  const tick = async () => {
    try {
      const r = await fetch('/api/o?id=' + id + '&k=' + token);
      if (!r.ok) return;
      const d = await r.json();
      const st = document.getElementById('st');
      const tl = document.getElementById('tl');
      if (st) {
        if (d.status === 'done') { st.textContent = '🍕 Готова! Забирайте'; st.classList.add('ready'); }
        else if (d.status === 'accepted') st.textContent = '👨‍🍳 Готуємо вашу піцу' + (d.etaLabel ? ' · готово ~' + d.etaLabel : '');
        else st.textContent = '⏳ Прийнято, чекаємо' + (d.etaLabel ? ' · готово ~' + d.etaLabel : '');
      }
      if (tl) {
        tl.innerHTML =
          '<span class="on">Отримано</span>' +
          '<span class="' + (d.status === 'accepted' || d.status === 'done' ? 'on' : '') + '">Прийнято</span>' +
          '<span class="' + (d.status === 'done' ? 'on' : '') + '">Готово</span>';
      }
      if (d.status === 'done' && !readyShown) { readyShown = true; showReady(); }
    } catch(e) {}
  };
  tick(); setInterval(tick, 4000);
}

function renderGrid(){
  $('#grid').innerHTML = state.pizzas.filter(p => !state.group || p.group === state.group).map(p => {
    const n = state.cart[p.id] || 0;
    const pic = p.image
      ? '<img src="' + p.image + '" alt="' + p.name + '" loading="lazy">'
      : '🍕';
    return '<article class="card"><div class="pic" style="background:' + (p.image ? '#fff' : p.color) + '">' + pic + '</div><div class="body">' +
      '<h3>' + p.name + (p.promoActive ? ' <span style="background:#e32027;color:#fff;border-radius:999px;padding:2px 7px;font-size:10px;font-weight:800;vertical-align:middle">АКЦІЯ</span>' : '') + '</h3><div class="meta">' + p.weight + ' г</div>' +
      '<div class="ing">' + p.ingredients + '</div>' +
      '<div class="row"><span class="price">' + (p.oldPrice ? '<s style="color:#999;font-size:14px;font-weight:600;margin-right:6px">' + fmtPrice(p.oldPrice) + ' ₴</s>' : '') + fmtPrice(p.price) + ' ₴</span>' +
      '<button data-id="' + p.id + '" data-act="add">Додати</button></div>' +
      '<div class="row small" data-qty="' + p.id + '" style="display:' + (n ? 'flex' : 'none') + '">' +
      '<button class="ghost" data-id="' + p.id + '" data-act="dec">−</button><b>' + n + ' шт</b>' +
      '<button class="ghost" data-id="' + p.id + '" data-act="inc">+</button></div>' +
      '</div></article>';
  }).join('');
}
(async () => {
  const r = await fetch('/menu.json'); const data = await r.json();
  state.pizzas = data.pizzas;
  state.promo = data.pizzas.filter(x => x.promoActive);
  renderPromo();
  renderTabs(); renderGrid();
})();

function renderPromo(){
  const el = document.getElementById('promoBar'); if (!el) return;
  if (!state.promo || !state.promo.length) { el.style.display = 'none'; return; }
  el.style.display = 'block';
  el.innerHTML = '🔥 Акція: ' + state.promo.map(p => p.name + ' — ' + fmtPrice(p.price) + ' ₴').join(' · ') + ' · до ' + state.promo[0].promo.to.split('-').reverse().slice(0,2).join('.');
}
function renderTabs(){
  const groups = ['', 'Піца', 'Кальцоне', 'Хачапурі'];
  $('#tabs').innerHTML = groups.map(g => '<button data-group="' + g + '" class="' + (state.group === g ? 'on' : '') + '">' + (g || 'Всі') + '</button>').join('');
}
document.addEventListener('click', e => {
  const tab = e.target.closest('[data-group]');
  if (tab) { state.group = tab.dataset.group; renderTabs(); renderGrid(); return; }
  if (e.target.closest('#dismissReady')) { const ov=document.getElementById('doneOverlay'); if(ov) ov.classList.remove('open'); return; }
  const b = e.target.closest('button[data-act]'); if (!b) return;
  const id = b.dataset.id, p = state.pizzas.find(x => x.id === id);
  if (!p) return;
  const cur = state.cart[id] || 0;
  if (b.dataset.act === 'add' || b.dataset.act === 'inc') state.cart[id] = cur + 1;
  else state.cart[id] = Math.max(0, cur - 1);
  if (!state.cart[id]) delete state.cart[id];
  const q = document.querySelector('[data-qty="' + id + '"]');
  q.style.display = state.cart[id] ? 'flex' : 'none';
  q.querySelector('b').textContent = state.cart[id] + ' шт';
  renderBar();
});

function cartLines() {
  return Object.entries(state.cart).map(([id, qty]) => {
    const p = state.pizzas.find(x => x.id === id);
    return { p, qty };
  });
}
function renderBar() {
  const items = cartLines();
  const count = items.reduce((s, i) => s + i.qty, 0);
  const total = items.reduce((s, i) => s + i.p.price * i.qty, 0);
  $('#barInfo').textContent = count ? count + ' шт · ' + total + ' ₴' : 'Кошик порожній';
  $('#checkout').disabled = count === 0;
}

$('#checkout').onclick = () => {
  const items = cartLines();
  const total = items.reduce((s, i) => s + i.p.price * i.qty, 0);
  $('#sheet').innerHTML = '<h2>Оформлення</h2>' +
    '<div>' + items.map(i => i.p.name + ' × ' + i.qty + ' — ' + i.p.price * i.qty + ' ₴').join('<br>') + '</div>' +
    '<div class="total">Разом: ' + fmtPrice(total) + ' ₴</div>' +
    '<label>Ім\\'я (необовʼязково)</label><input id="fname" placeholder="Як до вас звертатися?">' +
    '<label>Коментар</label><textarea id="fcomment" rows="2" placeholder="Наприклад: без цибулі"></textarea>' +
    '<label>Самовивіз</label><div class="small">' + ${JSON.stringify(menu.store.address)} + ' · ' + ${JSON.stringify(menu.store.hours)} + '</div>' +
    '<div class="err" id="ferr"></div>' +
    '<div class="row" style="margin-top:14px"><button class="ghost" id="closeModal">Назад</button><button id="submitOrder">Підтвердити</button></div>';
  $('#modal').classList.add('open');
  document.querySelector('#closeModal').onclick = () => $('#modal').classList.remove('open');
  document.querySelector('#submitOrder').onclick = async () => {
    ensureAudio();
    const btn = document.querySelector('#submitOrder'); btn.disabled = true;
    try {
      const res = await fetch('/api/order', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: $('#fname').value.trim(), comment: $('#fcomment').value.trim(),
          items: Object.entries(state.cart).map(([id, qty]) => ({ id, qty })) })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Помилка');
      $('#sheet').innerHTML = '<div class="ok"><h2>Дякуємо! 🍕</h2><p>Замовлення <b>№' + data.id + '</b> прийнято.</p>' +
        '<div class="status" id="st">⏳ Прийнято, чекаємо</div>' +
        (data.lunch ? '<div class="small" style="margin-top:-6px">🕐 ' + data.lunchNote + '</div>' : '') +
        '<div class="tl" id="tl"></div>' +
        '<p>Сума: <b>' + fmtPrice(data.total) + ' ₴</b></p><p class="small">Самовивіз: ${escapeHtml(menu.store.address)}</p>' +
        '<p class="small">Сторінка оновлюється сама. Не закривайте вкладку — тут з\\'явиться сповіщення, коли піца буде готова.</p>' +
        '<p><a href="/o?id=' + data.id + '&k=' + data.token + '">Відкрити сторінку статусу</a></p>' +
        '<button onclick="location.reload()">Замовити ще</button></div>';
      state.cart = {}; renderBar();
      pollStatus(data.id, data.token);
    } catch (e) {
      $('#ferr').textContent = e.message; btn.disabled = false;
    }
  };
};
</script>`);


const trackHtml = (order) => page('Статус замовлення №' + order.id, `
<header>
  <h1>🍕 ${escapeHtml(menu.store.name)}</h1>
  <p>Самовивіз: ${escapeHtml(menu.store.address)} · ${escapeHtml(menu.store.hours)}</p>
</header>
<main>
  <h2>Замовлення №${order.id}</h2>
  <p class="small">${escapeHtml(order.created_at)} (Київ)</p>
  <div class="status" id="st">⏳ Прийнято, чекаємо</div>
  ${order.lunch ? '<div class="small" style="margin-top:-6px">🕐 Замовлено під час обідньої перерви (15:00–16:00). Готово орієнтовно о ' + kyivTime(order.eta) + '.</div>' : ''}
  ${order.comment ? '<div class="small" style="margin-top:6px">Ваш коментар: ' + escapeHtml(order.comment) + '</div>' : ''}
  <div id="msgs"></div>
  <div class="tl" id="tl"></div>
  <p class="small">Сторінка оновлюється сама. Можна не тримати її відкритою — статус завжди доступний за цим посиланням.</p>
  <button class="ghost" id="enableSound">🔔 Увімкнути звук</button>
  <p><a href="/">← До меню</a></p>
</main>
<div class="overlay" id="doneOverlay"><div class="card-ready">
  <div class="pizza-bounce">🍕</div>
  <h2>Ваша піца готова!</h2>
  <p>Забирайте: ${escapeHtml(menu.store.address)}</p>
  <button class="ghost" id="dismissReady">Ок</button>
</div></div>
<script>
let ac = null;
function ensureAudio(){ try { if(!ac) ac = new (window.AudioContext||window.webkitAudioContext)(); if(ac.state==='suspended') ac.resume(); } catch(e){} }
function chime(){ if(!ac) return; const now=ac.currentTime;
  [[880,0],[1175,0.18],[1568,0.36]].forEach(([f,t])=>{ const o=ac.createOscillator(), g=ac.createGain();
    o.type='sine'; o.frequency.value=f; g.gain.setValueAtTime(0.0001, now+t);
    g.gain.exponentialRampToValueAtTime(0.25, now+t+0.02); g.gain.exponentialRampToValueAtTime(0.0001, now+t+0.35);
    o.connect(g); g.connect(ac.destination); o.start(now+t); o.stop(now+t+0.4); });
  if(navigator.vibrate) navigator.vibrate([150,100,150]);
}
const soundBtn=document.getElementById('enableSound');
if(soundBtn) soundBtn.onclick=()=>{ ensureAudio(); chime(); soundBtn.textContent='🔔 Звук увімкнено'; };
document.getElementById('dismissReady').onclick=()=>document.getElementById('doneOverlay').classList.remove('open');
let shown=false;
async function tick(){
  try{ const r=await fetch('/api/o?id=${order.id}&k=${order.public_token}'); if(!r.ok) return; const d=await r.json();
    const st=document.getElementById('st'), tl=document.getElementById('tl');
    if(d.status==='done'){ st.textContent='🍕 Готова! Забирайте'; st.classList.add('ready'); }
    else if(d.status==='accepted'){ st.textContent='👨‍🍳 Готуємо вашу піцу'+(d.etaLabel?' · готово ~'+d.etaLabel:''); }
    else { st.textContent='⏳ Прийнято, чекаємо'+(d.etaLabel?' · готово ~'+d.etaLabel:''); }
    tl.innerHTML='<span class="on">Отримано</span>'+'<span class="'+(d.status==='accepted'||d.status==='done'?'on':'')+'">Прийнято</span>'+'<span class="'+(d.status==='done'?'on':'')+'">Готово</span>';
    const msgs=document.getElementById('msgs');
    if(msgs){ msgs.innerHTML=''; (d.replies||[]).forEach(m=>{ const el=document.createElement('div'); el.style.cssText='background:#fff;border-left:4px solid #1f8a3b;border-radius:10px;padding:10px 12px;margin-top:8px;font-size:14px'; el.textContent='💬 Магазин: '+m.text; msgs.appendChild(el); }); }
    if(d.status==='done' && !shown){ shown=true; document.getElementById('doneOverlay').classList.add('open'); chime(); }
  }catch(e){}
}
tick(); setInterval(tick, 4000);
</script>`);

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;

    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      return res.end(indexHtml());
    }
    if (req.method === 'GET' && p === '/menu.json') {
      const now = Date.now();
      return json(res, 200, { ...menu, pizzas: menu.pizzas.map(x => {
        const promoActive = isPromoActive(x, now);
        return { ...x, price: priceOf(x, now), oldPrice: promoActive ? x.price : undefined, promoActive };
      }) });
    }
    if (req.method === 'GET' && p === '/healthz') return json(res, 200, { ok: true, tg: Boolean(BOT_TOKEN && CHAT_ID) });

    if (req.method === 'GET' && p === '/api/o') {
      const id = Number(url.searchParams.get('id'));
      const k = url.searchParams.get('k') || '';
      const row = Number.isInteger(id) ? statements.byId.get(id) : null;
      if (!row || !row.public_token || row.public_token !== k) return json(res, 404, { error: 'not found' });
      const replies = statements.clientMsgs.all(row.id).map(m => ({ sender: m.sender, text: m.text, created_at: m.created_at }));
      return json(res, 200, { id: row.id, status: row.status, total: row.total, created_at: row.created_at, eta: row.eta || '', etaLabel: kyivTime(row.eta), items: JSON.parse(row.items), comment: row.comment || '', replies });
    }

    if (req.method === 'GET' && p === '/o') {
      const id = Number(url.searchParams.get('id'));
      const k = url.searchParams.get('k') || '';
      const row = Number.isInteger(id) ? statements.byId.get(id) : null;
      if (!row || !row.public_token || row.public_token !== k) {
        res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(page('Не знайдено', '<main><h2>Замовлення не знайдено</h2><p><a href="/">← До меню</a></p></main>'));
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      return res.end(trackHtml(row));
    }

    if (req.method === 'GET' && p.startsWith('/img/')) {
      const name = path.basename(p).replace(/[^a-zA-Z0-9._-]/g, '');
      if (!/\.(png|jpe?g|webp|svg)$/i.test(name)) return json(res, 404, { error: 'not found' });
      const file = path.join(ROOT, 'public', 'img', name);
      if (!fs.existsSync(file)) return json(res, 404, { error: 'not found' });
      const ext = path.extname(name).toLowerCase();
      const type = ext === '.png' ? 'image/png' : ext === '.svg' ? 'image/svg+xml' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
      res.writeHead(200, { 'content-type': type, 'cache-control': 'public, max-age=86400' });
      return res.end(fs.readFileSync(file));
    }

    if (req.method === 'POST' && p === '/telegram-webhook') {
      if (WEBHOOK_SECRET && req.headers['x-telegram-bot-api-secret-token'] !== WEBHOOK_SECRET) {
        res.writeHead(403); return res.end();
      }
      const update = await readBody(req, 256 * 1024);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      handleTelegramUpdate(update).catch(e => console.error('webhook handler failed:', e.message));
      return;
    }

    if (req.method === 'POST' && p === '/api/order') {
      const body = await readBody(req);
      const items = validItems(body.items);
      if (!items) return json(res, 400, { error: 'Некоректне замовлення' });
      const name = String(body.name || '').trim().slice(0, 60) || 'Клієнт';
      const comment = String(body.comment || '').trim().slice(0, 300);
      const phone = String(body.phone || '').trim().slice(0, 30);
      const total = items.reduce((s, i) => s + priceOf(PIZZA.get(i.id)) * i.qty, 0);
      const createdAt = nowKyiv();
      const token = crypto.randomBytes(8).toString('hex');
      const r = statements.insert.run(createdAt, name, phone, comment, 'pickup', JSON.stringify(items), total, token);
      const id = Number(r.lastInsertRowid);
      const lunch = isLunchBreak();
      let eta = '';
      if (lunch) {
        const units = Math.max(1, items.reduce((s2, i) => s2 + i.qty, 0));
        eta = new Date(new Date(kyivTodayAt(16, 0)).getTime() + PREP_MINUTES * units * 60000).toISOString();
        statements.setEta.run(eta, id); statements.setLunch.run(id);
      }
      const order = { id, created_at: createdAt, name, phone, comment, pickup: 'pickup', items, total, status: 'new', eta, lunch };
      await notifyTelegram(order);
      await updateBoard();
      const lunchNote = lunch ? 'Зараз обідня перерва (15:00–16:00). Замовлення приймемо о 16:00, орієнтовно буде готово о ' + kyivTime(eta) + '.' : '';
      return json(res, 200, { id, total, items, token, lunch, eta, etaLabel: kyivTime(eta), lunchNote });
    }

    // простенька адмінка
    if (req.method === 'GET' && p === '/admin') {
      if (url.searchParams.get('token') !== ADMIN_TOKEN) return json(res, 403, { error: 'forbidden' });
      const set = url.searchParams.get('set');
      if (set) {
        const m = set.match(/^(\d+):(accepted|done)$/);
        if (m) { statements.setStatus.run(m[2], Number(m[1])); await updateBoard(); }
        res.writeHead(302, { location: '/admin?token=' + encodeURIComponent(url.searchParams.get('token')) });
        return res.end();
      }
      const rows = statements.list.all();
      const body = rows.map(o => `#${o.id} · ${escapeHtml(o.created_at)} · ${escapeHtml(o.name)} · ${o.total} ₴ · ${escapeHtml(o.status)}` +
        (o.status !== 'done' ? ` · <a href="/admin?token=${ADMIN_TOKEN}&set=${o.id}:accepted">✅ Прийнято</a> · <a href="/admin?token=${ADMIN_TOKEN}&set=${o.id}:done">🍕 Готово</a>` : '') +
        `<br><span class="small">${escapeHtml(o.items)} ${o.comment ? '· ' + escapeHtml(o.comment) : ''}</span>`).join('<hr>') || 'Замовлень ще нема';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(page('Замовлення', `<main><h2>Замовлення</h2>${body}</main>`));
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('not found');
  } catch (e) {
    console.error(e);
    json(res, 500, { error: 'server error' });
  }
});

server.listen(PORT, () => {
  console.log(`pizza-order on http://localhost:${PORT}`);
  console.log(`telegram: ${BOT_TOKEN && CHAT_ID ? 'enabled' : 'disabled (set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID)'}`);
  console.log(`admin: /admin?token=${ADMIN_TOKEN}`);
});
