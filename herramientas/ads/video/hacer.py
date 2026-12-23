#!/usr/bin/env python3
# RLR · Videos de veme.la.
#   hacer.py hojas [ids…]          → una hoja con 6 cuadros clave por concepto (para elegir)
#   hacer.py previa id [id…]       → MP4 chico sin sonido (540 px, 15 fps)
#   hacer.py final id [id…]        → MP4 4:5 y 9:16 a 1080 px, 30 fps, con sonido a −14 LUFS
# Correr con un Pillow que tenga raqm (kerning), p. ej.:
#   DYLD_FALLBACK_LIBRARY_PATH=/opt/homebrew/lib /tmp/ads/bin/python herramientas/ads/video/hacer.py hojas
import sys, time, json, zipfile
from pathlib import Path
from PIL import Image, ImageDraw
from motor import Cuadro, acabado, render, fuente
from conceptos import TODOS

AQUI = Path(__file__).resolve().parent
RAIZ = AQUI.parent.parent.parent
OUT = AQUI / "salida"
PUBLICO = RAIZ / "public" / "img" / "ads" / "video"
POR_NOMBRE = {k.nombre: k for k in TODOS}

def elegir(ids):
    return [POR_NOMBRE[i] for i in ids] if ids else TODOS

def hojas(ids):
    OUT.mkdir(exist_ok=True)
    s = .3
    for k in elegir(ids):
        con = k()
        tiempos = [con.dur * f for f in (.08, .22, .38, .55, .68, .92)]
        cuadros = []
        for i, t in enumerate(tiempos):
            c = Cuadro(s)
            con.dibujar(c, t)
            acabado(c, i)
            cuadros.append(c.img.convert("RGB"))
        w, h = cuadros[0].size
        hoja = Image.new("RGB", (w * 6 + 50, h + 60), (40, 40, 40))
        d = ImageDraw.Draw(hoja)
        d.text((10, 14), f"{TODOS.index(k) + 1:02d} · {k.nombre} — {k.beneficio}", font=fuente("Bold", 24), fill="white")
        for i, im in enumerate(cuadros):
            hoja.paste(im, (10 + i * (w + 6), 50))
        hoja.save(OUT / f"hoja-{TODOS.index(k) + 1:02d}-{k.nombre}.jpg", quality=82)
        print("hoja", k.nombre)

def previa(ids):
    for k in elegir(ids):
        t = time.time()
        render(k(), OUT / f"previa-{k.nombre}.mp4", s=.5, fps=15, con_sonido=False, crf=26)
        print("previa", k.nombre, f"{time.time() - t:.0f}s")

def final(ids):
    PUBLICO.mkdir(parents=True, exist_ok=True)
    for k in elegir(ids):
        t = time.time()
        if "--solo-9x16" not in sys.argv:
            render(k(), PUBLICO / f"{k.nombre}-4x5.mp4", s=1, fps=30)
        render(k(), PUBLICO / f"{k.nombre}-9x16.mp4", s=1, fps=30, formato="9x16")
        print("final", k.nombre, f"{time.time() - t:.0f}s")

def catalogo():
    """Pósters, el JSON que lee veme.la/ads y los dos zips (4:5 y 9:16)."""
    datos = json.load(open(AQUI / "textos.json"))
    # Antes de escribir nada: que estén todos los MP4 de los dos formatos.
    faltan = [f"{v['id']}-{fmt}.mp4" for v in datos["videos"] for fmt in ("4x5", "9x16") if not (PUBLICO / f"{v['id']}-{fmt}.mp4").exists()]
    if faltan:
        sys.exit("faltan estos videos (córrelos con «final»):\n  " + "\n  ".join(faltan))
    lista = []
    for v in datos["videos"]:
        k = POR_NOMBRE[v["id"]]
        con = k()
        c = Cuadro(.5)
        con.dibujar(c, con.cierre_en - .9)
        acabado(c, 0)
        c.img.convert("RGB").save(PUBLICO / f"{k.nombre}-poster.jpg", quality=84)
        lista.append({**v, "beneficio": k.beneficio, "dur": k.dur})
    json.dump({"link": datos["link"], "videos": lista}, open(PUBLICO / "videos.json", "w"), ensure_ascii=False, indent=1)
    textos = "\n".join(f"{i:02d} · {v['id']}\nTexto: {v['texto']}\nEncabezado: {v['encabezado']}\n"
                        f"Descripción: Abrir tu sala no cuesta nada.\nBotón: Más información\nLiga: {datos['link']}{v['id']}\n"
                        for i, v in enumerate(lista, 1))
    for fmt in ("4x5", "9x16"):
        with zipfile.ZipFile(PUBLICO / f"veme-la-videos-{fmt}.zip", "w", zipfile.ZIP_STORED) as z:
            for i, v in enumerate(lista, 1):
                z.write(PUBLICO / f"{v['id']}-{fmt}.mp4", f"veme-la-videos-{fmt}/{i:02d}-{v['id']}-{fmt}.mp4")
            z.writestr(f"veme-la-videos-{fmt}/textos-para-meta.txt", textos)
    print("catálogo:", len(lista), "videos")

USO = "uso: hacer.py hojas|previa|final|catalogo [ids…] [--solo-9x16]"

if __name__ == "__main__":
    COMANDOS = {"hojas": hojas, "previa": previa, "final": final, "catalogo": lambda _: catalogo()}
    if len(sys.argv) < 2 or sys.argv[1] not in COMANDOS:
        print(USO, file=sys.stderr)
        sys.exit(2)
    que, ids = sys.argv[1], [a for a in sys.argv[2:] if not a.startswith("--")]
    raros = [i for i in ids if i not in POR_NOMBRE]
    if raros:
        print(f"no existen: {', '.join(raros)}\nlos que hay: {', '.join(POR_NOMBRE)}", file=sys.stderr)
        sys.exit(2)
    COMANDOS[que](ids)
