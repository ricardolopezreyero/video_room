#!/usr/bin/env python3
# RLR · Motor de los videos de anuncios de veme.la. Todo se dibuja aquí, cuadro
# por cuadro (Pillow), y ffmpeg lo junta; el sonido se sintetiza con numpy.
# Nada de proveedores: tipografía de la casa, capturas reales de la app y
# efectos propios. El escenario mide 1080×1350 (4:5); el 9:16 lo pone dentro.
import math, os, subprocess, wave, random
from functools import lru_cache
from pathlib import Path
import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageFilter, features

AQUI = Path(__file__).resolve().parent
RAIZ = AQUI.parent.parent.parent
FUENTES = RAIZ / "public" / "fonts"
CAPTURAS = AQUI / "capturas"

NEGRO = (10, 10, 10)
BLANCO = (255, 255, 255)
ROJO = (255, 59, 59)
GRIS = (150, 150, 150)
SUAVE = (205, 205, 205)
TENUE = (90, 90, 90)
TARJETA = (24, 24, 24)
BORDE = (48, 48, 48)
VERDE = (52, 199, 89)
W0, H0 = 1080, 1350
MOTOR = ImageFont.Layout.RAQM if features.check("raqm") else ImageFont.Layout.BASIC

# ── tiempo ────────────────────────────────────────────────────────────────
def lim(x, a=0.0, b=1.0):
    return a if x < a else b if x > b else x

def p(t, a, b):
    """Avance de 0 a 1 entre los segundos a y b."""
    return lim((t - a) / (b - a)) if b > a else float(t >= a)

def out3(x): return 1 - (1 - x) ** 3
def out5(x): return 1 - (1 - x) ** 5
def inout3(x): return 4 * x ** 3 if x < .5 else 1 - (-2 * x + 2) ** 3 / 2
def outback(x, k=1.6): return 1 + (k + 1) * (x - 1) ** 3 + k * (x - 1) ** 2
def outexpo(x): return 1 if x >= 1 else 1 - 2 ** (-10 * x)
def mezcla(a, b, x): return a + (b - a) * x
def color(a, b, x): return tuple(round(mezcla(a[i], b[i], x)) for i in range(3))

def entra_sale(t, a, b, d_in=.35, d_out=.3):
    """Opacidad: aparece en a, se va en b."""
    return out3(p(t, a, a + d_in)) * (1 - p(t, b - d_out, b))

# ── fuentes y sprites (todo en caché: se repite cuadro a cuadro) ─────────────
@lru_cache(maxsize=None)
def fuente(peso, tam):
    return ImageFont.truetype(str(FUENTES / f"PlusJakartaSans-{peso}.ttf"), max(4, round(tam)), layout_engine=MOTOR)

@lru_cache(maxsize=4096)
def sprite_texto(txt, peso, tam, rgb):
    f = fuente(peso, tam)
    asc, desc = f.getmetrics()
    w = max(1, math.ceil(f.getlength(txt)))
    pad = round(tam * .12)
    im = Image.new("RGBA", (w + pad * 2, asc + desc + pad * 2), rgb + (0,))
    ImageDraw.Draw(im).text((pad, pad), txt, font=f, fill=rgb + (255,))
    return im, pad, asc

def ancho(txt, peso, tam):
    return fuente(peso, round(tam)).getlength(txt)

def con_alfa(im, a):
    if a >= .999:
        return im
    im = im.copy()
    im.putalpha(im.getchannel("A").point(lambda v: round(v * a)))
    return im

@lru_cache(maxsize=256)
def brillo(r, rgb, suave):
    """Mancha de luz: círculo difuminado."""
    lado = round(r * 2 + suave * 6)
    im = Image.new("RGBA", (lado, lado), rgb + (0,))
    m = Image.new("L", (lado, lado), 0)
    c = lado / 2
    ImageDraw.Draw(m).ellipse([c - r, c - r, c + r, c + r], fill=255)
    im.putalpha(m.filter(ImageFilter.GaussianBlur(suave)))
    return im

# ── el cuadro ──────────────────────────────────────────────────────────────
class Cuadro:
    def __init__(self, s=1.0, fondo=NEGRO):
        self.s = s
        self.W, self.H = round(W0 * s), round(H0 * s)
        self.img = Image.new("RGBA", (self.W, self.H), fondo + (255,))

    def S(self, v):
        return round(v * self.s)

    def pegar(self, im, x, y, a=1.0):
        """Pega un sprite (coordenadas ya en pixeles)."""
        if a <= .003:
            return
        im = con_alfa(im, a)
        x, y = round(x), round(y)
        # recorta lo que se sale, alpha_composite no lo admite
        x0, y0 = max(0, -x), max(0, -y)
        x1, y1 = min(im.width, self.W - x), min(im.height, self.H - y)
        if x1 <= x0 or y1 <= y0:
            return
        if (x0, y0, x1, y1) != (0, 0, im.width, im.height):
            im = im.crop((x0, y0, x1, y1))
        self.img.alpha_composite(im, (x + x0, y + y0))

    def texto(self, txt, x, y, tam, peso="Bold", rgb=BLANCO, a=1.0, ancla="izq", escala=1.0):
        """y es la línea base. ancla: izq, centro, der."""
        if not txt or a <= .003:
            return
        spr, pad, asc = sprite_texto(txt, peso, self.S(tam * escala), rgb)
        X = self.S(x) - pad
        if ancla == "centro":
            X -= (spr.width - pad * 2) / 2
        elif ancla == "der":
            X -= spr.width - pad * 2
        self.pegar(spr, X, self.S(y) - pad - asc, a)

    def rect(self, x, y, w, h, radio=0, fill=TARJETA, a=1.0, borde=None, grosor=2):
        if a <= .003 or w <= 0 or h <= 0:
            return
        im = Image.new("RGBA", (self.S(w) + 2, self.S(h) + 2), (0, 0, 0, 0))
        ImageDraw.Draw(im).rounded_rectangle([0, 0, self.S(w), self.S(h)], radius=self.S(radio), fill=fill + (255,) if fill else None,
                                             outline=(borde + (255,)) if borde else None, width=max(1, self.S(grosor)))
        self.pegar(im, self.S(x), self.S(y), a)

    def circulo(self, cx, cy, r, fill=BLANCO, a=1.0, borde=None, grosor=3):
        if a <= .003 or r <= 0:
            return
        R = self.S(r)
        im = Image.new("RGBA", (R * 2 + 4, R * 2 + 4), (0, 0, 0, 0))
        ImageDraw.Draw(im).ellipse([2, 2, R * 2 + 2, R * 2 + 2], fill=fill + (255,) if fill else None,
                                   outline=(borde + (255,)) if borde else None, width=max(1, self.S(grosor)))
        self.pegar(im, self.S(cx) - R - 2, self.S(cy) - R - 2, a)

    def linea(self, x0, y0, x1, y1, rgb=BLANCO, grosor=3, a=1.0):
        if a <= .003:
            return
        g = max(1, self.S(grosor))
        bx, by = min(self.S(x0), self.S(x1)) - g, min(self.S(y0), self.S(y1)) - g
        capa = Image.new("RGBA", (abs(self.S(x1) - self.S(x0)) + g * 2 + 1, abs(self.S(y1) - self.S(y0)) + g * 2 + 1), (0, 0, 0, 0))
        ImageDraw.Draw(capa).line([self.S(x0) - bx, self.S(y0) - by, self.S(x1) - bx, self.S(y1) - by], fill=rgb + (255,), width=g)
        self.pegar(capa, bx, by, a)

    def luz(self, cx, cy, r, rgb=ROJO, a=1.0, suave=None):
        spr = brillo(self.S(r), rgb, self.S(suave if suave else r * .6))
        self.pegar(spr, self.S(cx) - spr.width / 2, self.S(cy) - spr.height / 2, a)

    def imagen(self, im, x, y, a=1.0):
        self.pegar(im, self.S(x), self.S(y), a)

# ── piezas de la marca ─────────────────────────────────────────────────────
def punto_vivo(c, cx, cy, r, t, a=1.0, ondas=True, luz=True):
    """El punto en vivo con sus tres intensidades; late y suelta ondas."""
    if a <= .003:
        return
    latido = 1 + .06 * math.sin(t * 2 * math.pi * 1.1)
    if luz:
        c.luz(cx, cy, r * 2.4, ROJO, .35 * a)
    if ondas:
        for k in range(2):
            f = ((t * .8 + k * .5) % 1)
            c.circulo(cx, cy, r * (1 + f * 2.2), None, a * .5 * (1 - f), borde=ROJO, grosor=max(2, r * .08))
    c.circulo(cx, cy, r * latido, ROJO, a * .22)
    c.circulo(cx, cy, r * .66 * latido, ROJO, a * .55)
    c.circulo(cx, cy, r * .36 * latido, ROJO, a)

def logo(c, x, y, tam, a=1.0, ancla="izq", t=0.0, ondas=False):
    """● veme.la"""
    w = tam * 1.12 + ancho("veme.la", "ExtraBold", c.S(tam)) / c.s
    X = x - (w / 2 if ancla == "centro" else 0)
    punto_vivo(c, X + tam * .46, y - tam * .36, tam * .46, t, a, ondas=ondas, luz=ondas)
    c.texto("veme.la", X + tam * 1.12, y, tam, "ExtraBold", BLANCO, a)

def palabras(c, renglones, t, t0, x, y, tam, peso="ExtraBold", rgb=BLANCO, paso=.07, dur=.55,
             interlinea=1.12, ancla="izq", a=1.0, resaltar=None):
    """Titular que sube palabra por palabra desde detrás de su renglón.
    resaltar: {palabra: rgb} para pintar alguna distinta."""
    if a <= .003:
        return
    k = 0
    for i, ren in enumerate(renglones):
        base = y + i * tam * interlinea
        total = ancho(ren, peso, c.S(tam)) / c.s
        X = x - (total / 2 if ancla == "centro" else total if ancla == "der" else 0)
        hecho = ""
        for pal in ren.split(" "):
            dx = ancho(hecho + " ", peso, c.S(tam)) / c.s if hecho else 0
            av = out5(p(t, t0 + k * paso, t0 + k * paso + dur))
            k += 1
            hecho = (hecho + " " + pal) if hecho else pal
            if av <= 0:
                continue
            col = (resaltar or {}).get(pal.strip(".,:"), rgb)
            spr, pad, asc = sprite_texto(pal, peso, c.S(tam), col)
            caida = round((1 - av) * spr.height * .9)
            vis = spr.crop((0, 0, spr.width, max(1, spr.height - caida)))
            c.pegar(vis, c.S(X + dx) - pad, c.S(base) - pad - asc + caida, a * min(1, av * 1.6))

def maquina(c, txt, t, t0, x, y, tam, peso="Bold", rgb=BLANCO, vel=18, cursor=True, a=1.0, ancla="izq"):
    """Se escribe letra por letra, con cursor."""
    n = int(max(0, t - t0) * vel)
    vis = txt[:n]
    c.texto(vis, x, y, tam, peso, rgb, a, ancla)
    if cursor and (n < len(txt) or int(t * 2) % 2 == 0) and t >= t0:
        w = ancho(vis, peso, c.S(tam)) / c.s if vis else 0
        X = x + w + tam * .06
        if ancla == "centro":
            X = x + w / 2 + tam * .06
        c.rect(X, y - tam * .78, tam * .07, tam * .95, 0, rgb, a)

def palomita(c, cx, cy, r, a=1.0, rgb=VERDE):
    c.circulo(cx, cy, r, rgb, a)
    c.linea(cx - r * .45, cy + r * .02, cx - r * .1, cy + r * .38, BLANCO, r * .2, a)
    c.linea(cx - r * .12, cy + r * .38, cx + r * .5, cy - r * .32, BLANCO, r * .2, a)

def corazon(c, cx, cy, r, rgb=BLANCO, a=1.0):
    if a <= .003:
        return
    R = c.S(r)
    im = Image.new("RGBA", (R * 2 + 4, R * 2 + 4), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    o = 2
    d.ellipse([o, o + R * .1, o + R * 1.08, o + R * 1.18], fill=rgb + (255,))
    d.ellipse([o + R * .92, o + R * .1, o + R * 2, o + R * 1.18], fill=rgb + (255,))
    d.polygon([(o + R * .06, o + R * .82), (o + R * 1.94, o + R * .82), (o + R, o + R * 1.95)], fill=rgb + (255,))
    c.pegar(im, c.S(cx) - R - 2, c.S(cy) - R - 2, a)

def toque(c, x, y, t, t0, a=1.0):
    """Un dedo que toca: círculo que aprieta y suelta una onda."""
    if t < t0 - .35 or t > t0 + .7:
        return
    llega = out3(p(t, t0 - .35, t0))
    r = 34 * (1.15 - .25 * p(t, t0 - .05, t0 + .08) + .25 * p(t, t0 + .08, t0 + .25))
    c.circulo(x, y, r, BLANCO, a * .28 * llega * (1 - p(t, t0 + .3, t0 + .6)))
    c.circulo(x, y, r * .5, BLANCO, a * .55 * llega * (1 - p(t, t0 + .3, t0 + .6)))
    f = p(t, t0, t0 + .55)
    if f > 0:
        c.circulo(x, y, 30 + 90 * out3(f), None, a * (1 - f) * .8, borde=BLANCO, grosor=3)

def boton(c, cx, cy, txt, tam=40, a=1.0, oscuro=False, ancho_min=0, apretado=0.0, rojo=False):
    w = max(ancho_min, ancho(txt, "Bold", c.S(tam)) / c.s + tam * 2.2)
    h = tam * 2.3
    esc = 1 - .05 * apretado
    w2, h2 = w * esc, h * esc
    fondo = ROJO if rojo else (TARJETA if oscuro else BLANCO)
    tinta = BLANCO if (oscuro or rojo) else NEGRO
    c.rect(cx - w2 / 2, cy - h2 / 2, w2, h2, h2 / 2, fondo, a, borde=BORDE if oscuro else None)
    c.texto(txt, cx, cy + tam * .36 * esc, tam * esc, "Bold", tinta, a, "centro")
    return w

def aviso(c, x, y, w, titulo, sub, t, t0, a=1.0, icono=None, desde="arriba"):
    """Notificación que entra deslizándose."""
    av = out5(p(t, t0, t0 + .5))
    if av <= 0:
        return
    h = 140 if sub else 100
    dy = (1 - av) * (-60 if desde == "arriba" else 60)
    c.rect(x, y + dy, w, h, 34, (28, 28, 28), a * av, borde=(56, 56, 56))
    ix = x + 38
    if icono == "vivo":
        punto_vivo(c, ix + 16, y + dy + h / 2, 18, t, a * av, ondas=False, luz=False)
        ix += 58
    elif icono == "ok":
        palomita(c, ix + 20, y + dy + h / 2, 22, a * av)
        ix += 62
    c.texto(titulo, ix, y + dy + (60 if sub else 62), 38, "Bold", BLANCO, a * av)
    if sub:
        c.texto(sub, ix, y + dy + 108, 30, "Regular", GRIS, a * av)

# ── capturas reales en un teléfono ─────────────────────────────────────────
@lru_cache(maxsize=64)
def captura(nombre):
    return Image.open(CAPTURAS / f"{nombre}.png").convert("RGBA")

@lru_cache(maxsize=16)
def captura_limpia(nombre, borrar=()):
    """La captura con los montos difuminados. borrar: cajas (x, y, w, h) en px CSS."""
    im = captura(nombre)
    if not borrar:
        return im
    im = im.copy()
    k = im.width / 390
    for (bx, by, bw, bh) in borrar:
        caja = tuple(round(v * k) for v in (bx, by, bx + bw, by + bh))
        im.paste(im.crop(caja).filter(ImageFilter.GaussianBlur(round(9 * k))), caja[:2])
    return im

# Cada recorte es un RGBA grande y los desplazamientos casi no se repiten:
# pocas copias bastan y no se acaba la memoria en un concepto largo.
@lru_cache(maxsize=24)
def pantalla(nombre, y0, zoom, w_px, h_px, borrar=()):
    """Recorta desde y0 (px CSS) con la proporción exacta de la pantalla, sin deformar."""
    im = captura_limpia(nombre, borrar)
    k = im.width / 390
    cw = im.width / zoom
    ch = cw * h_px / w_px
    sx = (im.width - cw) / 2
    sy = min(y0 * k, im.height - ch)
    caja = (round(sx), round(sy), round(sx + cw), round(sy + ch))
    lienzo = Image.new("RGBA", (round(cw), round(ch)), (10, 10, 10, 255))
    lienzo.paste(im.crop(caja), (0, 0))
    return lienzo.resize((w_px, h_px), Image.LANCZOS)

def telefono(c, cx, cy, w, nombre, y0=0.0, zoom=1.0, a=1.0, escala=1.0, borrar=()):
    """Un teléfono negro con la captura real adentro (y0 en px CSS)."""
    w = w * escala
    h = w * 2.05
    x, y = cx - w / 2, cy - h / 2
    c.luz(cx, cy, w * .55, (255, 255, 255), .05 * a)
    c.rect(x - 10, y - 10, w + 20, h + 20, w * .15, (36, 36, 36), a)
    c.rect(x, y, w, h, w * .13, (0, 0, 0), a)
    m = w * .03
    sw, sh = c.S(w - m * 2), c.S(h - m * 2)
    scr = pantalla(nombre, round(y0, 1), zoom, sw, sh, tuple(borrar))
    mascara = Image.new("L", (sw, sh), 0)
    ImageDraw.Draw(mascara).rounded_rectangle([0, 0, sw, sh], radius=c.S(w * .11), fill=255)
    scr = scr.copy()
    scr.putalpha(mascara)
    c.pegar(scr, c.S(x + m), c.S(y + m), a)
    # la isla
    c.rect(cx - w * .14, y + m + w * .03, w * .28, w * .075, w * .04, (0, 0, 0), a)
    return x, y, w, h

# ── fondo, grano, viñeta ───────────────────────────────────────────────────
@lru_cache(maxsize=8)
def _grano(W, H, k):
    rng = np.random.default_rng(k)
    n = rng.integers(0, 255, (H // 2, W // 2), dtype=np.uint8)
    im = Image.fromarray(n, "L").resize((W, H))
    capa = Image.new("RGBA", (W, H), (255, 255, 255, 0))
    capa.putalpha(im.point(lambda v: round(v * .045)))
    return capa

@lru_cache(maxsize=8)
def _vineta(W, H):
    y, x = np.mgrid[0:H, 0:W]
    d = np.sqrt(((x - W / 2) / (W * .75)) ** 2 + ((y - H / 2) / (H * .75)) ** 2)
    a = (np.clip(d - .35, 0, 1) ** 1.6 * 255 * .85).astype(np.uint8)
    capa = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    capa.putalpha(Image.fromarray(a, "L"))
    return capa

def acabado(c, i):
    c.img.alpha_composite(_vineta(c.W, c.H))
    c.img.alpha_composite(_grano(c.W, c.H, 0))  # fijo: el grano que cambia infla el archivo

def cierre(c, t, t0, linea="Abre tu sala gratis", sub="Sin app · Desde tu teléfono"):
    """La invitación al final: siempre igual."""
    if t < t0:
        return
    av = out5(p(t, t0, t0 + .6))
    c.rect(0, 0, W0, H0, 0, NEGRO, av * .92)
    logo(c, W0 / 2, 740 - 20 * (1 - av), 120, av, "centro", t, ondas=True)
    a2 = out3(p(t, t0 + .35, t0 + .9))
    c.texto(linea, W0 / 2, 880 + 16 * (1 - a2), 50, "Bold", BLANCO, a2, "centro")
    a3 = out3(p(t, t0 + .6, t0 + 1.1))
    c.texto(sub, W0 / 2, 950, 32, "Regular", GRIS, a3, "centro")
    boton(c, W0 / 2, 1080, "veme.la", 38, out3(p(t, t0 + .8, t0 + 1.3)))

def esquina(c, t, a=1.0):
    """La marca chiquita arriba a la izquierda mientras corre el video."""
    logo(c, 70, 110, 40, a * .9, "izq", t)

# ── sonido ─────────────────────────────────────────────────────────────────
SR = 48000

class Sonido:
    """Cama musical + efectos, todo sintetizado."""
    def __init__(self, dur, bpm=96, tono=0):
        self.n = int(dur * SR)
        self.L = np.zeros(self.n)
        self.R = np.zeros(self.n)
        self.bpm = bpm
        self.tono = tono
        self.dur = dur

    def _sumar(self, t, x, pan=0.0, g=1.0):
        i = int(t * SR)
        if i >= self.n:
            return
        x = x[: self.n - i] * g
        self.L[i:i + len(x)] += x * (1 - max(0, pan))
        self.R[i:i + len(x)] += x * (1 + min(0, pan))

    def cama(self, g=.16, desde=0.0, hasta=None):
        """Acordes largos, suaves; cambian cada dos compases."""
        hasta = hasta or self.dur
        f0 = 110 * 2 ** (self.tono / 12)
        prog = [(0, 7, 12, 16), (-3, 4, 9, 12), (-7, 0, 5, 9), (-5, 2, 7, 11)]
        compas = 60 / self.bpm * 4
        t = desde
        k = 0
        while t < hasta:
            d = min(compas * 2, hasta - t)
            n = int(d * SR)
            tt = np.arange(n) / SR
            env = np.minimum(1, tt / .9) * np.minimum(1, (d - tt) / .9)
            x = np.zeros(n)
            for j, st in enumerate(prog[k % 4]):
                f = f0 * 2 ** (st / 12)
                x += np.sin(2 * np.pi * f * tt + j) * (.5 if j == 0 else .3)
                x += np.sin(2 * np.pi * f * 2.001 * tt) * .06
            x *= env * (0.85 + .15 * np.sin(2 * np.pi * .25 * tt))
            self._sumar(t, x / 2.2, 0, g)
            t += compas * 2
            k += 1

    def pulso(self, g=.5, desde=0.0, hasta=None, cada=1):
        """Bombo suave en cada tiempo (cada=2: uno sí, uno no)."""
        hasta = hasta or self.dur
        b = 60 / self.bpm * cada
        t = desde
        while t < hasta:
            self.golpe(t, g)
            t += b

    def golpe(self, t, g=.6):
        n = int(.35 * SR)
        tt = np.arange(n) / SR
        f = 55 + 70 * np.exp(-tt * 28)
        x = np.sin(2 * np.pi * np.cumsum(f) / SR) * np.exp(-tt * 9)
        self._sumar(t, x, 0, g)

    def tic(self, t, g=.25, f=2400, pan=0.0):
        n = int(.06 * SR)
        tt = np.arange(n) / SR
        x = np.sin(2 * np.pi * f * tt) * np.exp(-tt * 90)
        self._sumar(t, x, pan, g)

    def pop(self, t, g=.35, f=880):
        n = int(.18 * SR)
        tt = np.arange(n) / SR
        fr = f * (1 + .6 * np.exp(-tt * 40))
        x = np.sin(2 * np.pi * np.cumsum(fr) / SR) * np.exp(-tt * 22)
        self._sumar(t, x, 0, g)

    def campana(self, t, g=.3, f=1320):
        n = int(1.2 * SR)
        tt = np.arange(n) / SR
        x = (np.sin(2 * np.pi * f * tt) + .4 * np.sin(2 * np.pi * f * 2.76 * tt) * np.exp(-tt * 6)) * np.exp(-tt * 3.2)
        self._sumar(t, x, 0, g)

    def soplo(self, t, d=.5, g=.18, sube=True):
        n = int(d * SR)
        rng = np.random.default_rng(int(t * 1000))
        r = rng.standard_normal(n)
        # filtro paso bajo que se abre o se cierra
        tt = np.arange(n) / n
        corte = (tt if sube else 1 - tt) * .35 + .02
        y = np.zeros(n)
        acc = 0.0
        for i in range(n):
            acc += corte[i] * (r[i] - acc)
            y[i] = acc
        env = np.sin(np.pi * tt) ** 1.5
        self._sumar(t, y * env * 2.2, 0, g)

    def tecla(self, t, g=.12):
        n = int(.03 * SR)
        rng = np.random.default_rng(int(t * 997))
        x = rng.standard_normal(n) * np.exp(-np.arange(n) / SR * 160)
        self._sumar(t, x, random.uniform(-.3, .3), g)

    def caja(self, t, g=.35):
        """Moneda: dos notas rápidas."""
        for k, f in enumerate((1568, 2093)):
            n = int(.25 * SR)
            tt = np.arange(n) / SR
            x = np.sin(2 * np.pi * f * tt) * np.exp(-tt * 14)
            self._sumar(t + k * .07, x, 0, g)

    def escribir(self, ruta):
        est = np.stack([self.L, self.R], 1)
        pico = np.abs(est).max() or 1
        est = est / pico * .7
        # salida suave al final
        fin = int(.4 * SR)
        est[-fin:] *= np.linspace(1, 0, fin)[:, None]
        datos = (est * 32767).astype("<i2").tobytes()
        with wave.open(str(ruta), "wb") as w:
            w.setnchannels(2)
            w.setsampwidth(2)
            w.setframerate(SR)
            w.writeframes(datos)

# ── render ─────────────────────────────────────────────────────────────────
def sonoridad(ruta):
    """(LUFS integrados, pico real dBTP) de un archivo."""
    import re
    r = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", str(ruta), "-af", "ebur128=peak=true", "-f", "null", "-"],
                       capture_output=True, text=True, check=True).stderr
    i, tp = re.findall(r"I:\s+(-?[\d.]+) LUFS", r), re.findall(r"Peak:\s+(-?[\d.]+) dBFS", r)
    if not i or not tp:
        raise RuntimeError(f"ffmpeg no midió la sonoridad de {ruta}")
    return float(i[-1]), float(tp[-1])

def render(concepto, salida, s=1.0, fps=30, formato="4x5", con_sonido=True, crf=20):
    """concepto: objeto con dur, dibujar(c, t) y sonar(snd)."""
    dur = concepto.dur
    n = int(round(dur * fps))
    if formato == "9x16":
        W, H = round(1080 * s), round(1920 * s)
    else:
        W, H = round(1080 * s), round(1350 * s)
    salida = Path(salida)
    salida.parent.mkdir(parents=True, exist_ok=True)
    muda = salida.with_suffix(".muda.mp4")
    # yuv420p pide lados pares: la previa (540×675) se rellena una línea; a 1080 no cambia nada.
    cmd = ["ffmpeg", "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(fps), "-i", "-",
           "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2",
           "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", str(crf), "-preset", "medium", "-movflags", "+faststart", str(muda)]
    wav, tmp, tmp2, final = salida.with_suffix(".wav"), salida.with_suffix(".norm.wav"), salida.with_suffix(".norm2.wav"), salida.with_suffix(".tmp.mp4")
    pr = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    try:
        return _render(concepto, salida, s, fps, formato, con_sonido, n, dur, W, H, pr, cmd, muda, wav, tmp, tmp2, final)
    finally:
        # Si algo truena a la mitad: se cierra FFmpeg y no quedan archivos a medias.
        if pr.poll() is None:
            try:
                pr.stdin.close()
            except Exception:
                pass
            pr.kill()
            pr.wait()
        for f in (muda, wav, tmp, tmp2, final):
            f.unlink(missing_ok=True)

def _render(concepto, salida, s, fps, formato, con_sonido, n, dur, W, H, pr, cmd, muda, wav, tmp, tmp2, final):
    random.seed(1)
    for i in range(n):
        t = i / fps
        c = Cuadro(s)
        concepto.dibujar(c, t)
        if formato == "9x16":
            # el escenario adentro y el acabado sobre todo el lienzo: sin orillas
            lienzo = Cuadro(s)
            lienzo.W, lienzo.H = W, H
            lienzo.img = Image.new("RGBA", (W, H), NEGRO + (255,))
            esc = .92
            esc_img = c.img.resize((round(c.W * esc), round(c.H * esc)), Image.LANCZOS)
            lienzo.img.alpha_composite(esc_img, ((W - esc_img.width) // 2, round(230 * s)))
            acabado(lienzo, i)
            marco = lienzo.img
        else:
            acabado(c, i)
            marco = c.img
        pr.stdin.write(marco.convert("RGB").tobytes())
    pr.stdin.close()
    if pr.wait() != 0:
        raise subprocess.CalledProcessError(pr.returncode, cmd)
    if not con_sonido:
        muda.replace(salida)
        return salida
    snd = Sonido(dur, getattr(concepto, "bpm", 96), getattr(concepto, "tono", 0))
    concepto.sonar(snd)
    snd.escribir(wav)
    # máster: −14 LUFS, pico real ≤ −1 dBTP (dos pasadas de loudnorm)
    med = subprocess.run(["ffmpeg", "-hide_banner", "-i", str(wav), "-af", "loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json", "-f", "null", "-"],
                         capture_output=True, text=True, check=True).stderr
    import json
    j = json.loads(med[med.rindex("{"): med.rindex("}") + 1])
    filtro = (f"loudnorm=I=-14:TP=-1.5:LRA=11:measured_I={j['input_i']}:measured_TP={j['input_tp']}:"
              f"measured_LRA={j['input_lra']}:measured_thresh={j['input_thresh']}:offset={j['target_offset']}:linear=true")
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(wav), "-af", filtro, "-ar", "48000", str(tmp)], check=True)
    # segunda pasada: si quedó lejos de −14, ganancia y limitador a −1.5 dBTP
    # (hasta tres correcciones, y cada una se vuelve a medir)
    for intento in range(4):
        i, tp = sonoridad(tmp)
        if abs(i + 14) <= .3 and tp <= -1.6:
            break
        if intento == 3:
            print(f"aviso: {salida.name} quedó en {i:.1f} LUFS / {tp:.1f} dBTP (meta −14 / ≤ −1.6)")
            break
        subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(tmp), "-af",
                        f"volume={-14 - i:.2f}dB,alimiter=limit=0.79:level=false:attack=2:release=60", "-ar", "48000", str(tmp2)], check=True)
        tmp2.replace(tmp)
    # Se escribe aparte y se cambia al final: si FFmpeg falla, el MP4 anterior sigue entero.
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(muda), "-i", str(tmp),
                    "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-shortest", "-movflags", "+faststart", str(final)], check=True)
    final.replace(salida)
    return salida
