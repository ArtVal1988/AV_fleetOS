const router = require('express').Router();
const db = require('../db');
const { auth } = require('./auth');
const { logReq, diffData, changedLabels } = require('../activityLog');
const PART_LABELS = { name: 'Назва', part_number: 'Артикул', quantity: 'Кількість', price: 'Ціна', supplier: 'Постачальник', manufacturer: 'Виробник', vehicles: 'Авто' };
// «vehicles» travels as an array of model names, is stored as a JSON string
const vehiclesToDb = v => Array.isArray(v) ? JSON.stringify([...new Set(v.map(x => String(x).trim()).filter(Boolean))]) : null;
const partLabel = r => [r.name, r.part_number].filter(Boolean).join(' · ');

// GET /api/spare-parts — list all parts, newest-name-first is unhelpful, sort by name
router.get('/', auth, (req, res) => {
  const rows = db.prepare('SELECT * FROM spare_parts ORDER BY name COLLATE NOCASE').all();
  res.json(rows);
});

// GET /api/spare-parts/moves — all manual movements (sales / write-offs to a car), newest first
router.get('/moves', auth, (req, res) => {
  res.json(db.prepare('SELECT * FROM spare_part_moves ORDER BY move_date DESC, id DESC').all());
});

// POST /api/spare-parts/:id/move — { type:'sale'|'use', qty, amount, date, buyer, vehicleId, vehicleLabel, comment }
// Takes `qty` from stock and records the movement.
router.post('/:id/move', auth, (req, res) => {
  const id = Number(req.params.id);
  const part = db.prepare('SELECT * FROM spare_parts WHERE id = ?').get(id);
  if (!part) return res.status(404).json({ error: 'Не знайдено' });
  const b = req.body || {};
  const type = b.type === 'sale' ? 'sale' : (b.type === 'use' ? 'use' : null);
  if (!type) return res.status(400).json({ error: 'Невірний тип руху' });
  const qty = Number(b.qty);
  if (!Number.isFinite(qty) || qty <= 0) return res.status(400).json({ error: 'Вкажіть кількість' });
  const amount = type === 'sale' ? (Number(b.amount) || 0) : 0;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(b.date || '') ? b.date : new Date().toISOString().slice(0, 10);
  const user = (req.user && (req.user.name || req.user.username)) || null;
  const info = db.prepare(
    `INSERT INTO spare_part_moves (part_id, type, qty, amount, move_date, buyer, vehicle_id, vehicle_label, comment, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, type, qty, amount, date, b.buyer ? String(b.buyer).trim() : null,
    Number.isFinite(Number(b.vehicleId)) && b.vehicleId != null ? Number(b.vehicleId) : null,
    b.vehicleLabel ? String(b.vehicleLabel).trim() : null, b.comment ? String(b.comment).trim() : null, user);
  const newQty = part.quantity - qty;
  db.prepare(`UPDATE spare_parts SET quantity=?, updated_at=datetime('now') WHERE id=?`).run(newQty, id);
  logReq(req, {
    action: 'update', entityType: 'spare_part', entityId: id,
    summary: `${partLabel(part)} — ${type === 'sale' ? 'продано' : 'списано на авто'}: ${qty} шт` + (type === 'sale' && amount ? ` за ${amount} ₴` : (b.vehicleLabel ? ` (${b.vehicleLabel})` : '')),
    details: [{ label: 'Залишок', from: String(part.quantity), to: String(newQty) }],
  });
  res.json({ part: db.prepare('SELECT * FROM spare_parts WHERE id = ?').get(id), move: db.prepare('SELECT * FROM spare_part_moves WHERE id = ?').get(info.lastInsertRowid) });
});

// DELETE /api/spare-parts/moves/:mid — cancel a movement and return the quantity to stock
router.delete('/moves/:mid', auth, (req, res) => {
  const mid = Number(req.params.mid);
  const mv = db.prepare('SELECT * FROM spare_part_moves WHERE id = ?').get(mid);
  if (!mv) return res.status(404).json({ error: 'Не знайдено' });
  const part = db.prepare('SELECT * FROM spare_parts WHERE id = ?').get(mv.part_id);
  db.prepare('DELETE FROM spare_part_moves WHERE id = ?').run(mid);
  if (part) {
    const newQty = part.quantity + mv.qty;
    db.prepare(`UPDATE spare_parts SET quantity=?, updated_at=datetime('now') WHERE id=?`).run(newQty, part.id);
    logReq(req, {
      action: 'update', entityType: 'spare_part', entityId: part.id,
      summary: `${partLabel(part)} — скасовано запис руху (${mv.type === 'sale' ? 'продаж' : 'списання'} ${mv.qty} шт), повернуто на склад`,
      details: [{ label: 'Залишок', from: String(part.quantity), to: String(newQty) }],
    });
  }
  res.json({ ok: true, part: part ? db.prepare('SELECT * FROM spare_parts WHERE id = ?').get(part.id) : null });
});

// POST /api/spare-parts — add a new part
router.post('/', auth, (req, res) => {
  const { name, partNumber, quantity, price, supplier, manufacturer, vehicles } = req.body;
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'Назва обов\'язкова' });
  const info = db.prepare(
    `INSERT INTO spare_parts (name, part_number, quantity, price, supplier, manufacturer, vehicles, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))`
  ).run(String(name).trim(), partNumber ? String(partNumber).trim() : null, Number(quantity) || 0, Number(price) || 0, supplier ? String(supplier).trim() : null, manufacturer ? String(manufacturer).trim() : null, vehiclesToDb(vehicles));
  const row = db.prepare('SELECT * FROM spare_parts WHERE id = ?').get(info.lastInsertRowid);
  logReq(req, {
    action: 'create', entityType: 'spare_part', entityId: row.id,
    summary: partLabel(row), snapshot: row,
    details: [{ label: 'Кількість', to: String(row.quantity) }, { label: 'Ціна', to: String(row.price) }],
  });
  res.json(row);
});

// PUT /api/spare-parts/:id — edit a part
router.put('/:id', auth, (req, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM spare_parts WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'Не знайдено' });
  const { name, partNumber, quantity, price, supplier, manufacturer, vehicles } = req.body;
  db.prepare(
    `UPDATE spare_parts SET name=?, part_number=?, quantity=?, price=?, supplier=?, manufacturer=?, vehicles=?, updated_at=datetime('now') WHERE id=?`
  ).run(
    name != null ? String(name).trim() : existing.name,
    partNumber != null ? String(partNumber).trim() : existing.part_number,
    quantity != null ? Number(quantity) : existing.quantity,
    price != null ? Number(price) : existing.price,
    supplier != null ? String(supplier).trim() : existing.supplier,
    manufacturer != null ? String(manufacturer).trim() : existing.manufacturer,
    Array.isArray(vehicles) ? vehiclesToDb(vehicles) : existing.vehicles,
    id
  );
  const updated = db.prepare('SELECT * FROM spare_parts WHERE id = ?').get(id);
  const changes = diffData(existing, updated, PART_LABELS);
  if (changes.length) {
    logReq(req, {
      action: 'update', entityType: 'spare_part', entityId: id,
      summary: `${partLabel(updated)} — ${changedLabels(changes)}`, snapshot: { before: existing, after: updated },
      details: changes,
    });
  }
  res.json(updated);
});

// DELETE /api/spare-parts/:id
router.delete('/:id', auth, (req, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM spare_parts WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'Не знайдено' });
  // ?mergeInto=<id> (used by «Об'єднати»): the movement history moves to the kept card instead of being dropped
  const into = Number(req.query.mergeInto);
  if (into && into !== id && db.prepare('SELECT id FROM spare_parts WHERE id = ?').get(into)) {
    db.prepare('UPDATE spare_part_moves SET part_id = ? WHERE part_id = ?').run(into, id);
  } else {
    db.prepare('DELETE FROM spare_part_moves WHERE part_id = ?').run(id);
  }
  db.prepare('DELETE FROM spare_parts WHERE id = ?').run(id);
  logReq(req, { action: 'delete', entityType: 'spare_part', entityId: id, summary: partLabel(existing), snapshot: existing });
  res.json({ ok: true });
});

// POST /api/spare-parts/:id/deduct — subtract `amount` from stock (used when a
// repair record consumes a part). Negative amount = return to stock (undo).
router.post('/:id/deduct', auth, (req, res) => {
  const id = Number(req.params.id);
  const amount = Number(req.body.amount);
  if (!Number.isFinite(amount)) return res.status(400).json({ error: 'Невірна кількість' });
  const existing = db.prepare('SELECT * FROM spare_parts WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'Не знайдено' });
  const newQty = existing.quantity - amount;
  db.prepare(`UPDATE spare_parts SET quantity=?, updated_at=datetime('now') WHERE id=?`).run(newQty, id);
  logReq(req, {
    action: 'update', entityType: 'spare_part', entityId: id,
    summary: `${partLabel(existing)} — ${amount >= 0 ? 'списано зі складу' : 'повернуто на склад'}: ${Math.abs(amount)}`,
    details: [{ label: 'Залишок', from: String(existing.quantity), to: String(newQty) }],
  });
  res.json(db.prepare('SELECT * FROM spare_parts WHERE id = ?').get(id));
});

module.exports = router;
