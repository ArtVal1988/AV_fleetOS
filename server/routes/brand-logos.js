// Custom car-brand logos (Налаштування → Логотипи авто). Stored as 256×256 PNG in
// uploads/brands/<slug>.png and take priority over the bundled public/brands set.
// GET is public (the app reads it before login, like /brands/index.json); changes are admin-only.
const router = require('express').Router();
const path = require('path');
const fs = require('fs');
const sharp = require('sharp');
const { auth, adminOnly } = require('./auth');

const DIR = path.join(__dirname, '..', 'uploads', 'brands');
const SLUG_RE = /^[a-z0-9а-яіїєґ-]{1,60}$/;
const MAX_BYTES = 6 * 1024 * 1024;

function list() {
  const out = {};
  try {
    for (const f of fs.readdirSync(DIR)) {
      if (!f.endsWith('.png')) continue;
      const slug = f.slice(0, -4);
      if (!SLUG_RE.test(slug)) continue;
      out[slug] = { url: '/uploads/brands/' + encodeURIComponent(f), v: Math.round(fs.statSync(path.join(DIR, f)).mtimeMs) };
    }
  } catch { /* folder does not exist yet */ }
  return out;
}

router.get('/', (req, res) => {
  res.set('Cache-Control', 'no-store').json({ logos: list() });
});

router.put('/:slug', auth, adminOnly, async (req, res) => {
  const slug = String(req.params.slug || '');
  if (!SLUG_RE.test(slug)) return res.status(400).json({ error: 'Некоректна назва марки' });
  const m = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)$/.exec(String((req.body && req.body.dataUrl) || ''));
  if (!m) return res.status(400).json({ error: 'Потрібне зображення PNG, JPG, WEBP або GIF' });
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length || buf.length > MAX_BYTES) return res.status(400).json({ error: 'Файл завеликий (до 6 МБ)' });
  try {
    fs.mkdirSync(DIR, { recursive: true });
    await sharp(buf).rotate()
      .resize(256, 256, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png().toFile(path.join(DIR, slug + '.png'));
  } catch (e) {
    return res.status(400).json({ error: 'Не вдалося прочитати зображення' });
  }
  res.json({ logos: list() });
});

router.delete('/:slug', auth, adminOnly, (req, res) => {
  const slug = String(req.params.slug || '');
  if (!SLUG_RE.test(slug)) return res.status(400).json({ error: 'Некоректна назва марки' });
  try { fs.unlinkSync(path.join(DIR, slug + '.png')); } catch { /* already gone */ }
  res.json({ logos: list() });
});

module.exports = router;
