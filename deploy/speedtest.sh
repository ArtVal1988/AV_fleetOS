#!/bin/bash
# AV_fleetOS — діагностика «чому повільно вантажиться сайт».
# Порівнює швидкість ВСЕРЕДИНІ сервера (без інтернету) і ЧЕРЕЗ ДОМЕН (nginx + мережа).
#   bash /var/www/AV_fleetOS/deploy/speedtest.sh          # тест-сайт
#   bash /var/www/AV_fleetOS/deploy/speedtest.sh prod     # основа
if [ "$1" = "prod" ]; then PORT=3000; DOMAIN=av-fcs.com; else PORT=3003; DOMAIN=test.av-fcs.com; fi
FMT='dns=%{time_namelookup}s connect=%{time_connect}s tls=%{time_appconnect}s ttfb=%{time_starttransfer}s total=%{time_total}s size=%{size_download}B http=%{http_code}'
line(){ echo; echo "=== $1"; }

line "1. Усередині сервера (localhost:$PORT), без стиснення"
curl -s -o /dev/null -w "$FMT\n" http://localhost:$PORT/
line "2. Усередині сервера (localhost:$PORT), зі стисненням gzip"
curl -s -H "Accept-Encoding: gzip" -o /dev/null -w "$FMT\n" http://localhost:$PORT/
line "3. Через домен (https://$DOMAIN), зі стисненням gzip"
curl -s -H "Accept-Encoding: gzip" -o /dev/null -w "$FMT\n" https://$DOMAIN/
line "4. Через домен, 3 повтори (ttfb і total)"
for i in 1 2 3; do curl -s -H "Accept-Encoding: gzip" -o /dev/null -w "ttfb=%{time_starttransfer}s total=%{time_total}s\n" https://$DOMAIN/; done
line "5. Легкий API-запит (app-version) через домен — чиста затримка"
for i in 1 2 3; do curl -s -o /dev/null -w "ttfb=%{time_starttransfer}s total=%{time_total}s\n" https://$DOMAIN/api/app-version; done
line "6. Чи стискає відповідь (заголовок Content-Encoding)"
curl -s -D - -o /dev/null -H "Accept-Encoding: gzip" https://$DOMAIN/ | grep -i -E "content-encoding|content-length|cache-control|etag|^HTTP|server"
line "7. nginx: gzip у конфігурації"
grep -rn -i -E "gzip" /etc/nginx/nginx.conf /etc/nginx/conf.d /etc/nginx/sites-enabled 2>/dev/null | head
line "8. Розмір бази і завантажень"
du -sh /var/www/AV_fleetOS-server/*.db /var/www/AV_fleetOS-server/data 2>/dev/null
du -sh /var/www/AV_fleetOS-server/uploads 2>/dev/null
line "9. Навантаження"
uptime
free -m
pm2 status 2>/dev/null | head -12
echo
echo "Готово. Скинь мені весь цей вивід."
