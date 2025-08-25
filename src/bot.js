// src/bot.js
import 'dotenv/config';
import { Telegraf } from 'telegraf';
import Database from 'better-sqlite3';
import dayjsBase from 'dayjs';
import utc from 'dayjs/plugin/utc.js';
import tz from 'dayjs/plugin/timezone.js';
import fs from 'fs';
import { ChartJSNodeCanvas } from 'chartjs-node-canvas';
import { logger } from './logger.js';

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || 'PUT_YOUR_TOKEN_HERE';
const DEFAULT_TZ = process.env.DEFAULT_TZ || 'Asia/Manila';
const DEFAULT_CCY = (process.env.DEFAULT_CURRENCY || 'PHP').toUpperCase();

if (!BOT_TOKEN || BOT_TOKEN === 'PUT_YOUR_TOKEN_HERE') {
  logger.error('Please set TELEGRAM_BOT_TOKEN in your .env file');
  process.exit(1);
}

const dayjs = dayjsBase;
dayjs.extend(utc);
dayjs.extend(tz);

// ---------- DB ----------
const db = new Database('bookkeeper.db');
db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS handles (
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  handle TEXT NOT NULL,
  PRIMARY KEY (chat_id, user_id),
  UNIQUE (chat_id, handle)
);

CREATE TABLE IF NOT EXISTS users (
  user_id INTEGER PRIMARY KEY,
  tz TEXT DEFAULT '${DEFAULT_TZ}'
);

CREATE TABLE IF NOT EXISTS chat_settings (
  chat_id INTEGER PRIMARY KEY,
  base_ccy TEXT DEFAULT '${DEFAULT_CCY}'
);

CREATE TABLE IF NOT EXISTS fx_rates (
  ccy TEXT PRIMARY KEY,
  usd_per_ccy REAL NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('in','out')),
  amount REAL NOT NULL,
  currency TEXT NOT NULL,
  category TEXT,
  note TEXT,
  ts INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_entries_chat_ts ON entries(chat_id, ts);
CREATE INDEX IF NOT EXISTS idx_entries_user_ts ON entries(user_id, ts);
`);

const upsertUserTz   = db.prepare(`INSERT INTO users(user_id, tz) VALUES (@user_id, @tz) ON CONFLICT(user_id) DO UPDATE SET tz=excluded.tz;`);
const getUser        = db.prepare(`SELECT * FROM users WHERE user_id = ?`);
const ensureChat     = db.prepare(`INSERT INTO chat_settings(chat_id, base_ccy) VALUES (?, ?) ON CONFLICT(chat_id) DO NOTHING;`);
const getChat        = db.prepare(`SELECT * FROM chat_settings WHERE chat_id = ?`);
const setChatBaseCcy = db.prepare(`UPDATE chat_settings SET base_ccy=? WHERE chat_id=?`);

const setHandle      = db.prepare(`INSERT INTO handles(chat_id, user_id, handle) VALUES (?, ?, ?) ON CONFLICT(chat_id, user_id) DO UPDATE SET handle=excluded.handle;`);
const getHandleByUser= db.prepare(`SELECT handle FROM handles WHERE chat_id=? AND user_id=?`);
const getHandleByName= db.prepare(`SELECT user_id FROM handles WHERE chat_id=? AND handle=?`);

const insertEntry    = db.prepare(`INSERT INTO entries (chat_id, user_id, type, amount, currency, category, note, ts) VALUES (@chat_id, @user_id, @type, @amount, @currency, @category, @note, @ts)`);
const getLastEntry   = db.prepare(`SELECT * FROM entries WHERE chat_id=? AND user_id=? ORDER BY id DESC LIMIT 1`);
const deleteEntryById= db.prepare(`DELETE FROM entries WHERE id=? AND chat_id=? AND user_id=?`);
const listEntries    = db.prepare(`SELECT * FROM entries WHERE chat_id=? AND user_id=? ORDER BY id DESC LIMIT ?`);

const upsertFx       = db.prepare(`INSERT INTO fx_rates(ccy, usd_per_ccy, updated_at) VALUES (?, ?, ?) ON CONFLICT(ccy) DO UPDATE SET usd_per_ccy=excluded.usd_per_ccy, updated_at=excluded.updated_at;`);
const getFx          = db.prepare(`SELECT * FROM fx_rates WHERE ccy=?`);
const listFx         = db.prepare(`SELECT * FROM fx_rates ORDER BY ccy ASC`);

// 默认汇率（可覆盖）
const defaultFx = [
  ['USD', 1.0],
  ['PHP', 0.0178],
  ['CNY', 0.137],
];
for (const [ccy, rate] of defaultFx) {
  upsertFx.run(ccy, rate, Date.now());
}

// ---------- Utils ----------
function chatIdOf(ctx) {
  return ctx.chat?.id ?? ctx.message?.chat?.id ?? 0;
}
function userIdOf(ctx) {
  return ctx.from?.id ?? 0;
}
function isGroup(ctx) {
  const type = ctx.chat?.type;
  return type === 'group' || type === 'supergroup';
}

function normalizeCurrency(token = '') {
  const t = token.trim().toLowerCase();
  if (!t) return DEFAULT_CCY;
  if (['p', 'php', '₱'].includes(t)) return 'PHP';
  if (['¥', '￥', 'cny', 'rmb'].includes(t)) return 'CNY';
  if (['$', 'usd'].includes(t)) return 'USD';
  return t.toUpperCase();
}
function parseAmount(str) {
  const cleaned = (str || '').replace(/,/g, '');
  const num = Number(cleaned);
  return isFinite(num) ? num : null;
}

// 解析“支出/收入 金额[币种] 类别 [备注]”
function parseFreeText(text) {
  const t = text.trim();
  let type = null;
  if (/^\s*(支出|花费|花了|消费)/i.test(t)) type = 'out';
  if (/^\s*(收入|入账|收款|赚了)/i.test(t)) type = 'in';
  if (!type) return null;

  const stripped = t.replace(/^\s*(支出|花费|花了|消费|收入|入账|收款|赚了)\s*/i, '');
  const m = stripped.match(/^([\d.,]+)\s*([a-zA-Z¥￥$₱]*)\s*(.*)$/);
  if (!m) return null;

  const amount = parseAmount(m[1]);
  const currency = normalizeCurrency(m[2] || '');
  const rest = (m[3] || '').trim();

  let category = '';
  let note = '';
  if (rest) {
    const parts = rest.split(/\s+/);
    category = parts.shift() || '';
    note = parts.join(' ');
  }
  if (!amount || amount <= 0) return null;

  return { type, amount, currency, category, note };
}

function getUserTzOrDefault(user_id) {
  const u = getUser.get(user_id);
  return (u && u.tz) ? u.tz : DEFAULT_TZ;
}

function ensureBound(ctx) {
  const chat_id = chatIdOf(ctx);
  const user_id = userIdOf(ctx);
  ensureChat.run(chat_id, DEFAULT_CCY);
  const row = getHandleByUser.get(chat_id, user_id);
  if (!row) {
    logger.warn({ chat_id, user_id }, 'User not bound');
    ctx.reply('请先绑定用户（群内昵称唯一）：\n- `/bind 你的昵称`\n- 或发送：`绑定用户 你的昵称`\n例如：`/bind kkk`');
    return false;
  }
  return true;
}

// 范围 today/week/month
function rangeOf(type, userTZ) {
  const now = dayjs().tz(userTZ);
  let start, end;
  if (type === 'today') {
    start = now.startOf('day'); end = now.endOf('day');
  } else if (type === 'week') {
    start = now.startOf('week'); end = now.endOf('week'); // 可改为 ISO 周
  } else {
    start = now.startOf('month'); end = now.endOf('month');
  }
  return { startTs: start.valueOf(), endTs: end.valueOf(), label: type };
}

// 统计（币种区分）- 作用域：me / group
function aggregateByScope(chat_id, user_id, startTs, endTs, scope /* 'me'|'group' */) {
  let rows;
  if (scope === 'me') {
    rows = db.prepare(`
      SELECT type, category, SUM(amount) as sum, currency
      FROM entries
      WHERE chat_id=? AND user_id=? AND ts BETWEEN ? AND ?
      GROUP BY type, category, currency
    `).all(chat_id, user_id, startTs, endTs);
  } else {
    rows = db.prepare(`
      SELECT type, category, SUM(amount) as sum, currency
      FROM entries
      WHERE chat_id=? AND ts BETWEEN ? AND ?
      GROUP BY type, category, currency
    `).all(chat_id, startTs, endTs);
  }

  const total = { in: 0, out: 0, currency: {} };
  const byCat = { in: {}, out: {} };

  for (const r of rows) {
    total.currency[r.currency] = total.currency[r.currency] || { in: 0, out: 0 };
    if (r.type === 'in') {
      total.in += r.sum;
      total.currency[r.currency].in += r.sum;
      byCat.in[r.category || '未分类'] = byCat.in[r.category || '未分类'] || {};
      byCat.in[r.category || '未分类'][r.currency] = (byCat.in[r.category || '未分类'][r.currency] || 0) + r.sum;
    } else {
      total.out += r.sum;
      total.currency[r.currency].out += r.sum;
      byCat.out[r.category || '未分类'] = byCat.out[r.category || '未分类'] || {};
      byCat.out[r.category || '未分类'][r.currency] = (byCat.out[r.category || '未分类'][r.currency] || 0) + r.sum;
    }
  }
  return { total, byCat };
}

// 单币种分类聚合（图表用）
function aggregateCategorySingleCcy(chat_id, user_id, startTs, endTs, kind, ccy, scope) {
  if (scope === 'me') {
    return db.prepare(`
      SELECT COALESCE(category, '未分类') AS category, SUM(amount) as sum
      FROM entries
      WHERE chat_id=? AND user_id=? AND ts BETWEEN ? AND ? AND type=? AND currency=?
      GROUP BY COALESCE(category, '未分类')
      ORDER BY sum DESC
    `).all(chat_id, user_id, startTs, endTs, kind, ccy);
  }
  return db.prepare(`
    SELECT COALESCE(category, '未分类') AS category, SUM(amount) as sum
    FROM entries
    WHERE chat_id=? AND ts BETWEEN ? AND ? AND type=? AND currency=?
    GROUP BY COALESCE(category, '未分类')
    ORDER BY sum DESC
  `).all(chat_id, startTs, endTs, kind, ccy);
}

// 统一口径换算
function convertToTarget(amount, srcCcy, targetCcy) {
  const src = getFx.get(srcCcy);
  const tgt = getFx.get(targetCcy);
  if (!src || !tgt) return null;
  return amount * (src.usd_per_ccy / tgt.usd_per_ccy);
}

// 统一口径聚合（分类维度）
function aggregateCategoryUnified(chat_id, user_id, startTs, endTs, kind, scope, targetCcy) {
  let rows;
  if (scope === 'me') {
    rows = db.prepare(`
      SELECT COALESCE(category, '未分类') AS category, currency, SUM(amount) as sum
      FROM entries
      WHERE chat_id=? AND user_id=? AND ts BETWEEN ? AND ? AND type=?
      GROUP BY COALESCE(category, '未分类'), currency
    `).all(chat_id, user_id, startTs, endTs, kind);
  } else {
    rows = db.prepare(`
      SELECT COALESCE(category, '未分类') AS category, currency, SUM(amount) as sum
      FROM entries
      WHERE chat_id=? AND ts BETWEEN ? AND ? AND type=?
      GROUP BY COALESCE(category, '未分类'), currency
    `).all(chat_id, startTs, endTs, kind);
  }

  const acc = new Map(); // category -> sum_in_target
  for (const r of rows) {
    const v = convertToTarget(r.sum, r.currency, targetCcy);
    if (v == null) continue;
    const key = r.category;
    acc.set(key, (acc.get(key) || 0) + v);
  }
  return [...acc.entries()].map(([category, sum]) => ({ category, sum })).sort((a,b)=>b.sum-a.sum);
}

function renderAgg(agg) {
  const lines = [];
  lines.push('🔢 按币种汇总：');
  for (const [ccy, v] of Object.entries(agg.total.currency)) {
    lines.push(`• ${ccy} 收入: ${v.in.toFixed(2)} | 支出: ${v.out.toFixed(2)} | 净值: ${(v.in - v.out).toFixed(2)}`);
  }
  const catBlock = (title, obj) => {
    const rows = Object.entries(obj).map(([cat, m]) => {
      const parts = Object.entries(m).map(([ccy, val]) => `${val.toFixed(2)} ${ccy}`).join(' + ');
      return `  - ${cat}: ${parts}`;
    });
    return rows.length ? [title, ...rows].join('\n') : `${title}\n  - （无记录）`;
  };
  lines.push('');
  lines.push(catBlock('📈 收入分类：', agg.byCat.in));
  lines.push('');
  lines.push(catBlock('📉 支出分类：', agg.byCat.out));
  return lines.join('\n');
}

// ---------- Chart ----------
const width = 900;
const height = 600;
const chartJSNodeCanvas = new ChartJSNodeCanvas({ width, height, backgroundColour: 'white' });

async function renderChart({ title, labels, data, type /* 'pie'|'bar' */ }) {
  const configuration = {
    type: type === 'bar' ? 'bar' : 'pie',
    data: { labels, datasets: [{ label: title, data }] },
    options: {
      responsive: false,
      plugins: { title: { display: true, text: title }, legend: { display: true } },
      scales: type === 'bar'
        ? { x: { ticks: { autoSkip: false } }, y: { beginAtZero: true } }
        : undefined
    }
  };
  return await chartJSNodeCanvas.renderToBuffer(configuration, 'image/png');
}

// ---------- 参数解析 ----------
function parseScopeArg(parts, fallback) {
  const s = (parts.find(x => /^(me|group)$/i.test(x)) || '').toLowerCase();
  return s || fallback;
}
function parseChartArgs(text, defaultCcy, fallbackScope) {
  // /chart [today|week|month] [in|out] [me|group] [CURRENCY] [pie|bar]
  const parts = (text || '').split(/\s+/).slice(1);
  const range = (parts[0] || 'month').toLowerCase();
  const kind  = /^(in)$/i.test(parts[1]) ? 'in' : 'out';
  const scope = parseScopeArg(parts, fallbackScope);
  const cIdx  = parts.findIndex(x => /^[A-Za-z¥￥$₱]+$/.test(x));
  let ccy     = defaultCcy;
  if (cIdx !== -1) ccy = normalizeCurrency(parts[cIdx]);
  const shape = /bar/i.test(parts.join(' ')) ? 'bar' : 'pie';
  const rangeSafe = ['today', 'week', 'month'].includes(range) ? range : 'month';
  return { range: rangeSafe, kind, ccy, shape, scope };
}
function parseSumFxArgs(text, defaultCcy, fallbackScope) {
  // /sumfx [today|week|month] [me|group] [TARGET_CCY]
  const parts = (text || '').split(/\s+/).slice(1);
  const range = (parts[0] || 'month').toLowerCase();
  const scope = parseScopeArg(parts, fallbackScope);
  const cIdx  = parts.findIndex(x => /^[A-Za-z¥￥$₱]+$/.test(x));
  let targetCcy = defaultCcy;
  if (cIdx !== -1) targetCcy = normalizeCurrency(parts[cIdx]);
  const rangeSafe = ['today', 'week', 'month'].includes(range) ? range : 'month';
  return { range: rangeSafe, scope, targetCcy };
}
function scopeDefault(ctx) { return isGroup(ctx) ? 'group' : 'me'; }

// ---------- Bot ----------
const bot = new Telegraf(BOT_TOKEN);

// 全局轻量请求日志中间件
bot.use(async (ctx, next) => {
  const meta = {
    update_id: ctx.update?.update_id,
    chat_id: ctx.chat?.id,
    chat_type: ctx.chat?.type,
    user_id: ctx.from?.id,
    has_text: Boolean(ctx.message?.text),
    has_photo: Boolean(ctx.message?.photo),
    has_doc: Boolean(ctx.message?.document),
  };
  logger.debug({ req: meta }, 'Update received');
  try { await next(); }
  catch (err) {
    logger.error({ err, ...meta }, 'Middleware error');
    throw err;
  }
});

bot.start((ctx) => {
  const chat_id = chatIdOf(ctx);
  const user_id = userIdOf(ctx);
  ensureChat.run(chat_id, DEFAULT_CCY);
  const existingUser = getUser.get(user_id);
  if (!existingUser) upsertUserTz.run({ user_id, tz: DEFAULT_TZ });

  const scopeDef = scopeDefault(ctx);
  const chat = getChat.get(chat_id);

  logger.info({ chat_id, user_id, scopeDef }, 'Bot /start');
  ctx.reply(
`欢迎使用 Aivis · 艾智 记账机器人（群账本 + 多币种统一口径）🤖

先绑定（群内昵称唯一）：
- /bind 你的昵称
- 或：绑定用户 你的昵称

自然语言记账：
• 支出 5000p 购物
• 收入 1200 php 工资
• 支出 35¥ 早餐
• 支出 12.5$ coffee starbucks

统计（默认作用域：${scopeDef}）：
/today [me|group]
/week  [me|group]
/month [me|group]
/list [n]
/undo
/delete <id>
/export [today|week|month]

图表（单币种）：
/chart [today|week|month] [in|out] [me|group] [CCY] [pie|bar]

统一口径（按 ${chat?.base_ccy || DEFAULT_CCY}，可改 /fx base）：
/sumfx [today|week|month] [me|group] [TARGET_CCY]
/chartfx [range] [in|out] [me|group] [TARGET_CCY] [pie|bar]

汇率维护（1 CCY = ? USD）：
/fx set <CCY> <USD_PER_CCY>
/fx get [CCY]
/fx list
/fx base <CCY>

更多：/help`
  );
});

bot.command('help', (ctx) => {
  const scopeDef = scopeDefault(ctx);
  const chat = getChat.get(chatIdOf(ctx));
  const base = chat?.base_ccy || DEFAULT_CCY;
  logger.info({ chat_id: chatIdOf(ctx), user_id: userIdOf(ctx) }, 'Command /help');
  ctx.reply(
`🤖 Aivis · 艾智 使用帮助

📌 绑定与账户
- /bind <昵称>         绑定昵称（群内唯一）
- 绑定用户 <昵称>       中文绑定
- /whoami               查看昵称、时区、基准币
- /unbind               解除绑定
- /tz <时区>            如 Asia/Shanghai

💰 记账（自然语言）
- 支出 5000p 购物
- 收入 1200 php 工资
- 支出 35¥ 早餐
- 支出 12.5$ coffee starbucks

📊 统计
- /today [me|group]
- /week  [me|group]
- /month [me|group]
- /list [n]             最近 n 条
- /undo                 撤销
- /delete <id>          删除
- /export [范围]        导出 CSV

📈 图表（单币种）
- /chart [today|week|month] [in|out] [me|group] [CCY] [pie|bar]

🌐 汇率与统一口径（当前基准币：${base}）
- /fx set <CCY> <USD_PER_CCY>
- /fx get [CCY]
- /fx list
- /fx base <CCY>

📊 统一口径
- /sumfx [today|week|month] [me|group] [TARGET_CCY]
- /chartfx [range] [in|out] [me|group] [TARGET_CCY] [pie|bar]

ℹ️ 说明
- 默认作用域：${scopeDef}（私聊=me，群聊=group）
- 币种别名：p/php/₱→PHP，¥/￥/cny→CNY，$/usd→USD`
  );
});

// whoami
bot.command('whoami', (ctx) => {
  const chat_id = chatIdOf(ctx);
  const user_id = userIdOf(ctx);
  ensureChat.run(chat_id, DEFAULT_CCY);
  const h = getHandleByUser.get(chat_id, user_id)?.handle || '（未绑定）';
  const tz = getUserTzOrDefault(user_id);
  const base = getChat.get(chat_id)?.base_ccy || DEFAULT_CCY;
  logger.info({ chat_id, user_id }, 'Command /whoami');
  ctx.reply(`你的昵称：${h}\n时区：${tz}\n本聊天基准币：${base}`);
});

// bind/unbind
bot.command('bind', (ctx) => {
  const chat_id = chatIdOf(ctx);
  const user_id = userIdOf(ctx);
  ensureChat.run(chat_id, DEFAULT_CCY);

  const args = (ctx.message.text || '').split(/\s+/).slice(1);
  const handle = (args[0] || '').trim();
  logger.info({ chat_id, user_id, handle }, 'Bind requested');

  if (!handle) return ctx.reply('用法：/bind 你的昵称\n例如：/bind kkk');

  const existed = getHandleByName.get(chat_id, handle);
  if (existed && existed.user_id !== user_id) {
    logger.warn({ chat_id, user_id, handle }, 'Bind handle already used');
    return ctx.reply('❌ 该昵称已被本群他人占用，请更换。');
  }
  setHandle.run(chat_id, user_id, handle);
  logger.info({ chat_id, user_id, handle }, 'Bind success');
  ctx.reply(`✅ 绑定成功！你的群内昵称是：${handle}\n现在可以直接记账了～`);
});

bot.command('unbind', (ctx) => {
  const chat_id = chatIdOf(ctx);
  const user_id = userIdOf(ctx);
  const row = getHandleByUser.get(chat_id, user_id);
  if (!row) {
    logger.warn({ chat_id, user_id }, 'Unbind but not bound');
    return ctx.reply('你还未绑定。');
  }
  db.prepare(`DELETE FROM handles WHERE chat_id=? AND user_id=?`).run(chat_id, user_id);
  logger.info({ chat_id, user_id }, 'Unbind success');
  ctx.reply('✅ 已解除绑定，昵称已释放。');
});

// 中文自然绑定
bot.on('text', (ctx, next) => {
  const text = (ctx.message.text || '').trim();
  const m = text.match(/^绑定用户\s+(.+)$/i);
  if (m) {
    ctx.message.text = `/bind ${m[1].trim()}`;
    return bot.handleUpdate(ctx.update);
  }
  return next();
});

// tz
bot.command('tz', (ctx) => {
  const user_id = userIdOf(ctx);
  const args = (ctx.message.text || '').split(/\s+/).slice(1);
  const zone = args[0];
  if (!zone) return ctx.reply('用法：/tz Asia/Manila');
  try { dayjs().tz(zone); upsertUserTz.run({ user_id, tz: zone }); logger.info({ user_id, zone }, 'TZ set'); ctx.reply(`✅ 已设置你的时区为：${zone}`); }
  catch (e) { logger.error({ user_id, zone, err: e }, 'TZ invalid'); ctx.reply('❌ 无效的时区，请使用 IANA 格式，如 Asia/Shanghai'); }
});

// 基础统计辅助
function withBound(handler) {
  return (ctx) => { if (!ensureBound(ctx)) return; return handler(ctx); };
}
function parseScopeFromMsg(ctx, fallback) {
  const parts = (ctx.message.text || '').split(/\s+/).slice(1);
  return parseScopeArg(parts, fallback);
}

// today/week/month/sum
bot.command(['today','week','month','sum'], withBound((ctx) => {
  const cmd = ctx.message.text.split(/\s+/)[0].replace('/', '');
  const arg = (ctx.message.text.split(/\s+/)[1] || '').toLowerCase();
  const type = (cmd === 'sum' ? (arg || 'month') : cmd);

  const chat_id = chatIdOf(ctx);
  const user_id = userIdOf(ctx);
  const scope = parseScopeFromMsg(ctx, scopeDefault(ctx));
  const tzStr = getUserTzOrDefault(user_id);
  const { startTs, endTs, label } = rangeOf(type, tzStr);

  logger.info({ chat_id, user_id, cmd: type, scope }, 'Command stats');
  const agg = aggregateByScope(chat_id, user_id, startTs, endTs, scope);
  ctx.reply(
    `📊 ${label.toUpperCase()} 统计（${scope.toUpperCase()}）（${dayjs(startTs).tz(tzStr).format('YYYY-MM-DD')} ~ ${dayjs(endTs).tz(tzStr).format('YYYY-MM-DD')}）\n\n` +
    renderAgg(agg)
  );
}));

// list
bot.command('list', withBound((ctx) => {
  const chat_id = chatIdOf(ctx);
  const user_id = userIdOf(ctx);
  const n = Math.max(1, Math.min(100, parseInt(ctx.message.text.split(/\s+/)[1] || '10', 10)));
  logger.info({ chat_id, user_id, n }, 'Command /list');

  const rows = listEntries.all(chat_id, user_id, n);
  if (!rows.length) return ctx.reply('（暂无记录）');

  const tzStr = getUserTzOrDefault(user_id);
  const lines = rows.map(r => {
    const when = dayjs(r.ts).tz(tzStr).format('YYYY-MM-DD HH:mm');
    const typeIco = r.type === 'in' ? '➕' : '➖';
    const cat = r.category || '未分类';
    const note = r.note ? ` ｜${r.note}` : '';
    return `#${r.id} ${typeIco} ${r.amount.toFixed(2)} ${r.currency} ｜${cat}${note} ｜${when}`;
  });
  ctx.reply(lines.join('\n'));
}));

// undo
bot.command('undo', withBound((ctx) => {
  const chat_id = chatIdOf(ctx);
  const user_id = userIdOf(ctx);
  const last = getLastEntry.get(chat_id, user_id);
  if (!last) {
    logger.warn({ chat_id, user_id }, 'Undo no record');
    return ctx.reply('没有可撤销的记录。');
  }
  deleteEntryById.run(last.id, chat_id, user_id);
  logger.info({ chat_id, user_id, id: last.id }, 'Entry undone');
  ctx.reply(`✅ 已撤销 #${last.id}：${last.type === 'in' ? '收入' : '支出'} ${last.amount.toFixed(2)} ${last.currency}（${last.category || '未分类'}）`);
}));

// delete
bot.command('delete', withBound((ctx) => {
  const chat_id = chatIdOf(ctx);
  const user_id = userIdOf(ctx);
  const id = parseInt(ctx.message.text.split(/\s+/)[1], 10);
  if (!id) return ctx.reply('用法：/delete <id>');
  const info = deleteEntryById.run(id, chat_id, user_id);
  if (info.changes > 0) {
    logger.info({ chat_id, user_id, id }, 'Entry deleted');
    ctx.reply(`🗑️ 已删除 #${id}`);
  } else {
    logger.warn({ chat_id, user_id, id }, 'Delete not found or unauthorized');
    ctx.reply('未找到该记录或无权删除。');
  }
}));

// export
bot.command('export', withBound(async (ctx) => {
  const chat_id = chatIdOf(ctx);
  const user_id = userIdOf(ctx);
  const arg = (ctx.message.text.split(/\s+/)[1] || 'month').toLowerCase();
  const tzStr = getUserTzOrDefault(user_id);
  const { startTs, endTs, label } = rangeOf(arg, tzStr);

  logger.info({ chat_id, user_id, range: label }, 'Command /export');

  const rows = db.prepare(`SELECT * FROM entries WHERE chat_id=? AND user_id=? AND ts BETWEEN ? AND ? ORDER BY ts ASC`).all(chat_id, user_id, startTs, endTs);
  if (!rows.length) return ctx.reply('没有可导出的记录。');

  const header = 'id,chat_id,user_id,type,amount,currency,category,note,ts\n';
  const body = rows.map(r =>
    [r.id, r.chat_id, r.user_id, r.type, r.amount, r.currency, (r.category || ''), (r.note || ''), new Date(r.ts).toISOString()]
      .map(v => String(v).replace(/"/g, '""'))
      .map(v => /[",\n]/.test(v) ? `"${v}"` : v)
      .join(',')
  ).join('\n');
  const csv = header + body;

  const filename = `export_${label}_${dayjs().tz(tzStr).format('YYYYMMDD_HHmmss')}.csv`;
  fs.writeFileSync(filename, csv, 'utf8');
  await ctx.replyWithDocument({ source: filename });
  fs.unlinkSync(filename);
}));

// chart 单币种
bot.command('chart', withBound(async (ctx) => {
  const chat_id = chatIdOf(ctx);
  const user_id = userIdOf(ctx);
  const scopeDef = scopeDefault(ctx);
  const { range, kind, ccy, shape, scope } = parseChartArgs(ctx.message.text, DEFAULT_CCY, scopeDef);
  const tzStr = getUserTzOrDefault(user_id);
  const { startTs, endTs } = rangeOf(range, tzStr);

  logger.info({ chat_id, user_id, cmd: 'chart', range, kind, ccy, shape, scope }, 'Command chart');

  const rows = aggregateCategorySingleCcy(chat_id, user_id, startTs, endTs, kind, ccy, scope);
  if (!rows.length) return ctx.reply(`（${range} ${scope} ${kind==='in'?'收入':'支出'} ${ccy} 无数据）`);

  const labels = rows.map(r => r.category);
  const data = rows.map(r => Number(r.sum.toFixed(2)));
  const title = `${range.toUpperCase()}｜${scope.toUpperCase()}｜${kind==='in'?'收入':'支出'}｜${ccy}｜按分类`;
  const png = await renderChart({ title, labels, data, type: shape });
  await ctx.replyWithPhoto({ source: png }, { caption: `${title}（${shape === 'pie' ? '饼图' : '柱状图'}）` });
}));

// sumfx 统一口径统计
bot.command('sumfx', withBound((ctx) => {
  const chat_id = chatIdOf(ctx);
  const user_id = userIdOf(ctx);
  const chat = getChat.get(chat_id);
  const base = chat?.base_ccy || DEFAULT_CCY;
  const tzStr = getUserTzOrDefault(user_id);
  const { range, scope, targetCcy } = parseSumFxArgs(ctx.message.text, base, scopeDefault(ctx));
  const { startTs, endTs, label } = rangeOf(range, tzStr);

  logger.info({ chat_id, user_id, cmd: 'sumfx', range, scope, targetCcy }, 'Command sumfx');

  const parts = ['in','out'].map(kind => {
    const arr = aggregateCategoryUnified(chat_id, user_id, startTs, endTs, kind, scope, targetCcy);
    const total = arr.reduce((s, r) => s + r.sum, 0);
    const lines = arr.length ? arr.map(r => `  - ${r.category}: ${r.sum.toFixed(2)} ${targetCcy}`).join('\n') : '  - （无记录）';
    return `${kind==='in'?'📈 收入':'📉 支出'}（${targetCcy}）：${total.toFixed(2)}\n${lines}`;
  }).join('\n\n');

  ctx.reply(`📊 统一口径统计（${label.toUpperCase()}｜${scope.toUpperCase()}｜目标：${targetCcy}）\n\n${parts}`);
}));

// chartfx 统一口径图表
bot.command('chartfx', withBound(async (ctx) => {
  const chat_id = chatIdOf(ctx);
  const user_id = userIdOf(ctx);
  const chat = getChat.get(chat_id);
  const base = chat?.base_ccy || DEFAULT_CCY;

  const raw = (ctx.message.text || '');
  const parts = raw.split(/\s+/).slice(1);
  const range = ['today','week','month'].includes((parts[0]||'').toLowerCase()) ? parts[0].toLowerCase() : 'month';
  const kind  = /^(in)$/i.test(parts[1]) ? 'in' : 'out';
  const scope = parseScopeArg(parts, scopeDefault(ctx));
  const tIdx  = parts.findIndex(x => /^[A-Za-z¥￥$₱]+$/.test(x));
  const targetCcy = tIdx !== -1 ? normalizeCurrency(parts[tIdx]) : base;
  const shape = /bar/i.test(parts.join(' ')) ? 'bar' : 'pie';

  const tzStr = getUserTzOrDefault(user_id);
  const { startTs, endTs } = rangeOf(range, tzStr);

  logger.info({ chat_id, user_id, cmd: 'chartfx', range, kind, scope, targetCcy, shape }, 'Command chartfx');

  const rows = aggregateCategoryUnified(chat_id, user_id, startTs, endTs, kind, scope, targetCcy);
  if (!rows.length) return ctx.reply(`（${range} ${scope} ${kind==='in'?'收入':'支出'} 统一为 ${targetCcy} 无数据）`);

  const labels = rows.map(r => r.category);
  const data = rows.map(r => Number(r.sum.toFixed(2)));
  const title = `${range.toUpperCase()}｜${scope.toUpperCase()}｜${kind==='in'?'收入':'支出'}｜统一 ${targetCcy}｜按分类`;
  const png = await renderChart({ title, labels, data, type: shape });
  await ctx.replyWithPhoto({ source: png }, { caption: `${title}（${shape === 'pie' ? '饼图' : '柱状图'}）` });
}));

// 汇率命令
bot.command('fx', withBound((ctx) => {
  const chat_id = chatIdOf(ctx);
  const args = (ctx.message.text || '').split(/\s+/).slice(1);
  const sub = (args[0] || '').toLowerCase();

  if (sub === 'set') {
    const ccy = normalizeCurrency(args[1] || '');
    const rate = Number(args[2]);
    if (!ccy || !isFinite(rate) || rate <= 0) return ctx.reply('用法：/fx set <CCY> <USD_PER_CCY>\n例：/fx set PHP 0.0178');
    upsertFx.run(ccy, rate, Date.now());
    logger.info({ chat_id, ccy, rate }, 'FX set');
    return ctx.reply(`✅ 已设置：1 ${ccy} = ${rate} USD`);
  }

  if (sub === 'get') {
    const ccy = normalizeCurrency(args[1] || '');
    const r = getFx.get(ccy);
    if (!r) { logger.warn({ chat_id, ccy }, 'FX get not found'); return ctx.reply('未找到该币种汇率。'); }
    return ctx.reply(`1 ${ccy} = ${r.usd_per_ccy} USD（更新：${dayjs(r.updated_at).format('YYYY-MM-DD HH:mm')}）`);
  }

  if (sub === 'list') {
    const rows = listFx.all();
    if (!rows.length) return ctx.reply('（汇率表为空）');
    const lines = rows.map(r => `• ${r.ccy}: 1 ${r.ccy} = ${r.usd_per_ccy} USD（${dayjs(r.updated_at).format('MM-DD HH:mm')}）`);
    return ctx.reply('📈 当前汇率（USD基准）：\n' + lines.join('\n'));
  }

  if (sub === 'base') {
    const ccy = normalizeCurrency(args[1] || '');
    if (!ccy) return ctx.reply('用法：/fx base <CCY>');
    ensureChat.run(chat_id, DEFAULT_CCY);
    setChatBaseCcy.run(ccy, chat_id);
    logger.info({ chat_id, base: ccy }, 'FX base changed');
    return ctx.reply(`✅ 已设置本聊天统一口径目标基准币：${ccy}`);
  }

  ctx.reply(`用法：
/fx set <CCY> <USD_PER_CCY>
/fx get [CCY]
/fx list
/fx base <CCY>  （设置本聊天默认统一口径币）`);
}));

// 捕获自然语言记账
bot.on('text', (ctx) => {
  const chat_id = chatIdOf(ctx);
  const user_id = userIdOf(ctx);
  ensureChat.run(chat_id, DEFAULT_CCY);

  const text = ctx.message.text || '';
  const parsed = parseFreeText(text);
  if (!parsed) return;
  if (!ensureBound(ctx)) return;

  const ts = Date.now();
  const payload = {
    chat_id, user_id,
    type: parsed.type,
    amount: parsed.amount,
    currency: parsed.currency,
    category: parsed.category || '',
    note: parsed.note || '',
    ts
  };
  const info = insertEntry.run(payload);
  logger.info({
    chat_id, user_id,
    entry_id: info.lastInsertRowid,
    type: payload.type, amount: payload.amount,
    currency: payload.currency, category: payload.category || null
  }, 'Entry created');

  const tzStr = getUserTzOrDefault(user_id);
  ctx.reply(
    `✅ 已记录 #${info.lastInsertRowid}\n` +
    `${parsed.type === 'in' ? '收入' : '支出'}：${parsed.amount.toFixed(2)} ${parsed.currency}\n` +
    `分类：${payload.category || '未分类'}\n备注：${payload.note || '—'}\n` +
    `时间：${dayjs(ts).tz(tzStr).format('YYYY-MM-DD HH:mm')}`
  );
});

// 启动与全局错误
bot.launch()
  .then(() => logger.info({ msg: 'Bot started' }))
  .catch((err) => logger.error({ err }, 'Bot failed to start'));

bot.catch((err, ctx) => {
  logger.error({
    err,
    update_id: ctx.update?.update_id,
    chat_id: ctx.chat?.id,
    user_id: ctx.from?.id
  }, 'Unhandled bot error');
});

process.once('SIGINT', () => { logger.warn('SIGINT received'); bot.stop('SIGINT'); });
process.once('SIGTERM', () => { logger.warn('SIGTERM received'); bot.stop('SIGTERM'); });