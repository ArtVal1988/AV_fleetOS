#!/bin/bash
# AV_fleetOS — ПОВНА копія основи на тестовий сайт: база даних + файли (фото та документи).
# Основа не змінюється. Запускати, коли на тесті потрібні свіжі «бойові» дані:
#   bash /var/www/AV_fleetOS/deploy/sync-prod-to-temp.sh
set -e
DIR="$(cd "$(dirname "$0")" && pwd)"
bash "$DIR/copy-prod-db-to-temp.sh"
bash "$DIR/copy-prod-files-to-temp.sh"
echo "✅ Тест тепер має ті самі дані та фото, що й основа (на момент запуску)."
