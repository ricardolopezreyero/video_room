#!/usr/bin/env python3
# RLR · Arma los anuncios de veme.la: fondo o imagen de texto de Midjourney
# (herramientas/ads/mj/<imagen>.png) + la tipografía exacta y la marca.
# Salen en 4:5 (feed, 1080×1350) y 9:16 (historias y reels, 1080×1920) en
# public/img/ads/, más una miniatura webp y el zip con lo que sale.
#   python3 herramientas/ads/armar.py            → todos
#   python3 herramientas/ads/armar.py nada-se-graba
# Con kerning real (raqm): un Pillow nuevo y fribidi de Homebrew, p. ej.
#   python3.11 -m venv /tmp/ads && /tmp/ads/bin/pip install pillow
#   DYLD_FALLBACK_LIBRARY_PATH=/opt/homebrew/lib /tmp/ads/bin/python herramientas/ads/armar.py
import json, sys, zipfile
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont, features

AQUI = Path(__file__).resolve().parent
RAIZ = AQUI.parent.parent
MJ = AQUI / "mj"
SALIDA = RAIZ / "public" / "img" / "ads"
FUENTES = RAIZ / "public" / "fonts"
NEGRO = (10, 10, 10)
ROJO = (255, 59, 59)
BLANCO = (255, 255, 255)
SUAVE = (214, 214, 214)

MOTOR = ImageFont.Layout.RAQM if features.check("raqm") else ImageFont.Layout.BASIC
if MOTOR == ImageFont.Layout.BASIC:
    print("aviso: sin raqm, la tipografía sale sin kerning (ver arriba cómo correrlo)")

def fuente(peso, tam):
    return ImageFont.truetype(str(FUENTES / f"PlusJakartaSans-{peso}.ttf"), tam, layout_engine=MOTOR)

def cubrir(img, w, h, foco_y=0.5):
    """Escala para cubrir w×h y recorta (foco_y: 0 arriba, 1 abajo)."""
    r = max(w / img.width, h / img.height)
    img = img.resize((round(img.width * r), round(img.height * r)), Image.LANCZOS)
    x = (img.width - w) // 2
    y = round((img.height - h) * foco_y)
    return img.crop((x, y, x + w, y + h))

def degradado(w, h, desde, hasta, alfa_max, arriba=True):
    """Capa negra que va de alfa_max a 0 entre las alturas desde→hasta."""
    capa = Image.new("L", (w, h), 0)
    d = ImageDraw.Draw(capa)
    for y in range(h):
        if arriba:
            t = 1 if y <= desde else 0 if y >= hasta else 1 - (y - desde) / (hasta - desde)
        else:
            t = 0 if y <= desde else 1 if y >= hasta else (y - desde) / (hasta - desde)
        d.line([(0, y), (w, y)], fill=round(alfa_max * (t ** 1.4)))
    negro = Image.new("RGBA", (w, h), NEGRO + (255,))
    negro.putalpha(capa)
    return negro

def envolver(draw, texto, f, ancho):
    """Parte el texto en renglones que quepan en `ancho` (respeta los \\n)."""
    renglones = []
    for parrafo in texto.split("\n"):
        actual = ""
        for palabra in parrafo.split(" "):
            prueba = (actual + " " + palabra).strip()
            if draw.textlength(prueba, font=f) <= ancho or not actual:
                actual = prueba
            else:
                renglones.append(actual)
                actual = palabra
        renglones.append(actual)
    return renglones

def titulo_que_cabe(draw, texto, ancho, maximo, minimo=52):
    """El tamaño más grande en que cada renglón (\\n) cabe sin partirse."""
    tam = maximo
    while tam > minimo:
        f = fuente("ExtraBold", tam)
        if all(draw.textlength(r, font=f) <= ancho for r in texto.split("\n")):
            return f
        tam -= 2
    return fuente("ExtraBold", minimo)

def bloque(draw, x, y, renglones, f, color, interlineado):
    alto = f.size * interlineado
    for i, r in enumerate(renglones):
        draw.text((x, y + i * alto), r, font=f, fill=color)
    return y + len(renglones) * alto

def marca(base, x, y, tam=50):
    """El punto en vivo (tres intensidades) + «veme.la»."""
    capa = Image.new("RGBA", base.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(capa)
    cx, cy = x + tam * 0.46, y + tam * 0.62
    for r, a in ((tam * 0.46, 0.22), (tam * 0.31, 0.55), (tam * 0.17, 1.0)):
        d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=ROJO + (round(255 * a),))
    base.alpha_composite(capa)
    d = ImageDraw.Draw(base)
    d.text((x + tam * 1.12, y), "veme.la", font=fuente("ExtraBold", tam), fill=BLANCO)

def boton(base, x_der, y, texto, tam=34):
    d = ImageDraw.Draw(base)
    f = fuente("Bold", tam)
    w = d.textlength(texto, font=f)
    pad_x, alto = tam * 0.95, tam * 2.05
    x0 = x_der - w - pad_x * 2
    d.rounded_rectangle([x0, y, x_der, y + alto], radius=alto / 2, fill=BLANCO)
    d.text((x0 + pad_x, y + (alto - tam) / 2 - tam * 0.12), texto, font=f, fill=NEGRO)

def armar(a, w, h):
    img = Image.open(MJ / f"{a['imagen']}.png").convert("RGB")
    if a["tipo"] == "texto":
        # Un velo arriba tapa la letra chiquita que a veces inventa Midjourney.
        img = img.convert("RGBA")
        img.alpha_composite(degradado(img.width, img.height, round(img.height * 0.055), round(img.height * 0.13), 250, arriba=True))
        img = img.convert("RGB")
    alto_vertical = h > w * 1.5
    if alto_vertical:
        # 9:16: la imagen completa a lo ancho (las palabras de Midjourney no se
        # cortan) y fundida con el negro arriba y abajo.
        im = img.resize((w, round(img.height * w / img.width)), Image.LANCZOS)
        y0 = (h - im.height) // 2
        mascara = Image.new("L", im.size, 255)
        dm = ImageDraw.Draw(mascara)
        pluma = 220
        for y in range(pluma):
            v = round(255 * (y / pluma) ** 1.6)
            dm.line([(0, y), (w, y)], fill=v)
            dm.line([(0, im.height - 1 - y), (w, im.height - 1 - y)], fill=v)
        base = Image.new("RGBA", (w, h), NEGRO + (255,))
        base.paste(im, (0, y0), mascara)
    else:
        base = cubrir(img, w, h, a.get("foco", 0.5)).convert("RGBA")
    d = ImageDraw.Draw(base)
    margen = 84
    ancho = w - margen * 2
    arriba_seguro = 250 if alto_vertical else 0      # la barra de las historias
    abajo_seguro = 300 if alto_vertical else 0       # el botón de las historias
    pie_y = h - abajo_seguro - 120

    if a["tipo"] == "fondo" and a.get("texto_abajo"):
        # El motivo vive arriba: título y frase abajo, sobre el pie.
        base.alpha_composite(degradado(w, h, round(h * 0.42), round(h * 0.74), 245, arriba=False))
        f_t = titulo_que_cabe(d, a["titulo"], ancho, 88 if not alto_vertical else 96)
        f_s = fuente("Regular", 38)
        sub = envolver(d, a["sub"], f_s, ancho * 0.92)
        alto = len(a["titulo"].split("\n")) * f_t.size * 1.12 + 30 + len(sub) * f_s.size * 1.38
        y = pie_y - 70 - alto
        y = bloque(d, margen, y, a["titulo"].split("\n"), f_t, BLANCO, 1.12)
        bloque(d, margen, y + 30, sub, f_s, SUAVE, 1.38)
    elif a["tipo"] == "fondo":
        # Título arriba, sobre un velo negro que se desvanece.
        base.alpha_composite(degradado(w, h, arriba_seguro + 120, round(h * 0.62), 235, arriba=True))
        f_t = titulo_que_cabe(d, a["titulo"], ancho, 96 if not alto_vertical else 104)
        y = arriba_seguro + 110
        y = bloque(d, margen, y, a["titulo"].split("\n"), f_t, BLANCO, 1.12)
        f_s = fuente("Regular", 38)
        bloque(d, margen, y + 34, envolver(d, a["sub"], f_s, ancho * 0.92), f_s, SUAVE, 1.38)
        base.alpha_composite(degradado(w, h, pie_y - 220, h, 220, arriba=False))
    else:
        # La imagen ya trae el texto grande: abajo, la frase y la marca.
        base.alpha_composite(degradado(w, h, round(h * 0.56), pie_y - 10, 240, arriba=False))
        f_s = fuente("Bold", 44 if not alto_vertical else 48)
        renglones = envolver(d, a["sub"], f_s, ancho)
        alto_sub = len(renglones) * f_s.size * 1.3
        bloque(d, margen, pie_y - 60 - alto_sub, renglones, f_s, BLANCO, 1.3)

    d = ImageDraw.Draw(base)
    marca(base, margen, pie_y + 6)
    boton(base, w - margen, pie_y - 4, "Abre tu sala →")
    return base.convert("RGB")

def main():
    datos = json.load(open(AQUI / "anuncios.json"))
    solo = set(sys.argv[1:])
    SALIDA.mkdir(parents=True, exist_ok=True)
    hechos = []
    # Los que se pidieron y no se pudieron armar: sus JPG de antes llevan los
    # textos viejos, así que no entran al paquete ni a la página.
    fallidos = set()
    for a in datos["anuncios"]:
        if solo and a["id"] not in solo:
            continue
        if not (MJ / f"{a['imagen']}.png").exists():
            print(f"falta mj/{a['imagen']}.png → {a['id']} se salta (y no entra al paquete)")
            fallidos.add(a["id"])
            continue
        for nombre, (w, h) in {"4x5": (1080, 1350), "9x16": (1080, 1920)}.items():
            img = armar(a, w, h)
            img.save(SALIDA / f"{a['id']}-{nombre}.jpg", "JPEG", quality=90, optimize=True, progressive=True)
            if nombre == "4x5":
                img.resize((540, 675), Image.LANCZOS).save(SALIDA / f"{a['id']}-mini.webp", "WEBP", quality=82)
        hechos.append(a["id"])
        print("listo", a["id"])
    # Listo = los dos JPG y la miniatura; si falta alguno, se avisa y no entra.
    def completo(a):
        if a["id"] in fallidos:
            return False
        faltan = [n for n in (f"{a['id']}-4x5.jpg", f"{a['id']}-9x16.jpg", f"{a['id']}-mini.webp") if not (SALIDA / n).exists()]
        if faltan and (SALIDA / f"{a['id']}-4x5.jpg").exists():
            print(f"{a['id']} incompleto, falta: {', '.join(faltan)}")
        return not faltan
    listos = [a for a in datos["anuncios"] if completo(a)]
    # El paquete: lo que sale (4:5 y 9:16) + los textos para Meta.
    salen = [a for a in listos if a["sale"]]
    with zipfile.ZipFile(SALIDA / "veme-la-anuncios.zip", "w", zipfile.ZIP_STORED) as z:
        textos = []
        for i, a in enumerate(salen, 1):
            for nombre in ("4x5", "9x16"):
                z.write(SALIDA / f"{a['id']}-{nombre}.jpg", f"veme-la-anuncios/{i:02d}-{a['id']}-{nombre}.jpg")
            m = a["meta"]
            textos.append(f"{i:02d} · {a['id']}\nTexto: {m['texto']}\nEncabezado: {m['encabezado']}\nDescripción: {m['descripcion']}\nBotón: {m['boton']}\nLiga: {datos['link']}{a['id']}\n")
        z.writestr("veme-la-anuncios/textos-para-meta.txt", "\n".join(textos))
    print(f"zip con {len(salen)} anuncios")
    # Lo que lee veme.la/ads.
    pagina = {"link": datos["link"], "anuncios": [{k: a.get(k) for k in ("id", "sale", "porque", "titulo", "sub", "meta")} for a in listos]}
    json.dump(pagina, open(SALIDA / "anuncios.json", "w"), ensure_ascii=False, indent=1)

if __name__ == "__main__":
    main()
