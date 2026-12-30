#!/bin/bash
# AV_fleetOS — зменшує нічний бекап /root/backup.sh: код основи архівується БЕЗ папки uploads.
# Чому: uploads (≈1.4 GB) і так щоночі копіюється у OneDrive (rclone), а в локальний архів потрапляла ще раз,
# через що кожна щоденна копія важила 1.6–1.8 GB. Після цього — десятки мегабайт.
# Також: архів git-репозиторію (git-repo.tar.gz, ≈470 MB) більше не містить історії .git — код і так лежить на GitHub.
# Скрипт безпечний: робить копію /root/backup.sh.bak і змінює лише рядки архівації. Можна запускати повторно.
set -e
F=/root/backup.sh
[ -f "$F" ] || { echo "❌ Немає $F"; exit 1; }
[ -f "$F.bak" ] || cp "$F" "$F.bak"
python3 - "$F" <<'PY'
import sys
p = sys.argv[1]
s = open(p, encoding='utf-8').read()
changed = []
pairs = [
  ("tar --exclude='node_modules' -czf \"$BACKUP_DIR/prod-code.tar.gz\"",
   "tar --exclude='node_modules' --exclude='uploads' -czf \"$BACKUP_DIR/prod-code.tar.gz\"", "prod-code без uploads"),
  ("tar --exclude='node_modules' -czf \"$BACKUP_DIR/git-repo.tar.gz\"",
   "tar --exclude='node_modules' --exclude='.git' -czf \"$BACKUP_DIR/git-repo.tar.gz\"", "git-repo без історії .git"),
]
for old, new, what in pairs:
    if new in s:
        print("• вже було:", what)
    elif old in s:
        s = s.replace(old, new, 1); changed.append(what); print("✅ змінено:", what)
    else:
        print("⚠️ не знайшов рядок для:", what)
open(p, 'w', encoding='utf-8').write(s)
PY
echo "--- Зміна:"
diff "$F.bak" "$F" || true
