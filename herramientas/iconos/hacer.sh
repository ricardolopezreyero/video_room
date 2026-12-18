#!/bin/bash
# RLR · Hace los íconos de la SuperLeads.mx app desde icono.svg.
#   bash herramientas/iconos/hacer.sh
# «any» (iPhone, Android sin máscara, escritorio) con el dibujo a 100 %;
# «maskable» con el dibujo a 82 % para que el círculo de Android no corte el
# punto rojo. Después de cambiarlos, sube ?v= en el manifest y en las páginas.
set -euo pipefail
cd "$(dirname "$0")"
P=../../public
hacer() { sed "s/ESCALA/$2/" icono.svg | rsvg-convert -w "$1" -h "$1" -o "$3"; }
hacer 180 1 $P/apple-touch-icon.png
hacer 192 1 $P/icono-192.png
hacer 512 1 $P/icono-512.png
hacer 512 0.82 $P/icono-mascara-512.png
hacer 192 0.82 $P/icono-mascara-192.png
# Pestaña del navegador: el isotipo con sus esquinas, sin fondo.
rsvg-convert -w 32 -h 32 ../../videoroom-isotipo.svg -o $P/icono-32.png
cp ../../videoroom-isotipo.svg $P/favicon.svg
ls -la $P/apple-touch-icon.png $P/icono-*.png $P/favicon.svg | awk '{print $5, $9}'
