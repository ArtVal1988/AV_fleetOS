const router = require('express').Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const db = require('../db');
const { logReq, logActivity, reqIp } = require('../activityLog');
const telegram = require('../telegram');

const fs = require('fs');
const path = require('path');
const guard = require('../loginGuard');

// Session-signing key. Taken from JWT_SECRET in .env when that is a real secret; otherwise (missing, the old
// hard-coded default, a placeholder or shorter than 32 chars) a random key is generated once and kept in a
// file next to the database, so no one can forge a login using the key that used to be visible in the code.
function loadSecret() {
  const env = (process.env.JWT_SECRET || '').trim();
  const weak = !env || env.length < 32 || env === 'av_fleetos_2026_08_17_force_relogin' || /change|your_|secret_here|example/i.test(env);
  if (!weak) return env;
  const file = path.join(path.dirname(path.resolve(process.env.DB_PATH || './AV_fleetOS.db')), '.jwt_secret');
  try {
    const cur = fs.readFileSync(file, 'utf8').trim();
    if (cur.length >= 64) return cur;
  } catch (e) { /* not created yet */ }
  const fresh = crypto.randomBytes(48).toString('hex');
  try { fs.writeFileSync(file, fresh, { mode: 0o600 }); console.warn('[auth] JWT_SECRET is not set (or weak) - generated a random key in ' + file); }
  catch (e) { console.error('[auth] cannot save the session key file:', e.message); }
  return fresh;
}
const SECRET = loadSecret();
const EXPIRES = process.env.JWT_EXPIRES_IN || '7d';

// ── Middleware: verify token ─────────────────────────────────────
function auth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Не авторизовано' });
  try {
    req.user = jwt.verify(token, SECRET);
    // The token itself stays valid for up to EXPIRES regardless of what
    // happens to the account afterward — re-check the DB on every request
    // so a deactivated user is immediately kicked out, not just blocked
    // from a fresh login while their existing session keeps working.
    const row = db.prepare('SELECT active, tokens_valid_after FROM users WHERE id = ?').get(req.user.id);
    if (!row || !row.active) return res.status(401).json({ error: 'Обліковий запис деактивовано' });
    if ((req.user.iat || 0) < (row.tokens_valid_after || 0)) return res.status(401).json({ error: 'Сесію завершено. Увійдіть заново.' });
    next();
  } catch {
    res.status(401).json({ error: 'Токен недійсний або прострочений' });
  }
}

// ── Middleware: admin only ───────────────────────────────────────
function adminOnly(req, res, next) {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: 'Доступ лише для адміністратора' });
  }
  next();
}

function issueToken(user) {
  return jwt.sign(
    { id: user.id, username: user.username, name: user.name, role: user.role },
    SECRET,
    { expiresIn: EXPIRES }
  );
}
// Owner mode (TG_OWNER_USERNAME=<login> in .env): every login code goes to the
// OWNER's Telegram only, and the owner passes it on to the person logging in.
// Without it, each user receives the code in their own linked Telegram.
function ownerLogin() { return (process.env.TG_OWNER_USERNAME || '').trim(); }
function ownerRow() {
  const login = ownerLogin();
  return login ? db.prepare('SELECT id, username, name, tg_chat_id FROM users WHERE username = ? AND active = 1').get(login) : null;
}
// Does this user have to link a Telegram chat to their own account?
function needsLink(user) {
  if (!telegram.enabled() || user.tg_chat_id) return false;
  return ownerLogin() ? user.username === ownerLogin() : true;
}
function publicUser(user) {
  return {
    id: user.id, username: user.username, name: user.name, role: user.role,
    tgEnabled: telegram.enabled(),
    tgLinked: !!user.tg_chat_id,
    tgNeedsLink: needsLink(user),
    tgOwnerMode: !!ownerLogin(),
  };
}

// ── Two-step login: after a correct password the server sends a 6-digit code
// to the user's linked Telegram chat; the session token is issued only once
// that code is entered. Challenges live in memory (5 min, 5 attempts).
const ROLE_LABELS = { admin: 'Адміністратор', manager: 'Менеджер', accountant: 'Бухгалтер' };
const challenges = new Map(); // id -> { userId, codeHash, expires, attempts }
const CHALLENGE_TTL = 5 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const sha = (v) => crypto.createHash('sha256').update(String(v)).digest();
setInterval(() => {
  const now = Date.now();
  for (const [id, c] of challenges) if (c.expires < now) challenges.delete(id);
}, 60 * 1000).unref();

// ── Security alerts to Telegram ─────────────────────────────────
// Recipient: the owner (owner mode) or, without it, every active admin who has Telegram linked.
function alertChats() {
  if (!telegram.enabled()) return [];
  if (ownerLogin()) { const o = ownerRow(); return o && o.tg_chat_id ? [o.tg_chat_id] : []; }
  return db.prepare("SELECT tg_chat_id FROM users WHERE role = 'admin' AND active = 1 AND tg_chat_id IS NOT NULL AND tg_chat_id != ''").all().map(r => r.tg_chat_id);
}
function notifySecurity(text) {
  try {
    for (const chat of alertChats()) telegram.sendMessage(chat, text).catch(e => console.error('[auth] alert send failed:', e.message));
  } catch (e) { console.error('[auth] alert failed:', e.message); }
}
const clip = (v, n = 40) => String(v || '').replace(/[\r\n]+/g, ' ').slice(0, n);
function registerFail(ip, username, what) {
  const f = guard.fail(ip, username);
  const c = guard.cfg();
  if (f.locked) { if (c.alertLock) notifySecurity(`🚫 AV_fleetOS: вхід заблоковано на ${c.lockMin} хв\n\nIP: ${ip}\nЛогін: «${clip(username)}»\nПричина: забагато невдалих спроб (${what}).`); }
  else if (f.ipCount === 3 && c.alertFailed) notifySecurity(`⚠️ AV_fleetOS: 3 невдалі спроби входу поспіль\n\nIP: ${ip}\nЛогін: «${clip(username)}»\n(${what})`);
  return f;
}
// Successful login: remember the IP; if it is a new IP for a user who has logged in before - tell the owner.
function onLoginSuccess(user, ip) {
  try {
    guard.success(user.username);
    if (!ip || ip === 'unknown') return;
    const known = db.prepare('SELECT 1 FROM login_ips WHERE user_id = ? AND ip = ?').get(user.id, ip);
    if (known) { db.prepare("UPDATE login_ips SET last_seen = datetime('now') WHERE user_id = ? AND ip = ?").run(user.id, ip); return; }
    const had = db.prepare('SELECT 1 FROM login_ips WHERE user_id = ? LIMIT 1').get(user.id);
    db.prepare('INSERT INTO login_ips (user_id, ip) VALUES (?, ?)').run(user.id, ip);
    if (had && guard.cfg().alertNewIp) notifySecurity(`🔔 AV_fleetOS: вхід з нового IP\n\nКористувач: ${user.name} (@${user.username})\nIP: ${ip}\nЯкщо це не він — скиньте пароль або натисніть «Вийти зі всіх» у розділі «Користувачі».`);
  } catch (e) { console.error('[auth] onLoginSuccess failed:', e.message); }
}

// POST /api/auth/login
router.post('/login', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password)
    return res.status(400).json({ error: 'Введіть логін та пароль' });
  const ip = guard.clientIp(req);
  const wait = guard.check(ip, username);
  if (wait) return res.status(429).json({ error: guard.waitText(wait) });

  const user = db.prepare('SELECT * FROM users WHERE username = ? AND active = 1').get(username);
  if (!user || !bcrypt.compareSync(password, user.password)) {
    logActivity({ action: 'login_failed', entityType: 'auth', summary: `Невдала спроба входу: «${String(username).slice(0, 60)}»`, ip });
    const f = registerFail(ip, username, 'невірний пароль');
    if (f.locked) return res.status(429).json({ error: guard.waitText(guard.lockMs()) });
    return res.status(401).json({ error: 'Невірний логін або пароль' });
  }

  // Who receives the code: the owner (owner mode) or the user themselves.
  let recipientChat = null, ownerMode = false;
  if (telegram.enabled()) {
    if (ownerLogin()) {
      ownerMode = true;
      const owner = ownerRow();
      recipientChat = owner && owner.tg_chat_id;
      // The owner has to be able to log in without a code to link his Telegram;
      // everybody else waits until that is done (never silently skipped).
      if (!recipientChat && user.username !== ownerLogin())
        return res.status(503).json({ error: 'Вхід тимчасово недоступний: адміністратор ще не налаштував підтвердження через Telegram.' });
    } else {
      recipientChat = user.tg_chat_id;
    }
  }

  if (recipientChat) {
    if (!guard.codeAllowed(user.id)) return res.status(429).json({ error: 'Забагато запитів коду підтвердження. Спробуйте через годину.' });
    guard.codeSent(user.id);
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const challengeId = crypto.randomBytes(24).toString('hex');
    const text = ownerMode
      ? `🔐 AV_fleetOS: запит на вхід\n\nКод: ${code}\n\nКористувач: ${user.name} (@${user.username})${ip ? '\nIP: ' + ip : ''}\n\nДійсний 5 хвилин. Передайте код лише цій людині, якщо ви очікуєте її вхід.`
      : `🔐 AV_fleetOS: код входу ${code}\n\nДійсний 5 хвилин. Вхід для «${user.name}»${ip ? ' з IP ' + ip : ''}.\nЯкщо це не ви — нікому не повідомляйте код і змініть пароль.`;
    try {
      await telegram.sendMessage(recipientChat, text);
    } catch (e) {
      console.error('[auth] telegram send failed:', e.message);
      return res.status(502).json({ error: 'Не вдалося надіслати код у Telegram. Спробуйте ще раз або зверніться до адміністратора.' });
    }
    challenges.set(challengeId, { userId: user.id, codeHash: sha(code), expires: Date.now() + CHALLENGE_TTL, attempts: 0 });
    return res.json({ needs2fa: true, challengeId });
  }

  logActivity({ action: 'login', entityType: 'auth', summary: 'Вхід у систему', userName: user.name || user.username, ip });
  onLoginSuccess(user, ip);
  res.json({ token: issueToken(user), user: publicUser(user) });
});

// POST /api/auth/login/verify — second step: the code from Telegram
router.post('/login/verify', (req, res) => {
  const { challengeId, code } = req.body || {};
  const ip = guard.clientIp(req);
  const wait = guard.check(ip);
  if (wait) return res.status(429).json({ error: guard.waitText(wait) });
  const c = challenges.get(String(challengeId || ''));
  if (!c || c.expires < Date.now()) {
    if (c) challenges.delete(challengeId);
    return res.status(401).json({ error: 'Код прострочено. Увійдіть заново.', expired: true });
  }
  c.attempts += 1;
  const ok = crypto.timingSafeEqual(sha(String(code || '').trim()), c.codeHash);
  if (!ok) {
    const cu = db.prepare('SELECT username FROM users WHERE id = ?').get(c.userId);
    const f = registerFail(ip, cu && cu.username, 'невірний код підтвердження');
    if (f.locked) { challenges.delete(challengeId); return res.status(429).json({ error: guard.waitText(guard.lockMs()), expired: true }); }
    if (c.attempts >= MAX_ATTEMPTS) {
      challenges.delete(challengeId);
      return res.status(401).json({ error: 'Забагато невірних спроб. Увійдіть заново.', expired: true });
    }
    logActivity({ action: 'login_failed', entityType: 'auth', summary: 'Невірний код підтвердження', userName: (db.prepare('SELECT name FROM users WHERE id = ?').get(c.userId) || {}).name, ip });
    return res.status(401).json({ error: `Невірний код (залишилось спроб: ${MAX_ATTEMPTS - c.attempts})` });
  }
  challenges.delete(challengeId);
  const user = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(c.userId);
  if (!user) return res.status(401).json({ error: 'Обліковий запис недоступний' });
  logActivity({ action: 'login', entityType: 'auth', summary: 'Вхід у систему (підтверджено через Telegram)', userName: user.name || user.username, ip });
  onLoginSuccess(user, ip);
  res.json({ token: issueToken(user), user: publicUser(user) });
});

// POST /api/auth/logout — only records the event in the activity log
// (tokens are stateless, the client simply discards its token).
router.post('/logout', auth, (req, res) => {
  logReq(req, { action: 'logout', entityType: 'auth', summary: 'Вихід із системи' });
  res.json({ ok: true });
});

// POST /api/auth/logout-all — admin only: every session of every user (all devices) is ended.
// The calling admin gets a fresh token and stays logged in. A token is accepted only if it was issued
// at/after `tokens_valid_after`; we set it 1 s ahead and give the admin's new token that same iat.
router.post('/logout-all', auth, adminOnly, (req, res) => {
  const t = Math.floor(Date.now() / 1000) + 1;
  db.prepare('UPDATE users SET tokens_valid_after = ?').run(t);
  logReq(req, { action: 'logout', entityType: 'auth', summary: 'Адміністратор завершив усі сесії («Вийти зі всіх»)' });
  const me = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(req.user.id);
  const token = jwt.sign({ id: me.id, username: me.username, name: me.name, role: me.role, iat: t }, SECRET, { expiresIn: EXPIRES });
  if (guard.cfg().alertLogoutAll) notifySecurity(`🔒 AV_fleetOS: адміністратор ${me.name} (@${me.username}) завершив усі сесії («Вийти зі всіх»).`);
  res.json({ ok: true, token });
});

// POST /api/auth/check-password — verifies the current user's own password
// (used by "change password"); never sends a Telegram code.
router.post('/check-password', auth, (req, res) => {
  const user = db.prepare('SELECT password FROM users WHERE id = ?').get(req.user.id);
  const ok = !!user && bcrypt.compareSync(String(req.body?.password || ''), user.password);
  if (!ok) return res.status(401).json({ error: 'Невірний пароль' });
  res.json({ ok: true });
});

// GET /api/auth/me
router.get('/me', auth, (req, res) => {
  const row = db.prepare('SELECT username, tg_chat_id FROM users WHERE id = ?').get(req.user.id);
  res.json({ ...req.user, tgEnabled: telegram.enabled(), tgLinked: !!(row && row.tg_chat_id), tgNeedsLink: !!row && needsLink(row), tgOwnerMode: !!ownerLogin() });
});

// ── Telegram linking (for the logged-in user) ────────────────────
// POST /api/auth/telegram/link-code
router.post('/telegram/link-code', auth, async (req, res) => {
  if (!telegram.enabled()) return res.status(400).json({ error: 'Підтвердження через Telegram не увімкнено' });
  const me = db.prepare('SELECT username, tg_chat_id FROM users WHERE id = ?').get(req.user.id);
  if (ownerLogin() && me.username !== ownerLogin())
    return res.status(403).json({ error: 'Прив\'язка Telegram потрібна лише власнику.' });
  const code = telegram.createLinkCode(req.user.id);
  const bot = await telegram.getBotUsername();
  res.json({ code, bot, url: bot ? `https://t.me/${bot}?start=${code}` : null, expiresInMin: 10 });
});
// GET /api/auth/telegram/status
router.get('/telegram/status', auth, (req, res) => {
  const row = db.prepare('SELECT tg_chat_id, tg_username FROM users WHERE id = ?').get(req.user.id);
  res.json({ enabled: telegram.enabled(), linked: !!(row && row.tg_chat_id), username: row?.tg_username || null });
});

// ── User management (admin only) ─────────────────────────────────

// GET /api/auth/users-lite — active users for pickers (e.g. «Кому» in reminders); no admin rights needed
router.get('/users-lite', auth, (req, res) => {
  const rows = db.prepare('SELECT id, name, username, tg_chat_id FROM users WHERE active = 1 ORDER BY name').all();
  res.json(rows.map(u => ({ id: u.id, name: u.name || u.username, tg: !!u.tg_chat_id })));
});

// GET /api/auth/users
router.get('/users', auth, adminOnly, (req, res) => {
  const users = db.prepare('SELECT id, username, name, role, active, created_at, tg_chat_id, tg_username FROM users').all()
    .map(({ tg_chat_id, ...u }) => ({
      ...u, tgLinked: !!tg_chat_id,
      tgRole: !telegram.enabled() ? 'off' : (ownerLogin() ? (u.username === ownerLogin() ? 'owner' : 'none') : 'self'),
    }));
  res.json(users);
});

// POST /api/auth/users
router.post('/users', auth, adminOnly, (req, res) => {
  const { username, password, name, role = 'manager' } = req.body;
  if (!username || !password || !name)
    return res.status(400).json({ error: 'Заповніть всі поля' });
  if (!['admin', 'manager', 'accountant'].includes(role))
    return res.status(400).json({ error: 'Невірна роль' });

  const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
  if (existing) return res.status(409).json({ error: 'Логін вже зайнятий' });

  const hash = bcrypt.hashSync(password, 10);
  const result = db.prepare(
    'INSERT INTO users (username, password, name, role) VALUES (?, ?, ?, ?)'
  ).run(username, hash, name, role);

  logReq(req, {
    action: 'create', entityType: 'user', entityId: result.lastInsertRowid,
    summary: `${name} (@${username}) — ${ROLE_LABELS[role] || role}`,
    details: [{ label: 'Роль', to: ROLE_LABELS[role] || role }],
  });
  res.status(201).json({ id: result.lastInsertRowid, username, name, role });
});

// PUT /api/auth/users/:id — власний пароль або адмін
router.put('/users/:id', auth, (req, res) => {
  const targetId = parseInt(req.params.id);
  const isSelf = targetId === req.user.id;
  const isAdmin = req.user.role === 'admin';
  if (!isSelf && !isAdmin) return res.status(403).json({ error: 'Немає доступу' });
  const { name, role, active, password, tgReset } = req.body;
  if (tgReset && isAdmin) {
    const owner = ownerRow();
    if (owner && owner.id === targetId && req.user.id !== owner.id)
      return res.status(403).json({ error: 'Прив\'язку власника може скинути лише він сам.' });
  }
  const userBefore = db.prepare('SELECT username, name, role, active FROM users WHERE id = ?').get(targetId);
  if (password) db.prepare('UPDATE users SET password = ? WHERE id = ?').run(bcrypt.hashSync(password, 10), targetId);
  if (name && isAdmin) db.prepare('UPDATE users SET name = ? WHERE id = ?').run(name, targetId);
  if (role && isAdmin) db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, targetId);
  if (tgReset && isAdmin) db.prepare('UPDATE users SET tg_chat_id = NULL, tg_username = NULL WHERE id = ?').run(targetId);
  if (active !== undefined && isAdmin) db.prepare('UPDATE users SET active = ? WHERE id = ?').run(active ? 1 : 0, targetId);

  const userChanges = [];
  if (password) userChanges.push({ label: 'Пароль', to: 'змінено' });
  if (name && isAdmin && userBefore && name !== userBefore.name) userChanges.push({ label: 'Ім\'я', from: userBefore.name, to: name });
  if (role && isAdmin && userBefore && role !== userBefore.role) userChanges.push({ label: 'Роль', from: ROLE_LABELS[userBefore.role] || userBefore.role, to: ROLE_LABELS[role] || role });
  if (active !== undefined && isAdmin && userBefore && (active ? 1 : 0) !== userBefore.active) userChanges.push({ label: 'Доступ', from: userBefore.active ? 'активний' : 'вимкнений', to: active ? 'активний' : 'вимкнений' });
  if (tgReset && isAdmin) userChanges.push({ label: 'Telegram', to: 'прив\'язку скинуто' });
  if (userChanges.length) {
    logReq(req, {
      action: 'update', entityType: 'user', entityId: targetId,
      summary: `${userBefore ? userBefore.name + ' (@' + userBefore.username + ')' : 'користувач №' + targetId} — ${userChanges.map(c => c.label).join(', ')}`,
      details: userChanges,
    });
  }
  res.json({ ok: true });
});

// DELETE /api/auth/users/:id
router.delete('/users/:id', auth, adminOnly, (req, res) => {
  if (parseInt(req.params.id) === req.user.id)
    return res.status(400).json({ error: 'Не можна видалити власний акаунт' });
  const delUser = db.prepare('SELECT username, name, role FROM users WHERE id = ?').get(req.params.id);
  db.prepare('DELETE FROM users WHERE id = ?').run(req.params.id);
  logReq(req, {
    action: 'delete', entityType: 'user', entityId: req.params.id,
    summary: delUser ? `${delUser.name} (@${delUser.username})` : `користувач №${req.params.id}`, snapshot: delUser || undefined,
  });
  res.json({ ok: true });
});

module.exports = { router, auth, adminOnly };
