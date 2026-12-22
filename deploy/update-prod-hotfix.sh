#!/bin/bash
# AV_fleetOS — ТОЧКОВЕ оновлення ОСНОВИ (порт 3000) із вказаної гілки/коміту,
# БЕЗ git pull main і без зміни гілки в репозиторії. Копіює лише кілька файлів (див. FILES нижче):
#   index.html, activityLog.js, db.js, routes/spare-parts.js, routes/vehicles.js
# Перед заміною кладе резервні копії поруч (*.bak-ДАТА). База даних не чіпається.
#
#   bash /var/www/AV_fleetOS/deploy/update-prod-hotfix.sh hotfix-notes
set -e
REPO_DIR="${REPO_DIR:-/var/www/AV_fleetOS}"
PROD_DIR="${PROD_DIR:-/var/www/AV_fleetOS-server}"
REF="${1:?вкажіть гілку або коміт, напр. hotfix-notes}"

cd "$REPO_DIR"
git fetch origin "+refs/heads/$REF:refs/remotes/origin/$REF" 2>/dev/null || git fetch origin --tags --prune || true
if git rev-parse --verify -q "origin/$REF" >/dev/null; then REF_FULL="origin/$REF"; else REF_FULL="$REF"; fi
git rev-parse --verify -q "$REF_FULL^{commit}" >/dev/null || { echo "❌ Не знайдено версію: $REF"; exit 1; }
echo "🔄 ОСНОВА ← $REF ($(git rev-parse --short "$REF_FULL")): $(git log -1 --format=%s "$REF_FULL" | cut -c1-70)"

# файли, що копіюються (шлях у репозиторії → шлях на основі)
FILES="public/index.html:public/index.html server/activityLog.js:activityLog.js server/db.js:db.js server/routes/spare-parts.js:routes/spare-parts.js server/routes/vehicles.js:routes/vehicles.js"
TS=$(date +%Y%m%d-%H%M%S)
for pair in $FILES; do
    dst="$PROD_DIR/${pair#*:}"
    [ -f "$dst" ] && cp "$dst" "$dst.bak-$TS"
done
echo "🗂  Резервні копії: *.bak-$TS"
for pair in $FILES; do
    src="${pair%%:*}"; dst="$PROD_DIR/${pair#*:}"
    git show "$REF_FULL:$src" > "$dst"
    WANT=$(git show "$REF_FULL:$src" | md5sum | cut -d' ' -f1); HAVE=$(md5sum "$dst" | cut -d' ' -f1)
    [ "$WANT" = "$HAVE" ] || { echo "❌ $src НЕ збігається"; exit 1; }
done
echo "✅ Файли збігаються з $REF"

pm2 restart AV_fleetOS >/dev/null
sleep 2
STATUS=$(curl -s http://localhost:3000/api/health | python3 -c "import sys,json; print(json.load(sys.stdin).get('status','?'))" 2>/dev/null)
if [ "$STATUS" = "ok" ]; then echo "✅ ОСНОВА запущена з $REF (змінено лише файли зі списку FILES)"
else echo "❌ Помилка — перевірте: pm2 logs AV_fleetOS  (відкат: поверніть файли з *.bak-$TS)"; fi
