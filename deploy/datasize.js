// AV_fleetOS — скільки даних сайт тягне після входу (те, що віддають /api/bookings, /vehicles, /clients ...).
// Тільки ЧИТАЄ базу, нічого не змінює.   node /var/www/AV_fleetOS/deploy/datasize.js [шлях_до.db]
const { DatabaseSync } = require('node:sqlite');
const path = process.argv[2] || '/var/www/AV_fleetOS-server/AV_fleetOS.db';
const db = new DatabaseSync(path, { readOnly: true });
const mb = n => (n / 1048576).toFixed(2) + ' МБ';
function measure(label, sql, col, extra) {
  const t0 = Date.now();
  const rows = db.prepare(sql).all();
  let total = 0, big = [];
  for (const r of rows) {
    const s = String(r[col] || '');
    total += s.length;
    big.push([s.length, r.id]);
  }
  const t1 = Date.now();
  rows.forEach(r => { try { JSON.parse(r[col]); } catch (e) {} });
  const t2 = Date.now();
  big.sort((a, b) => b[0] - a[0]);
  console.log(`${label.padEnd(12)} рядків: ${String(rows.length).padStart(5)}  дані: ${mb(total).padStart(9)}  читання: ${t1 - t0} мс  розбір: ${t2 - t1} мс  найбільший запис: id ${big[0] ? big[0][1] : '-'} = ${big[0] ? mb(big[0][0]) : '-'}`);
  return total;
}
console.log('База:', path);
let sum = 0;
sum += measure('bookings', 'SELECT id, data FROM bookings', 'data');
sum += measure('vehicles', 'SELECT id, service_data FROM vehicles', 'service_data');
sum += measure('clients', 'SELECT id, data FROM clients', 'data');
sum += measure('stickers', 'SELECT id, data FROM stickers', 'data');
sum += measure('settings', 'SELECT rowid AS id, value FROM settings', 'value');
console.log('\nРАЗОМ те, що вантажиться при кожному вході/оновленні:', mb(sum), '(без стиснення)');
console.log('\nНе вантажиться при вході, але займає місце:');
try { console.log('activity_log:', db.prepare('SELECT COUNT(*) c, SUM(LENGTH(snapshot)) s FROM activity_log').get()); } catch (e) {}
console.log('\nВеликі ключі налаштувань:');
db.prepare('SELECT key, LENGTH(value) l FROM settings ORDER BY l DESC LIMIT 5').all().forEach(r => console.log(' ', r.key, mb(r.l)));
