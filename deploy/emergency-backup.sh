#!/bin/bash
# AV_fleetOS — ЕКСТРЕННА копія за мінімум часу (коли сервер ледь живий і «вікно» коротке).
#   bash /root/emergency.sh            → БАЗА (графік, замовлення, клієнти, авто, налаштування) + .env: секунди
#   bash /root/emergency.sh uploads    → ФАЙЛИ (документи, фото, страхові справи): довше, другим кроком
# База копіюється безпечно «на ходу» (VACUUM INTO) з перевіркою цілісності. Нічого не зупиняє, не видаляє і не змінює.
# В кінці скрипт друкує готові команди, щоб забрати копію на комп'ютер (Windows: папка C:\Backup).
PROD_DIR="${PROD_DIR:-/var/www/AV_fleetOS-server}"
OUT_ROOT="${OUT_ROOT:-/root/emergency}"
MODE="${1:-db}"
STAMP=$(date +%Y%m%d-%H%M%S)
OUT="$OUT_ROOT/$STAMP"
umask 077
set -u

env_get() { [ -f "$PROD_DIR/.env" ] && grep -E "^$1=" "$PROD_DIR/.env" | tail -1 | cut -d= -f2- | tr -d '"' | tr -d "'" | tr -d '\r'; }
resolve_db() {
    local p; p=$(env_get DB_PATH); [ -z "$p" ] && p="./AV_fleetOS.db"
    case "$p" in /*) echo "$p";; *) echo "$PROD_DIR/${p#./}";; esac
}
SERVER_IP=$(hostname -I 2>/dev/null | awk '{print $1}'); SERVER_IP="${SERVER_IP:-IP_СЕРВЕРА}"
HOST="${SCP_HOST:-av-fcs.com}"

mkdir -p "$OUT" || { echo "❌ Не можу створити $OUT"; exit 1; }
FREE_MB=$(df -Pm "$OUT_ROOT" | awk 'NR==2{print $4}')
echo "Папка копії: $OUT   (вільно на диску: ${FREE_MB} МБ)"

howto() { # $1 = що забираємо (шлях на сервері)
    echo
    echo "════════════ ГОТОВО ════════════"
    echo "ЗАБРАТИ НА КОМП'ЮТЕР — виконати у PowerShell НА КОМП'ЮТЕРІ (не на сервері):"
    echo "  mkdir C:\\Backup -ErrorAction SilentlyContinue"
    echo "  scp -r root@$HOST:$1 C:\\Backup"
    echo "Якщо адреса $HOST не відкривається, замініть її на IP:"
    echo "  scp -r root@$SERVER_IP:$1 C:\\Backup"
    echo "(при першому підключенні напишіть yes і введіть пароль від сервера)"
}

if [ "$MODE" = "uploads" ]; then
    [ -d "$PROD_DIR/uploads" ] || { echo "ℹ️  Папки uploads немає — нічого копіювати"; exit 0; }
    echo "⏳ Пакую файли (може тривати кілька хвилин)..."
    tar czf "$OUT/uploads.tar.gz" -C "$PROD_DIR" uploads || { echo "❌ Не вдалося запакувати файли"; exit 1; }
    echo "✅ Файли: $(du -h "$OUT/uploads.tar.gz" | cut -f1), файлів: $(find "$PROD_DIR/uploads" -type f | wc -l)"
    howto "$OUT"
    exit 0
fi

DB=$(resolve_db)
[ -f "$DB" ] || { echo "❌ Не знайдено базу: $DB"; exit 1; }
echo "База: $DB"
cd "$PROD_DIR" || exit 1

PROD_DB="$DB" OUT_DB="$OUT/AV_fleetOS.db" node -e "
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.env.PROD_DB);
db.exec(\"VACUUM INTO '\" + process.env.OUT_DB.replace(/'/g, \"''\") + \"'\");
const c = new DatabaseSync(process.env.OUT_DB);
const n = t => { try { return c.prepare('SELECT COUNT(*) n FROM '+t).get().n; } catch(e) { return '—'; } };
console.log('✅ База скопійована: замовлень', n('bookings'), '| авто', n('vehicles'), '| клієнтів', n('clients'), '| стікерів', n('stickers'));
console.log('   Перевірка цілісності:', Object.values(c.prepare('PRAGMA integrity_check').get())[0]);
" 2>&1 | grep -v ExperimentalWarning | grep -v "node --trace-warnings"
[ -s "$OUT/AV_fleetOS.db" ] || { echo "❌ Копія бази не створилась"; exit 1; }
echo "   Розмір: $(du -h "$OUT/AV_fleetOS.db" | cut -f1)   SHA256: $(sha256sum "$OUT/AV_fleetOS.db" | cut -d' ' -f1)"

[ -f "$PROD_DIR/.env" ] && cp "$PROD_DIR/.env" "$OUT/env.backup" && echo "✅ .env збережено (секрети — зберігайте копію в безпеці)"

howto "$OUT"
echo
echo "Перевірити на комп'ютері, що база дісталась цілою (хеш має збігатися з SHA256 вище):"
echo "  certutil -hashfile C:\\Backup\\$STAMP\\AV_fleetOS.db SHA256"
echo "Наступний крок (файли документів):  bash $0 uploads"
