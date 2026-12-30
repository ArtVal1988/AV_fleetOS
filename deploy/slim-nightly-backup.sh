#!/bin/bash
# AV_fleetOS — зменшує нічний бекап /root/backup.sh: код основи архівується БЕЗ папки uploads.
# Чому: uploads (≈1.4 GB) і так щоночі копіюється у OneDrive (rclone), а в локальний архів потрапляла ще раз,
# через що кожна щоденна копія важила 1.6–1.8 GB. Після цього — десятки мегабайт.
# Скрипт безпечний: робить копію /root/backup.sh.bak і змінює лише рядок архівації prod-коду. Можна запускати повторно.
set -e
F=/root/backup.sh
[ -f "$F" ] || { echo "❌ Немає $F"; exit 1; }
if grep -q "exclude='uploads'" "$F"; then
    echo "✅ Вже виправлено раніше — нічого міняти не треба."
    exit 0
fi
cp "$F" "$F.bak"
python3 - "$F" <<'PY'
import sys
p = sys.argv[1]
s = open(p, encoding='utf-8').read()
old = "tar --exclude='node_modules' -czf \"$BACKUP_DIR/prod-code.tar.gz\""
new = "tar --exclude='node_modules' --exclude='uploads' -czf \"$BACKUP_DIR/prod-code.tar.gz\""
if old not in s:
    print("❌ Не знайшов очікуваний рядок у backup.sh — нічого не змінено."); sys.exit(1)
open(p, 'w', encoding='utf-8').write(s.replace(old, new, 1))
print("✅ Готово: prod-code.tar.gz тепер без uploads (копія старого скрипта: /root/backup.sh.bak)")
PY
echo "--- Зміна:"
diff "$F.bak" "$F" || true
