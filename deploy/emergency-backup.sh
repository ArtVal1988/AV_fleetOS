#!/bin/bash
# AV_fleetOS — ЕКСТРЕННА копія за мінімум часу (коли сервер ледь живий і «вікно» коротке).
#   bash /root/emergency.sh            → БАЗА (графік, замовлення, клієнти, авто, налаштування): секунди
#   bash /root/emergency.sh uploads    → ФАЙЛИ (документи, фото, страхові справи): довше, робити другим кроком
# Що робить режим «база»:
#   1) безпечно копіює базу «на ходу» (VACUUM INTO) і перевіряє цілісність;
#   2) зберігає .env (секрети — тільки на диску, у Telegram НЕ йде);
#   3) стискає і ШИФРУЄ базу паролем (який ви вводите), перевіряє, що розшифровується;
#   4) надсилає зашифровану базу в Telegram адміністратору (через бота системи) — копія опиняється ПОЗА сервером;
#   5) друкує готові команди, щоб забрати все на свій комп'ютер (scp).
# Нічого не зупиняє, не видаляє і не змінює на основі.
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

mkdir -p "$OUT" || { echo "❌ Не можу створити $OUT"; exit 1; }
FREE_MB=$(df -Pm "$OUT_ROOT" | awk 'NR==2{print $4}')
echo "Папка копії: $OUT   (вільно на диску: ${FREE_MB} МБ)"

if [ "$MODE" = "uploads" ]; then
    [ -d "$PROD_DIR/uploads" ] || { echo "ℹ️  Папки uploads немає — нічого копіювати"; exit 0; }
    echo "⏳ Пакую файли (може тривати кілька хвилин)..."
    tar czf "$OUT/uploads.tar.gz" -C "$PROD_DIR" uploads || { echo "❌ Не вдалося запакувати файли"; exit 1; }
    echo "✅ Файли: $(du -h "$OUT/uploads.tar.gz" | cut -f1), файлів: $(find "$PROD_DIR/uploads" -type f | wc -l)"
    echo
    echo "ЗАБРАТИ НА СВІЙ КОМП'ЮТЕР (виконати НА КОМП'ЮТЕРІ, не на сервері):"
    echo "  scp root@$SERVER_IP:$OUT/uploads.tar.gz ."
    exit 0
fi

DB=$(resolve_db)
[ -f "$DB" ] || { echo "❌ Не знайдено базу: $DB"; exit 1; }
echo "База: $DB"
cd "$PROD_DIR" || exit 1

# 1) База (VACUUM INTO — безпечна копія «на ходу»)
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

# 2) .env (тільки на диск)
[ -f "$PROD_DIR/.env" ] && cp "$PROD_DIR/.env" "$OUT/env.backup" && echo "✅ .env збережено (лише на диск)"

# 3) Стискання + шифрування паролем
gzip -9 -c "$OUT/AV_fleetOS.db" > "$OUT/AV_fleetOS.db.gz"
if [ -z "${BACKUP_PASS:-}" ]; then
    echo
    echo "Придумайте ПАРОЛЬ для копії бази (запишіть його в надійне місце — без нього копію не відкрити)."
    read -r -s -p "Пароль: " P1; echo; read -r -s -p "Ще раз: " P2; echo
    [ -n "$P1" ] && [ "$P1" = "$P2" ] || { echo "❌ Паролі не збігаються або порожні. Запустіть ще раз."; exit 1; }
    export BACKUP_PASS="$P1"
fi
openssl enc -aes-256-cbc -pbkdf2 -salt -pass env:BACKUP_PASS -in "$OUT/AV_fleetOS.db.gz" -out "$OUT/AV_fleetOS.db.gz.enc" \
  && openssl enc -d -aes-256-cbc -pbkdf2 -pass env:BACKUP_PASS -in "$OUT/AV_fleetOS.db.gz.enc" | cmp -s - "$OUT/AV_fleetOS.db.gz" \
  && echo "✅ Зашифровано і перевірено розшифровкою: $(du -h "$OUT/AV_fleetOS.db.gz.enc" | cut -f1)" \
  || { echo "❌ Шифрування не вдалося"; exit 1; }
rm -f "$OUT/AV_fleetOS.db.gz"

# 4) Telegram адміністратору (поза сервером)
TOKEN=$(env_get TELEGRAM_BOT_TOKEN)
API="${TELEGRAM_API_BASE:-https://api.telegram.org}"
CHAT="${TG_CHAT_ID:-}"
if [ -z "$CHAT" ]; then
    CHAT=$(DB="$DB" node -e "
const { DatabaseSync } = require('node:sqlite');
try { const r = new DatabaseSync(process.env.DB, {readOnly:true}).prepare(\"SELECT tg_chat_id FROM users WHERE role='admin' AND active=1 AND tg_chat_id IS NOT NULL AND tg_chat_id<>'' ORDER BY id LIMIT 1\").get(); if (r) process.stdout.write(String(r.tg_chat_id)); } catch(e) {}
" 2>/dev/null | grep -v ExperimentalWarning)
fi
SENT=0
if [ -n "$TOKEN" ] && [ -n "$CHAT" ]; then
    SIZE=$(stat -c %s "$OUT/AV_fleetOS.db.gz.enc")
    if [ "$SIZE" -gt 48000000 ]; then
        echo "ℹ️  Копія завелика для Telegram (>48 МБ) — не надсилаю, заберіть через scp."
    else
        R=$(curl -s -m 120 -F "chat_id=$CHAT" -F "caption=AV_fleetOS: екстрена копія бази $STAMP (зашифровано)" -F "document=@$OUT/AV_fleetOS.db.gz.enc" "$API/bot$TOKEN/sendDocument")
        if echo "$R" | grep -q '"ok":true'; then SENT=1; echo "✅ Копію надіслано в Telegram адміністратору"; else echo "⚠️  Telegram не прийняв файл (заберіть через scp). Відповідь: $(echo "$R" | cut -c1-160)"; fi
    fi
else
    echo "ℹ️  Telegram не налаштований (немає токена або чату адміна) — заберіть через scp."
fi

echo
echo "════════════ ГОТОВО ════════════"
echo "На сервері:  $OUT"
echo "ЗАБРАТИ НА СВІЙ КОМП'ЮТЕР (виконати НА КОМП'ЮТЕРІ, не на сервері):"
echo "  scp -r root@$SERVER_IP:$OUT ."
echo "Як відкрити копію з Telegram/комп'ютера (потрібен пароль):"
echo "  openssl enc -d -aes-256-cbc -pbkdf2 -in AV_fleetOS.db.gz.enc | gunzip > AV_fleetOS.db"
echo "Наступний крок (файли документів):  bash $0 uploads"
