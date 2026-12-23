#!/usr/bin/env bash
# RLR · Mide lo que tarda cada ruta en empezar a responder (TTFB) y en terminar,
# promedio de 3 peticiones, y enseña las cabeceras de caché que llegan.
#
#   bash herramientas/velocidad.sh                        → producción
#   bash herramientas/velocidad.sh http://localhost:8793  → servidor local
#
# Lo que mide es el servidor (sin navegador): lo que el service worker y las
# copias de /api ahorran encima de esto se ve en el panel Network del navegador.
BASE="${1:-https://veme.la}"

# Se promedian solo las respuestas buenas (2xx/3xx); «bien» dice cuántas de
# las 3 lo fueron y «códigos», todos los que llegaron (000 = no respondió).
# Se presenta como navegador: las salas son privadas y a un robot le contestan 404.
UA="Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15"
CURL=(curl -sS -A "$UA" --connect-timeout 5 --max-time 15)
printf "%-36s %9s %9s %5s %-14s %8s\n" ruta ttfb total bien códigos bytes
for p in / /app/monedero /app/estadisticas /ricardo /style.css /veloz.js /room.js \
         /fonts/plus-jakarta-sans.woff2 /api/rooms/ricardo/status /api/rooms/ricardo/offer /api/phrase; do
  for i in 1 2 3; do
    "${CURL[@]}" -o /dev/null -w "%{time_starttransfer} %{time_total} %{http_code} %{size_download}\n" "$BASE$p" 2> >(sed "s|^|  $p: |" >&2)
  done | awk -v p="$p" '{cod = cod (NR > 1 ? "," : "") $3} $3 >= 200 && $3 < 400 {t+=$1; T+=$2; b=$4; n++}
    END {if (n) printf "%-36s %7.0f ms %7.0f ms %3d/3 %-14s %8s\n", p, t/n*1000, T/n*1000, n, cod, b;
         else printf "%-36s %9s %9s %3d/3 %-14s %8s\n", p, "—", "—", 0, cod, "—"}'
done

echo
echo "Cabeceras de caché:"
for p in / /app/monedero /ricardo /style.css /sw.js /fonts/plus-jakarta-sans.woff2; do
  printf "%-36s %s\n" "$p" "$("${CURL[@]}" -I "$BASE$p" | grep -i '^cache-control' | tr -d '\r' | sed 's/^[Cc]ache-[Cc]ontrol: //')"
done
