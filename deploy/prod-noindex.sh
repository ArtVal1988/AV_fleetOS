#!/bin/bash
# AV_fleetOS — закрити ОСНОВУ (порт 3000) від індексування Google/Bing. ТОЧКОВО: не оновлює решту програми.
# Робить лише три речі (резервні копії файлів *.bak-ДАТА кладе поруч, базу не чіпає):
#   1) public/robots.txt            — «Disallow: /»
#   2) public/index.html            — мета-теги robots/googlebot noindex
#   3) server.js                    — заголовок X-Robots-Tag: noindex на всі відповіді
# Можна запускати повторно (нічого не задвоїть).
#   bash /var/www/AV_fleetOS/deploy/prod-noindex.sh
set -e
PROD_DIR="${PROD_DIR:-/var/www/AV_fleetOS-server}"
PM2_NAME="${PM2_NAME:-AV_fleetOS}"
PORT="${PORT_CHECK:-3000}"
TS=$(date +%Y%m%d-%H%M%S)
[ -f "$PROD_DIR/server.js" ] && [ -f "$PROD_DIR/public/index.html" ] || { echo "❌ Не знайдено файли основи в $PROD_DIR"; exit 1; }
cp "$PROD_DIR/server.js" "$PROD_DIR/server.js.bak-$TS"
cp "$PROD_DIR/public/index.html" "$PROD_DIR/public/index.html.bak-$TS"
echo "🗂  Резервні копії: server.js.bak-$TS, public/index.html.bak-$TS"

printf '# Private business application — not for search engines\nUser-agent: *\nDisallow: /\n' > "$PROD_DIR/public/robots.txt"

PROD_DIR="$PROD_DIR" python3 - <<'PY'
import os,sys
d=os.environ['PROD_DIR']
TAG='noindex, nofollow, noarchive, nosnippet, noimageindex'
# index.html
p=d+'/public/index.html'; s=open(p,encoding='utf-8').read()
if 'name="robots"' in s: print('index.html: мета-теги вже є')
else:
    i=s.index('<meta charset'); j=s.index('>',i)+1
    s=s[:j]+'\n<meta name="robots" content="%s">\n<meta name="googlebot" content="%s">'%(TAG,TAG)+s[j:]
    open(p,'w',encoding='utf-8').write(s); print('index.html: мета-теги додано')
# server.js
p=d+'/server.js'; s=open(p,encoding='utf-8').read()
if 'X-Robots-Tag' in s: print('server.js: заголовок вже є')
else:
    k=s.find('app.use(cors(')
    if k<0: sys.exit('❌ у server.js не знайдено місце вставки (app.use(cors) — нічого не змінено в server.js')
    ln=s.rfind('\n',0,k)+1
    add="// Private business app: ask search engines not to index, follow or cache anything.\napp.use((req, res, next) => { res.set('X-Robots-Tag', '%s'); next(); });\n"%TAG
    s=s[:ln]+add+s[ln:]
    open(p,'w',encoding='utf-8').write(s); print('server.js: заголовок додано')
PY
node --check "$PROD_DIR/server.js" || { echo "❌ server.js має помилку — відновлюю"; cp "$PROD_DIR/server.js.bak-$TS" "$PROD_DIR/server.js"; exit 1; }

pm2 restart "$PM2_NAME" >/dev/null
sleep 2
H=$(curl -sI "http://localhost:$PORT/robots.txt" | grep -i '^x-robots-tag' || true)
if [ -n "$H" ]; then echo "✅ Основа закрита від індексування: $H"
else echo "❌ Заголовка немає — перевірте: pm2 logs $PM2_NAME  (відкат: поверніть *.bak-$TS)"; fi
