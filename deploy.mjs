#!/usr/bin/env node
// One-click deploy of the pizza ordering site to Railway.
// Reads config from environment and/or .env in this folder.
// Usage:
//   RAILWAY_TOKEN=... TELEGRAM_BOT_TOKEN=... TELEGRAM_CHAT_ID=... node deploy.mjs
// or just: ./deploy.sh   (after filling .env)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

// --- .env loader (does not override already-set env) ---
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#') || !t.includes('=')) continue;
    const i = t.indexOf('=');
    const k = t.slice(0, i).trim();
    let v = t.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(k in process.env)) process.env[k] = v;
  }
}

const E = process.env;
const GQL = E.RAILWAY_GRAPHQL_URL || 'https://backboard.railway.com/graphql/v2';
const DRY = Boolean(E.DRY);

const log = (s) => console.log(s);
const die = (s) => { console.error('\n❌ ' + s + '\n'); process.exit(1); };

const token = E.RAILWAY_TOKEN || '';
if (!token) die('RAILWAY_TOKEN не заданий (див. .env.example)');
if (!DRY && !E.TELEGRAM_BOT_TOKEN) die('TELEGRAM_BOT_TOKEN не заданий');
if (!DRY && !E.TELEGRAM_CHAT_ID) die('TELEGRAM_CHAT_ID не заданий');

const isProjectToken = token.startsWith('rlwy_proj_');
const authHeader = isProjectToken ? { 'Project-Access-Token': token } : { Authorization: 'Bearer ' + token };

async function gql(query, variables) {
  const r = await fetch(GQL, {
    method: 'POST',
    headers: { ...authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(40000),
  });
  const j = await r.json().catch(() => null);
  if (!j) die('Railway API: нечитабельна відповідь (HTTP ' + r.status + ')');
  if (j.errors && j.errors.length) die('Railway API: ' + j.errors.map(e => e.message).join('; '));
  return j.data;
}

let projectId = E.PROJECT_ID || '';
let environmentId = E.ENVIRONMENT_ID || '';
if (!projectId) {
  if (!isProjectToken) die('PROJECT_ID не заданий (для account-токена потрібно вказати PROJECT_ID)');
  const d = await gql('query { projectToken { projectId environmentId } }');
  projectId = d.projectToken.projectId;
  environmentId = d.projectToken.environmentId;
  log('📦 Проєкт: ' + projectId);
}

const proj = await gql(
  'query($id:String!){ project(id:$id){ environments { edges { node { id name } } } services { edges { node { id name } } } } }',
  { id: projectId },
);
const envs = proj.project.environments.edges.map(x => x.node);
let envNode = environmentId ? envs.find(x => x.id === environmentId) : null;
if (!envNode) envNode = envs.find(x => x.name === (E.ENV_NAME || 'production'));
if (!envNode) envNode = envs[0];
if (!envNode) die('Не знайдено environment у проєкті');
environmentId = envNode.id;
const envName = envNode.name;
log('🌍 Environment: ' + envName + ' (' + environmentId + ')');

const serviceName = E.SERVICE_NAME || 'pizza-order';
let service = proj.project.services.edges.map(x => x.node).find(s => s.name === serviceName);

if (DRY) {
  log('🧪 DRY: сервіс ' + (service ? 'існує (' + service.id + ')' : 'буде створено: ' + serviceName));
  log('🧪 DRY: усе ок, деплой пропущено');
  process.exit(0);
}

if (service) {
  // safety: don't silently overwrite an existing service (e.g. production pizza-order)
  let allow = E.ALLOW_EXISTING === '1';
  if (!allow && process.stdin.isTTY) {
    process.stdout.write('🔁 Сервіс "' + serviceName + '" вже існує. Передеплоїти його? [y/N] ');
    try {
      const buf = Buffer.alloc(16);
      const n = fs.readSync(0, buf, 0, 16, null);
      allow = /^y/i.test(buf.slice(0, n).toString());
    } catch {}
  }
  if (!allow) die('Сервіс "' + serviceName + '" вже існує. Вкажи інший SERVICE_NAME або ALLOW_EXISTING=1');
  log('🔁 Використовую існуючий сервіс: ' + serviceName + ' (' + service.id + ')');
} else {
  const d = await gql('mutation($input:ServiceCreateInput!){ serviceCreate(input:$input){ id name } }', {
    input: { projectId, environmentId, name: serviceName },
  });
  service = d.serviceCreate;
  log('🚀 Створено сервіс: ' + service.name + ' (' + service.id + ')');
}

// --- optional customization ---
if (E.MENU_FILE) {
  const src = path.resolve(ROOT, E.MENU_FILE);
  if (!fs.existsSync(src)) die('MENU_FILE не знайдено: ' + src);
  fs.copyFileSync(src, path.join(ROOT, 'menu.json'));
  log('📝 menu.json замінено: ' + src);
}
if (E.IMAGES_DIR) {
  const dir = path.resolve(ROOT, E.IMAGES_DIR);
  if (!fs.existsSync(dir)) die('IMAGES_DIR не знайдено: ' + dir);
  const dst = path.join(ROOT, 'public', 'img');
  fs.mkdirSync(dst, { recursive: true });
  let n = 0;
  for (const f of fs.readdirSync(dir)) {
    if (!/\.(webp|png|jpe?g)$/i.test(f)) continue;
    fs.copyFileSync(path.join(dir, f), path.join(dst, f));
    n++;
  }
  log('🖼 Скопійовано фото: ' + n);
}

const adminToken = E.ADMIN_TOKEN || crypto.randomBytes(8).toString('hex');
const webhookSecret = E.TELEGRAM_WEBHOOK_SECRET || crypto.randomBytes(16).toString('hex');
const vars = {
  TELEGRAM_BOT_TOKEN: E.TELEGRAM_BOT_TOKEN,
  TELEGRAM_CHAT_ID: String(E.TELEGRAM_CHAT_ID),
  ADMIN_TOKEN: adminToken,
  TELEGRAM_WEBHOOK_SECRET: webhookSecret,
  DATA_DIR: '/app/data',
  PREP_MINUTES: String(E.PREP_MINUTES || 15),
  NODE_ENV: 'production',
};
if (E.STORE_NAME) vars.STORE_NAME = E.STORE_NAME;
if (E.STORE_ADDRESS) vars.STORE_ADDRESS = E.STORE_ADDRESS;
if (E.STORE_HOURS) vars.STORE_HOURS = E.STORE_HOURS;

await gql('mutation($input:VariableCollectionUpsertInput!){ variableCollectionUpsert(input:$input) }', {
  input: { projectId, environmentId, serviceId: service.id, variables: vars },
});
log('🔐 Змінні оточення встановлено (' + Object.keys(vars).length + ')');

// --- volume /app/data ---
const volQ = await gql(
  'query($id:String!){ project(id:$id){ volumes { edges { node { id name volumeInstances { edges { node { mountPath serviceId } } } } } } } }',
  { id: projectId },
);
const hasVolume = volQ.project.volumes.edges.some(v =>
  v.node.volumeInstances.edges.some(i => i.node.serviceId === service.id && i.node.mountPath === '/app/data'));
if (!hasVolume) {
  await gql('mutation($input:VolumeCreateInput!){ volumeCreate(input:$input){ id name } }', {
    input: { projectId, environmentId, serviceId: service.id, mountPath: '/app/data' },
  });
  log('💾 Том створено: /app/data');
} else {
  log('💾 Том уже існує: /app/data');
}

// --- domain ---
let domain = '';
const si = await gql(
  'query($eid:String!,$sid:String!){ serviceInstance(environmentId:$eid, serviceId:$sid){ domains { serviceDomains { id domain } } } }',
  { eid: environmentId, sid: service.id },
);
domain = (si.serviceInstance?.domains?.serviceDomains || [])[0]?.domain || '';
if (!domain) {
  const d = await gql('mutation($input:ServiceDomainCreateInput!){ serviceDomainCreate(input:$input){ id domain } }', {
    input: { environmentId, serviceId: service.id },
  });
  domain = d.serviceDomainCreate.domain;
  log('🌐 Домен створено: ' + domain);
} else {
  log('🌐 Домен: ' + domain);
}

// --- deploy ---
log('📤 Деплой (railway up)…');
const upArgs = ['up', '-p', projectId, '-e', envName, '-s', serviceName, '-d'];
let r = spawnSync('railway', upArgs, { cwd: ROOT, env: { ...E, RAILWAY_TOKEN: token }, stdio: 'inherit' });
if (r.error && r.error.code === 'ENOENT') {
  r = spawnSync('npx', ['--yes', '@railway/cli', ...upArgs], { cwd: ROOT, env: { ...E, RAILWAY_TOKEN: token }, stdio: 'inherit' });
}
if (r.status !== 0) die('railway up завершився з помилкою');

// --- wait for health ---
const base = 'https://' + domain;
let ok = false;
for (let i = 0; i < 60; i++) {
  try {
    const h = await fetch(base + '/healthz', { signal: AbortSignal.timeout(8000) });
    if (h.ok) { const j = await h.json(); if (j && j.ok) { ok = true; break; } }
  } catch {}
  await new Promise(r => setTimeout(r, 3000));
}
if (!ok) die('Сайт не піднявся за 3 хвилини — перевір деплой у Railway');

// --- telegram webhook ---
const wh = await fetch('https://api.telegram.org/bot' + E.TELEGRAM_BOT_TOKEN + '/setWebhook', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    url: base + '/telegram-webhook',
    secret_token: webhookSecret,
    allowed_updates: ['message', 'callback_query'],
    drop_pending_updates: true,
  }),
  signal: AbortSignal.timeout(20000),
}).then(r => r.json()).catch(() => null);
if (!wh || !wh.ok) log('⚠️ Webhook не встановлено: ' + JSON.stringify(wh));
else log('🔗 Webhook встановлено');

// --- check bot access to chat ---
const chat = await fetch('https://api.telegram.org/bot' + E.TELEGRAM_BOT_TOKEN + '/getChat', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ chat_id: E.TELEGRAM_CHAT_ID }),
  signal: AbortSignal.timeout(15000),
}).then(r => r.json()).catch(() => null);
if (!chat || !chat.ok) log('⚠️ Бот не бачить чат ' + E.TELEGRAM_CHAT_ID + ' — додай бота в групу і перевір chat_id');

log('\n🎉 Готово!\n');
log('Сайт:      ' + base + '/');
log('Адмінка:   ' + base + '/admin?token=' + adminToken);
log('Домен:     ' + domain);
log('Сервіс:    ' + serviceName);
log('Admin токен (збережи!): ' + adminToken);
log('');
log('Далі: додай бота в групу, зроби там замовлення для перевірки.');
