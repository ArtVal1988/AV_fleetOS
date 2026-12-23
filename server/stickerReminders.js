// Sends a Telegram message to the person a reminder («sticker») is assigned to,
// when its deadline arrives. Works only for stickers that have an assignee
// (user id or 'all') and a deadline; old stickers without «Кому» stay silent.
//
// Deadline without a time = 09:00 Kyiv time of that day. A reminder that was
// missed by more than 24 hours (server was off, Telegram was off) is marked as
// handled without sending, so nobody gets a flood of old messages.
const db = require('./db');
const telegram = require('./telegram');

const TZ = 'Europe/Kyiv';
const DEFAULT_TIME = '09:00';
const MAX_LATE_MIN = 24 * 60;
const fmt = new Intl.DateTimeFormat('sv-SE', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });

function kyivNowString() { return fmt.format(new Date()).replace(/\u00a0/g, ' ').slice(0, 16); } // "2026-12-26 14:30"
function asUtcMs(str) { return Date.parse(str.replace(' ', 'T') + ':00Z'); }
function dueString(due) {
  const d = String(due || '');
  if (d.length < 10) return null;
  const t = d.length > 10 ? d.slice(11, 16) : DEFAULT_TIME;
  return d.slice(0, 10) + ' ' + t;
}
function dmy(due) {
  const d = String(due); return d.slice(8, 10) + '.' + d.slice(5, 7) + '.' + d.slice(0, 4) + (d.length > 10 ? ' ' + d.slice(11, 16) : '');
}

function recipients(assignee) {
  if (assignee === 'all') return db.prepare("SELECT id, name, tg_chat_id FROM users WHERE active = 1 AND tg_chat_id IS NOT NULL AND tg_chat_id <> ''").all();
  const u = db.prepare("SELECT id, name, tg_chat_id FROM users WHERE id = ? AND active = 1 AND tg_chat_id IS NOT NULL AND tg_chat_id <> ''").get(Number(assignee));
  return u ? [u] : [];
}

function messageFor(s) {
  const lines = ['⏰ Нагадування', '', s.title || ''];
  if (s.text) lines.push(String(s.text).slice(0, 600));
  lines.push('', 'Термін: ' + dmy(s.due));
  if (s.author) lines.push('Додав(ла): ' + s.author);
  return lines.join('\n');
}

let running = false;
async function tick() {
  if (running || !telegram.enabled()) return;
  running = true;
  try {
    const nowStr = kyivNowString();
    const rows = db.prepare('SELECT id, data FROM stickers').all();
    for (const r of rows) {
      let s; try { s = JSON.parse(r.data); } catch { continue; }
      if (s.done || s.notifiedAt || !s.due || s.assignee === undefined || s.assignee === null || s.assignee === '') continue;
      const ds = dueString(s.due); if (!ds || nowStr < ds) continue;
      const lateMin = (asUtcMs(nowStr) - asUtcMs(ds)) / 60000;
      let sent = [];
      if (lateMin <= MAX_LATE_MIN) {
        for (const u of recipients(s.assignee)) {
          try { await telegram.sendMessage(u.tg_chat_id, messageFor(s)); sent.push(u.name); }
          catch (e) { console.error('[reminders] send failed for', u.name, e.message); }
        }
        if (!sent.length && recipients(s.assignee).length) continue; // Telegram error — try again next minute
      }
      s.notifiedAt = new Date().toISOString();
      if (sent.length) s.notifiedTo = sent;
      db.prepare('UPDATE stickers SET data = ? WHERE id = ?').run(JSON.stringify(s), r.id);
    }
  } catch (e) { console.error('[reminders] tick error:', e.message); }
  finally { running = false; }
}

function start() {
  setInterval(tick, 60 * 1000);
  setTimeout(tick, 15 * 1000);
}
module.exports = { start, tick, kyivNowString, dueString };
