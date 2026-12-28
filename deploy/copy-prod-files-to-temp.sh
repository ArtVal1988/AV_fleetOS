#!/bin/bash
# AV_fleetOS — копія ФАЙЛІВ (uploads: фото документів, договори, згенеровані документи)
# з ОСНОВИ на ТЕСТОВИЙ сайт. Лише в один бік: основа → тест. Основа НЕ змінюється (лише читання).
# Тестова папка uploads стає точним дзеркалом основи (файли, що були тільки в тесті, видаляються).
set -e
PROD_DIR="${PROD_DIR:-/var/www/AV_fleetOS-server}"
TEMP_DIR="${TEMP_DIR:-/var/www/AV_fleetOS-temp}"
SRC="$PROD_DIR/uploads"
DST="$TEMP_DIR/uploads"

[ -d "$SRC" ] || { echo "❌ Не знайдено папку файлів основи: $SRC"; exit 1; }
[ -d "$TEMP_DIR" ] || { echo "❌ Не знайдено папку тесту: $TEMP_DIR"; exit 1; }
[ "$(readlink -f "$SRC")" != "$(readlink -f "$DST")" ] || { echo "❌ Папки збігаються — зупинено"; exit 1; }
[ ! -L "$DST" ] || { echo "❌ $DST — це символічне посилання (можливо на основу). Зупинено, щоб не зіпсувати основу"; exit 1; }
mkdir -p "$DST"

SRC_KB=$(du -sk "$SRC" | cut -f1)
DST_KB=$(du -sk "$DST" | cut -f1)
FREE_KB=$(df -Pk "$TEMP_DIR" | awk 'NR==2{print $4}')
echo "ОСНОВА : $SRC ($(du -sh "$SRC" | cut -f1))"
echo "ТЕСТ   : $DST ($(du -sh "$DST" | cut -f1) вже є)"
# і з rsync (докопіює лише різницю), і без нього (стара тестова папка спершу видаляється й місце звільняється) потрібне місце лише на різницю
NEED_KB=$((SRC_KB > DST_KB ? SRC_KB - DST_KB : 0)); RESERVE_KB=524288
if [ "$FREE_KB" -lt $((NEED_KB + RESERVE_KB)) ]; then
    echo "❌ Недостатньо місця на диску (потрібно ~$((NEED_KB/1024)) МБ + $((RESERVE_KB/1024)) МБ запасу, вільно $((FREE_KB/1024)) МБ)"; exit 1
fi

if command -v rsync >/dev/null 2>&1; then
    rsync -a --delete "$SRC/" "$DST/"
else
    rm -rf "$DST"; mkdir -p "$DST"; cp -a "$SRC/." "$DST/"
fi
echo "✅ Файли скопійовано: $(find "$DST" -type f | wc -l) шт., $(du -sh "$DST" | cut -f1)"
