# RLR · Los 25 conceptos de video de veme.la (20-dic-2026). Cada uno: un
# beneficio, la frase arriba, la prueba en movimiento y la invitación al final.
# Sin precios y sin personas (solo iniciales en círculos grises).
import math
from motor import *

X = 84  # margen izquierdo

def titulo(c, t, t0, renglones, y=250, tam=84, sub=None, t_sub=None, a=1.0, ancla="izq", x=X, resaltar=None):
    palabras(c, renglones, t, t0, x if ancla == "izq" else W0 / 2, y, tam, "ExtraBold", BLANCO, ancla=ancla, a=a, resaltar=resaltar)
    if sub:
        ts = t_sub if t_sub is not None else t0 + .5 + .07 * sum(len(r.split()) for r in renglones)
        ys = y + tam * 1.12 * (len(renglones) - 1) + tam * .95 + 20
        for i, r in enumerate(sub.split("\n")):
            av = out3(p(t, ts + i * .12, ts + i * .12 + .5))
            c.texto(r, x if ancla == "izq" else W0 / 2, ys + i * 50 + 14 * (1 - av), 38, "Regular", SUAVE, a * av, ancla)

def pastilla_vivo(c, cx, cy, t, a=1.0, txt="EN VIVO", tam=34):
    w = ancho(txt, "ExtraBold", c.S(tam)) / c.s + tam * 2.4
    c.rect(cx - w / 2, cy - tam * .95, w, tam * 1.9, tam * .95, ROJO, a)
    c.circulo(cx - w / 2 + tam * .85, cy, tam * .22 * (1 + .15 * math.sin(t * 7)), BLANCO, a)
    c.texto(txt, cx + tam * .35, cy + tam * .36, tam, "ExtraBold", BLANCO, a, "centro")

def barra_url(c, x, y, w, txt, t, t0, a=1.0, vel=16, tam=44):
    c.rect(x, y, w, 104, 52, (30, 30, 30), a, borde=(58, 58, 58))
    candado(c, x + 52, y + 52, 15, a)
    maquina(c, txt, t, t0, x + 92, y + 68, tam, "Bold", BLANCO, vel, True, a)

def candado(c, cx, cy, r, a=1.0, abierto=0.0, rgb=GRIS):
    c.rect(cx - r, cy - r * .2, r * 2, r * 1.6, r * .3, rgb, a)
    c.circulo(cx, cy - r * .25 - abierto * r * .6, r * .7, None, a, borde=rgb, grosor=max(2, r * .28))
    c.rect(cx - r * .9, cy - r * .2, r * 1.8, r * .5, 0, rgb, a)

def inicial(c, cx, cy, r, letra, a=1.0, fondo=(58, 58, 58)):
    c.circulo(cx, cy, r, fondo, a)
    c.texto(letra, cx, cy + r * .36, r, "Bold", BLANCO, a, "centro")

def moneda(c, cx, cy, r, a=1.0, rgb=BLANCO):
    c.circulo(cx, cy, r, rgb, a)
    c.circulo(cx, cy, r * .78, None, a * .6, borde=NEGRO, grosor=max(2, r * .07))
    c.texto("$", cx, cy + r * .4, r * 1.1, "ExtraBold", NEGRO, a, "centro")

def tache(c, cx, cy, r, a=1.0, rgb=ROJO):
    c.linea(cx - r, cy - r, cx + r, cy + r, rgb, r * .3, a)
    c.linea(cx - r, cy + r, cx + r, cy - r, rgb, r * .3, a)

def tachar(c, x0, y, x1, f, a=1.0, rgb=ROJO, g=8):
    if f > 0:
        c.linea(x0, y, x0 + (x1 - x0) * out3(f), y, rgb, g, a)


class Base:
    dur = 10.0
    cierre_en = 7.4
    bpm = 96
    tono = 0
    nombre = ""
    beneficio = ""

    def dibujar(self, c, t):
        if t < self.cierre_en + .6:
            esquina(c, t, 1 - p(t, self.cierre_en, self.cierre_en + .4))
            self.escena(c, t)
        cierre(c, t, self.cierre_en)

    def escena(self, c, t):
        pass

    def sonar(self, s):
        s.cama(.16)
        s.pulso(.35, desde=.0, hasta=self.cierre_en, cada=2)
        s.soplo(self.cierre_en - .25, .6, .2)
        s.campana(self.cierre_en + .1, .3)
        self.efectos(s)

    def efectos(self, s):
        pass


# 01 ─────────────────────────────────────────────────────────────────────────
class TresPasos(Base):
    nombre, beneficio = "tres-pasos", "Comparte tu link. Transmite. Cobra."
    dur, cierre_en = 10.5, 7.8

    def escena(self, c, t):
        pasos = [("Comparte", "tu link.", 0.3), ("Transmite.", "", 2.3), ("Cobra.", "", 4.3)]
        for i, (a1, a2, t0) in enumerate(pasos):
            vis = entra_sale(t, t0, t0 + 2.0 if i < 2 else 6.9, .3, .35)
            if t < t0 or vis <= 0:
                continue
            renglones = [a1] + ([a2] if a2 else [])
            palabras(c, renglones, t, t0, W0 / 2, 330, 120, ancla="centro", a=vis)
            if i == 0:
                barra_url(c, 150, 640, 780, "veme.la/tu-nombre", t, t0 + .4, vis)
                aviso(c, 190, 820, 700, "Lo mandaste por WhatsApp", "y a tus grupos", t, t0 + 1.2, vis, icono="ok")
            elif i == 1:
                punto_vivo(c, W0 / 2, 720, 110, t, vis)
                pastilla_vivo(c, W0 / 2, 930, t, vis)
            else:
                for k in range(3):
                    aviso(c, 190, 560 + k * 140, 700, "Entró alguien a tu sala", "pagó su hora", t, t0 + .4 + k * .45, vis, icono="ok")
        if t > 6.6:
            a = out3(p(t, 6.6, 7.0))
            c.rect(0, 0, W0, H0, 0, NEGRO, a * .85)
            palabras(c, ["Comparte tu link.", "Transmite.", "Cobra."], t, 6.6, X, 520, 96, paso=.05, resaltar={"Cobra": ROJO})

    def efectos(self, s):
        for t0 in (.3, 2.3, 4.3, 6.6):
            s.soplo(t0 - .15, .35, .14)
        for k in range(17):
            s.tecla(.7 + k / 16)
        s.pop(1.5)
        s.golpe(2.4, .7)
        for k in range(3):
            s.caja(4.7 + k * .45, .3)


# 02 ─────────────────────────────────────────────────────────────────────────
class NadaSeGraba(Base):
    nombre, beneficio = "nada-se-graba", "Nada se graba."

    def escena(self, c, t):
        # el «REC» de siempre…
        a = 1 - p(t, 2.6, 3.0)
        if a > 0:
            cx, cy = W0 / 2, 560
            c.circulo(cx - 150, cy, 30, ROJO if int(t * 2) % 2 == 0 else (120, 30, 30), a)
            c.texto("REC", cx - 95, cy + 30, 86, "ExtraBold", BLANCO, a)
            seg = int(t * 10)
            c.texto(f"00:00:{seg // 10:02d}.{seg % 10}", W0 / 2, cy + 140, 44, "Regular", GRIS, a, "centro")
            tachar(c, cx - 210, cy, cx + 210, p(t, 1.4, 1.9), a, ROJO, 14)
        # …se vuelve el punto en vivo
        b = out3(p(t, 2.8, 3.4))
        if b > 0:
            punto_vivo(c, W0 / 2, 600, 95, t, b)
            palabras(c, ["Nada se graba."], t, 3.0, W0 / 2, 900, 104, ancla="centro")
            av = out3(p(t, 4.4, 5.0))
            c.texto("Lo que pasa adentro", W0 / 2, 1030, 44, "Regular", SUAVE, av, "centro")
            c.texto("pasa una sola vez.", W0 / 2, 1090, 44, "Regular", SUAVE, av, "centro")
            av2 = out3(p(t, 5.8, 6.3))
            c.texto("Por eso vale.", W0 / 2, 1200, 52, "Bold", BLANCO, av2, "centro")

    def efectos(self, s):
        for k in range(14):
            s.tic(k * .2, .08, 1800)
        s.soplo(1.35, .5, .22)
        s.golpe(3.0, .8)
        s.pop(5.8, .3, 660)


# 03 ─────────────────────────────────────────────────────────────────────────
class LinkTaquilla(Base):
    nombre, beneficio = "link-taquilla", "Tu link ya es una taquilla."

    def escena(self, c, t):
        m = out5(p(t, 2.2, 3.0))  # barra → boleto
        w = mezcla(820, 760, m)
        h = mezcla(104, 380, m)
        x, y = (W0 - w) / 2, mezcla(620, 520, m)
        c.rect(x, y, w, h, mezcla(52, 36, m), (30, 30, 30) if m < 1 else (245, 245, 245), 1, borde=(58, 58, 58))
        if m < .5:
            candado(c, x + 52, y + 52, 15, 1 - m * 2)
            maquina(c, "veme.la/tu-nombre", t, .4, x + 92, y + 68, 44, "Bold", BLANCO, 15, True, 1 - m * 2)
        else:
            a = (m - .5) * 2
            c.rect(x, y, w, h, 36, (245, 245, 245), a)
            for k in range(9):  # perforado
                c.circulo(x + w * .76, y + 30 + k * (h - 60) / 8, 7, NEGRO, a)
            c.circulo(x, y + h / 2, 34, NEGRO, a)
            c.circulo(x + w, y + h / 2, 34, NEGRO, a)
            c.texto("ENTRADA", x + 70, y + 110, 34, "ExtraBold", (150, 150, 150), a)
            c.texto("veme.la/tu-nombre", x + 70, y + 190, 44, "ExtraBold", NEGRO, a)
            c.texto("Tu sala · en vivo", x + 70, y + 250, 32, "Regular", (90, 90, 90), a)
            punto_vivo(c, x + w * .88, y + h / 2, 40, t, a, ondas=False, luz=False)
        if t > 3.0:
            titulo(c, t, 3.1, ["Tu link ya es", "una taquilla."], y=1040, tam=86)
        if t > 4.6:
            av = out3(p(t, 4.8, 5.3))
            c.texto("Quien lo abre, entra pagando su hora.", X, 1255, 38, "Regular", SUAVE, av)

    def efectos(self, s):
        for k in range(17):
            s.tecla(.4 + k / 15)
        s.soplo(2.1, .7, .22)
        s.golpe(3.0, .75)


# 04 ─────────────────────────────────────────────────────────────────────────
class TuDecides(Base):
    nombre, beneficio = "tu-decides", "Tú decides quién entra."
    dur, cierre_en = 11.0, 8.4

    def escena(self, c, t):
        titulo(c, t, .3, ["Tú decides", "quién entra."], y=250, tam=96)
        c.texto("SALA DE ESPERA", X, 530, 30, "ExtraBold", GRIS, out3(p(t, 1.0, 1.4)))
        gente = [("A", 2.4, "pasa"), ("M", 3.2, "pasa"), ("J", 4.0, "bloquea"), ("L", 4.8, "pasa")]
        for i, (l, tt, que) in enumerate(gente):
            y = 580 + i * 150
            av = out5(p(t, 1.1 + i * .12, 1.6 + i * .12))
            c.rect(X, y + 20 * (1 - av), W0 - X * 2, 124, 30, TARJETA, av, borde=BORDE)
            inicial(c, X + 70, y + 62, 38, l, av)
            hecho = p(t, tt, tt + .25)
            if hecho < 1:
                c.texto("Quiere entrar", X + 135, y + 75, 36, "Bold", BLANCO, av * (1 - hecho))
                boton(c, W0 - X - 140, y + 62, "Dejar pasar" if que == "pasa" else "Bloquear", 28, av * (1 - hecho), oscuro=(que != "pasa"))
            else:
                if que == "pasa":
                    palomita(c, X + 160, y + 62, 24, out3(p(t, tt + .25, tt + .5)))
                    c.texto("Adentro", X + 205, y + 75, 36, "Bold", BLANCO, out3(p(t, tt + .25, tt + .5)))
                else:
                    tache(c, X + 160, y + 62, 18, out3(p(t, tt + .25, tt + .5)))
                    c.texto("Bloqueado. No vuelve.", X + 205, y + 75, 36, "Bold", ROJO, out3(p(t, tt + .25, tt + .5)))
            bx = W0 - X - 140
            toque(c, bx, y + 62, t, tt)
        av = out3(p(t, 5.9, 6.4))
        c.texto("Entrada libre, sala de espera", X, 1235, 38, "Regular", SUAVE, av)
        c.texto("o solo tu lista de conocidos.", X, 1285, 38, "Regular", SUAVE, av)

    def efectos(self, s):
        for tt in (2.4, 3.2, 4.8):
            s.pop(tt + .02, .3, 990)
        s.golpe(4.0, .7)
        s.tic(4.05, .3, 300)


# 05 ─────────────────────────────────────────────────────────────────────────
class LlegaCompleto(Base):
    nombre, beneficio = "llega-completo", "Lo que te mandan te llega completo."

    def escena(self, c, t):
        titulo(c, t, .3, ["Lo que te mandan", "te llega completo."], y=250, tam=88)
        for k in range(4):
            t0 = 1.6 + k * .55
            y = 560 + k * 140
            aviso(c, X, y, W0 - X * 2, "Te mandaron dinero", "Llegó completo · con recibo", t, t0, 1, icono="ok")
        # medidor: 100 %
        f = out5(p(t, 4.2, 5.4))
        c.rect(X, 1150, W0 - X * 2, 22, 11, (40, 40, 40), out3(p(t, 4.0, 4.3)))
        c.rect(X, 1150, (W0 - X * 2) * f, 22, 11, BLANCO, out3(p(t, 4.0, 4.3)))
        c.texto(f"{round(f * 100)} %", W0 - X, 1240, 64, "ExtraBold", BLANCO, out3(p(t, 4.0, 4.3)), "der")
        c.texto("Al instante.", X, 1240, 44, "Bold", SUAVE, out3(p(t, 5.2, 5.6)))

    def efectos(self, s):
        for k in range(4):
            s.caja(1.6 + k * .55, .28)
        s.soplo(4.1, 1.2, .16)
        s.campana(5.4, .2, 1760)


# 06 ─────────────────────────────────────────────────────────────────────────
class CuatroDeCinco(Base):
    nombre, beneficio = "cuatro-de-cinco", "4 de cada 5 pesos son tuyos."

    def escena(self, c, t):
        titulo(c, t, .3, ["4 de cada 5 pesos", "son tuyos."], y=250, tam=92)
        for k in range(5):
            x0 = 200 + k * 170
            aparece = outback(p(t, 1.4 + k * .12, 1.8 + k * .12))
            m = out5(p(t, 3.0, 3.9))
            if k < 4:
                x1 = 150 + k * 125
            else:
                x1 = 880
            cx = mezcla(x0, x1, m)
            cy = 760 + (0 if k < 4 else 0)
            moneda(c, cx, cy, 64 * aparece, lim(aparece))
        a = out3(p(t, 3.8, 4.3))
        c.texto("Tuyos", 150 + 1.5 * 125, 900, 48, "ExtraBold", BLANCO, a, "centro")
        c.texto("La casa", 880, 900, 36, "Bold", GRIS, a, "centro")
        c.linea(760, 680, 760, 920, (60, 60, 60), 3, a)
        av = out3(p(t, 5.0, 5.5))
        c.texto("Sin mensualidad por tener sala.", X, 1120, 40, "Regular", SUAVE, av)
        c.texto("Y la parte de la casa solo puede bajar.", X, 1175, 40, "Regular", SUAVE, out3(p(t, 5.6, 6.1)))

    def efectos(self, s):
        for k in range(5):
            s.caja(1.4 + k * .12, .16)
        s.soplo(2.95, .8, .2)
        s.golpe(3.9, .7)


# 07 ─────────────────────────────────────────────────────────────────────────
class SinApp(Base):
    nombre, beneficio = "sin-app", "Sin app. Sin descargas."
    dur, cierre_en = 9.5, 6.9

    def escena(self, c, t):
        titulo(c, t, .3, ["Sin app.", "Sin descargas."], y=250, tam=100)
        a = 1 - p(t, 2.6, 2.9)
        boton(c, W0 / 2, 650, "Descargar la app", 44, a * out3(p(t, .9, 1.3)), oscuro=True)
        tachar(c, W0 / 2 - 260, 650, W0 / 2 + 260, p(t, 1.7, 2.1), a, ROJO, 12)
        b = out5(p(t, 2.7, 3.4))
        if b > 0:
            telefono(c, W0 / 2, 830 + 80 * (1 - b), 370, "sala-alex-viewer", 0, 1.0, b,
                     borrar=((0, 232, 390, 260),))
            # el botón de la sala (el real lleva el precio: va dibujado encima)
            yb = 830 + 80 * (1 - b) - 370 * 2.05 / 2 + 370 * .03 + 321 * (370 * .94 / 390)
            ab = out3(p(t, 3.5, 3.8)) * (1 - p(t, 4.55, 4.75))
            c.rect(W0 / 2 - 120, yb - 26, 240, 52, 10, (16, 16, 16), ab)
            boton(c, W0 / 2, yb, "Entrar", 26, ab, ancho_min=200, apretado=p(t, 4.3, 4.38) * (1 - p(t, 4.38, 4.5)))
            toque(c, W0 / 2 + 30, yb + 6, t, 4.35)
            ad = out5(p(t, 4.6, 5.0))
            if ad > 0:
                c.rect(W0 / 2 - 173, 470, 346, 700, 40, NEGRO, ad * .88)
                punto_vivo(c, W0 / 2, 730, 50, t, ad)
                c.texto("Adentro.", W0 / 2, 870, 62, "ExtraBold", BLANCO, ad, "centro")
        av = out3(p(t, 5.2, 5.7))
        c.texto("Abres el link y ya estás adentro.", W0 / 2, 1300, 40, "Regular", SUAVE, av, "centro")

    def efectos(self, s):
        s.soplo(1.65, .45, .22)
        s.golpe(2.8, .7)
        s.tic(4.35, .35, 1200)
        s.golpe(4.6, .7)
        s.campana(4.7, .22)


# 08 ─────────────────────────────────────────────────────────────────────────
class UnToque(Base):
    nombre, beneficio = "un-toque", "La segunda vez, entran con un toque."

    def escena(self, c, t):
        titulo(c, t, .3, ["La segunda vez,", "entran con un toque."], y=250, tam=84)
        press = p(t, 2.0, 2.12) * (1 - p(t, 2.12, 2.3))
        dentro = out5(p(t, 2.5, 3.0))
        if dentro < 1:
            boton(c, W0 / 2, 720, "Entrar", 56, (1 - dentro) * out3(p(t, 1.0, 1.4)), apretado=press, ancho_min=420)
        toque(c, W0 / 2 + 40, 730, t, 2.05)
        if dentro > 0:
            punto_vivo(c, W0 / 2, 680, 70, t, dentro)
            c.texto("Adentro.", W0 / 2, 860, 92, "ExtraBold", BLANCO, dentro, "centro")
        av = out3(p(t, 4.3, 4.8))
        c.texto("Su tarjeta queda guardada.", X, 1180, 40, "Regular", SUAVE, av)
        c.texto("Nadie cobra sin que toquen.", X, 1235, 40, "Regular", SUAVE, out3(p(t, 4.8, 5.3)))

    def efectos(self, s):
        s.tic(2.05, .4, 1200)
        s.golpe(2.5, .8)
        s.campana(2.6, .25)


# 09 ─────────────────────────────────────────────────────────────────────────
class LinkEsTuyo(Base):
    nombre, beneficio = "link-es-tuyo", "Tu link es tuyo. Para siempre."

    def escena(self, c, t):
        barra_url(c, 130, 330, 820, "veme.la/tu-nombre", t, .3, out3(p(t, .1, .4)))
        frases = [("Es tuyo.", 1.8), ("Para siempre.", 2.8), ("Se hereda.", 3.8), ("Si lo vendes,", 4.8), ("lo vendes tú.", 5.3)]
        for i, (f, t0) in enumerate(frases):
            palabras(c, [f], t, t0, X, 620 + i * 125, 96)
        candado(c, W0 - 190, 670, 40, out3(p(t, 1.8, 2.2)), 0, BLANCO)

    def efectos(self, s):
        for k in range(17):
            s.tecla(.4 + k / 16)
        for t0 in (1.8, 2.8, 3.8, 4.8):
            s.golpe(t0, .55)


# 10 ─────────────────────────────────────────────────────────────────────────
class Bitacora(Base):
    nombre, beneficio = "bitacora", "Ves quién entra, en el momento."

    def escena(self, c, t):
        titulo(c, t, .3, ["Ves quién entra,", "en el momento."], y=230, tam=86)
        b = out5(p(t, 1.0, 1.8))
        telefono(c, W0 / 2, 900 + 60 * (1 - b), 400, "bitacora", 0, 1.0, b,
                 borrar=((195, 372, 185, 84),))
        for k in range(3):
            aviso(c, 140, 640 + k * 130, 800, "Entró a tu sala", "hace un momento", t, 2.6 + k * .9, 1, icono="vivo")

    def efectos(self, s):
        s.soplo(.95, .7, .2)
        for k in range(3):
            s.pop(2.6 + k * .9, .3, 880)


# 11 ─────────────────────────────────────────────────────────────────────────
class NoSeguidores(Base):
    nombre, beneficio = "no-seguidores", "No necesitas seguidores. Necesitas un link."

    def escena(self, c, t):
        titulo(c, t, .3, ["No necesitas seguidores.", "Necesitas un link."], y=250, tam=76)
        a = out3(p(t, 1.6, 2.0))
        c.rect(X, 560, 430, 360, 36, TARJETA, a, borde=BORDE)
        c.rect(W0 - X - 430, 560, 430, 360, 36, TARJETA, a, borde=BORDE)
        c.texto("Seguidores", X + 40, 640, 36, "Bold", GRIS, a)
        c.texto("0", X + 40, 840, 180, "ExtraBold", (90, 90, 90), a)
        c.texto("Adentro", W0 - X - 390, 640, 36, "Bold", GRIS, a)
        n = int(18 * out3(p(t, 2.4, 5.2)))
        c.texto(str(n), W0 - X - 390, 840, 180, "ExtraBold", BLANCO, a)
        punto_vivo(c, W0 - X - 60, 620, 16, t, a, ondas=False)
        av = out3(p(t, 5.4, 5.9))
        c.texto("Lo mandas por WhatsApp", X, 1100, 42, "Regular", SUAVE, av)
        c.texto("y entran desde ahí.", X, 1155, 42, "Regular", SUAVE, av)

    def efectos(self, s):
        for k in range(18):
            s.tic(2.4 + 2.8 * (1 - (1 - (k + 1) / 18) ** (1 / 3)), .2, 2000 + k * 40)


# 12 ─────────────────────────────────────────────────────────────────────────
class WhatsApp(Base):
    nombre, beneficio = "whatsapp", "Lo mandas por WhatsApp. Entran desde ahí."
    WA = (37, 211, 102)

    def escena(self, c, t):
        titulo(c, t, .3, ["Lo mandas por WhatsApp.", "Entran desde ahí."], y=230, tam=76)
        a = out5(p(t, 1.4, 2.0))
        # globo de chat con la tarjeta del link
        x, y, w, h = 200, 520 + 40 * (1 - a), 680, 430
        c.rect(x, y, w, h, 34, (32, 44, 36), a)
        c.rect(x + 20, y + 20, w - 40, 250, 24, (20, 20, 20), a)
        punto_vivo(c, x + 100, y + 145, 40, t, a, ondas=False, luz=False)
        c.texto("Está EN VIVO", x + 170, y + 130, 40, "ExtraBold", BLANCO, a)
        c.texto("veme.la/tu-nombre", x + 170, y + 180, 32, "Regular", GRIS, a)
        c.texto("Entra a mi sala", x + 34, y + 330, 38, "Regular", BLANCO, a)
        c.texto("8:01 p. m.", x + w - 34, y + 395, 26, "Regular", (140, 190, 160), a, "der")
        toque(c, x + w / 2, y + 150, t, 3.2)
        b = out5(p(t, 3.5, 4.1))
        if b > 0:
            c.rect(0, 0, W0, H0, 0, NEGRO, b * .9)
            punto_vivo(c, W0 / 2, 720, 90, t, b)
            c.texto("Adentro.", W0 / 2, 930, 100, "ExtraBold", BLANCO, b, "centro")
            c.texto("Sin descargar nada.", W0 / 2, 1010, 42, "Regular", SUAVE, out3(p(t, 4.4, 4.9)), "centro")

    def efectos(self, s):
        s.pop(1.4, .3, 1046)
        s.tic(3.2, .35, 1400)
        s.golpe(3.5, .75)


# 13 ─────────────────────────────────────────────────────────────────────────
class ClaseDeHoy(Base):
    nombre, beneficio = "clase-de-hoy", "No es una clase grabada. Es la de hoy."

    def escena(self, c, t):
        titulo(c, t, .3, ["No es una clase grabada.", "Es la de hoy."], y=250, tam=76)
        a = out5(p(t, 1.4, 2.0))
        x, y, w, h = 240, 560, 600, 480
        c.rect(x, y, w, h, 40, TARJETA, a, borde=BORDE)
        c.rect(x, y, w, 120, 40, ROJO, a)
        c.rect(x, y + 80, w, 40, 0, ROJO, a)
        c.texto("HOY", x + w / 2, y + 85, 54, "ExtraBold", BLANCO, a, "centro")
        e1 = 1 - p(t, 3.0, 3.3)
        e2 = entra_sale(t, 3.3, 5.0, .3, .3)
        e3 = out3(p(t, 5.0, 5.4))
        c.texto("8:00 p. m.", x + w / 2, y + 320, 96, "ExtraBold", BLANCO, a * e1, "centro")
        if e2 > 0:
            pastilla_vivo(c, x + w / 2, y + 290, t, e2, tam=46)
        if e3 > 0:
            c.texto("Terminó.", x + w / 2, y + 300, 84, "ExtraBold", BLANCO, e3, "centro")
            c.texto("No hay repetición.", x + w / 2, y + 380, 38, "Regular", GRIS, e3, "centro")
        av = out3(p(t, 5.8, 6.3))
        c.texto("Quien llegó, la vivió.", X, 1180, 44, "Bold", BLANCO, av)

    def efectos(self, s):
        s.golpe(3.3, .8)
        s.soplo(4.9, .5, .2, sube=False)
        s.tic(5.0, .3, 600)


# 14 ─────────────────────────────────────────────────────────────────────────
class Manifiesto(Base):
    nombre, beneficio = "manifiesto", "Tu conocimiento vale dinero, no aplausos."

    def escena(self, c, t):
        b = out5(p(t, .2, 1.0))
        y0 = 40 * inout3(p(t, 1.2, 5.5))
        telefono(c, W0 / 2, 700, 420, "manifiesto", y0, 1.0, b * (1 - .65 * p(t, 2.8, 3.3)), borrar=((0, 380, 390, 470),))
        if t > 2.8:
            c.rect(0, 0, W0, H0, 0, NEGRO, .55 * out3(p(t, 2.8, 3.3)))
            titulo(c, t, 3.0, ["Tu conocimiento", "vale dinero,", "no aplausos."], y=560, tam=100, resaltar={"dinero": BLANCO})

    def efectos(self, s):
        s.soplo(.15, .8, .18)
        s.golpe(3.0, .75)


# 15 ─────────────────────────────────────────────────────────────────────────
class Materiales(Base):
    nombre, beneficio = "materiales", "Tus diseños para compartir ya están hechos."

    def escena(self, c, t):
        titulo(c, t, .3, ["Tus diseños para", "compartir, ya hechos."], y=230, tam=80)
        b = out5(p(t, 1.0, 1.8))
        y0 = .2 * inout3(p(t, 2.2, 6.2))
        telefono(c, W0 / 2, 880 + 60 * (1 - b), 400, "materiales", y0 * 200, 1.0, b)
        av = out3(p(t, 4.2, 4.7))
        c.rect(0, 1220, W0, 130, 0, NEGRO, av * .7)
        c.texto("Con tu nombre, tu link y tu QR.", W0 / 2, 1290, 42, "Bold", BLANCO, av, "centro")

    def efectos(self, s):
        s.soplo(.95, .8, .2)
        s.pop(4.2, .25, 784)


# 16 ─────────────────────────────────────────────────────────────────────────
class LikesNoPagan(Base):
    nombre, beneficio = "likes-no-pagan", "Los likes no se cobran. Tu hora, sí."

    def escena(self, c, t):
        # corazones que suben y se apagan
        for k in range(26):
            t0 = .2 + k * .11
            f = p(t, t0, t0 + 2.2)
            if 0 < f < 1:
                x = 160 + (k * 137) % 760 + 30 * math.sin(f * 6 + k)
                y = 1250 - f * 900
                a = (1 - f) * (1 - p(t, 3.0, 3.4))
                corazon(c, x, y, 26 + (k % 3) * 7, (235, 235, 235), a)
        palabras(c, ["Los likes", "no se cobran."], t, .4, X, 300, 104, a=1 - p(t, 3.2, 3.5))
        if t > 3.4:
            palabras(c, ["Tu hora,", "sí."], t, 3.5, X, 420, 150, resaltar={"sí": ROJO})
            for k in range(3):
                aviso(c, X, 760 + k * 140, W0 - X * 2, "Entró alguien a tu sala", "pagó su hora", t, 4.6 + k * .4, 1, icono="ok")

    def efectos(self, s):
        for k in range(26):
            s.tic(.2 + k * .11, .07, 2600 + (k % 5) * 200)
        s.golpe(3.5, .85)
        for k in range(3):
            s.caja(4.6 + k * .4, .25)


# 17 ─────────────────────────────────────────────────────────────────────────
class CuantosAdentro(Base):
    nombre, beneficio = "cuantos-adentro", "Mientras transmites, ves cuántos van entrando."

    def escena(self, c, t):
        pastilla_vivo(c, W0 / 2, 330, t, out3(p(t, .3, .7)), tam=44)
        n = int(24 * out3(p(t, 1.0, 5.0)))
        c.texto(str(n), W0 / 2, 760, 340, "ExtraBold", BLANCO, out3(p(t, .8, 1.2)), "centro")
        c.texto("personas adentro", W0 / 2, 860, 50, "Bold", GRIS, out3(p(t, .8, 1.2)), "centro")
        for k in range(min(n, 24)):
            cx = 160 + (k % 12) * 69
            cy = 980 + (k // 12) * 75
            c.circulo(cx, cy, 26, (70, 70, 70), 1)
        av = out3(p(t, 5.3, 5.8))
        c.texto("Cada una entró pagando su hora.", W0 / 2, 1250, 42, "Regular", SUAVE, av, "centro")

    def efectos(self, s):
        for k in range(24):
            s.tic(1.0 + 4 * (1 - (1 - (k + 1) / 24) ** (1 / 3)), .18, 1800 + k * 30)


# 18 ─────────────────────────────────────────────────────────────────────────
class CamaraOPantalla(Base):
    nombre, beneficio = "camara-o-pantalla", "Con tu cámara o tu pantalla."

    def escena(self, c, t):
        titulo(c, t, .3, ["Con tu cámara", "o tu pantalla."], y=250, tam=100)
        k = int(max(0, t - 1.5) / 1.4) % 2
        f = out5(p((t - 1.5) % 1.4, 0, .4)) if t > 1.5 else 0
        a = out3(p(t, 1.2, 1.6))
        cx, cy = W0 / 2, 780
        if k == 0:  # cámara
            c.rect(cx - 220, cy - 140, 340, 280, 40, BLANCO, a * f)
            c.rect(cx + 130, cy - 90, 120, 180, 20, BLANCO, a * f)
            c.circulo(cx - 50, cy, 80, NEGRO, a * f)
            c.circulo(cx - 50, cy, 46, (60, 60, 60), a * f)
        else:  # pantalla
            c.rect(cx - 280, cy - 180, 560, 340, 24, BLANCO, a * f)
            c.rect(cx - 250, cy - 150, 500, 280, 10, NEGRO, a * f)
            c.rect(cx - 60, cy + 160, 120, 60, 0, BLANCO, a * f)
            c.rect(cx - 160, cy + 215, 320, 20, 10, BLANCO, a * f)
            for j in range(3):
                c.rect(cx - 210, cy - 110 + j * 70, 300 - j * 60, 30, 15, (80, 80, 80), a * f)
        av = out3(p(t, 4.6, 5.1))
        c.texto("Das tu clase, enseñas tu pantalla", X, 1170, 40, "Regular", SUAVE, av)
        c.texto("o tocas tu guitarra. Desde el navegador.", X, 1225, 40, "Regular", SUAVE, av)

    def efectos(self, s):
        for k in range(4):
            s.soplo(1.45 + k * 1.4, .35, .16)


# 19 ─────────────────────────────────────────────────────────────────────────
class Privada(Base):
    nombre, beneficio = "privada", "Tu sala es privada: entra quien tiene tu link."

    def escena(self, c, t):
        a = out3(p(t, .2, .6))
        ab = out5(p(t, 2.2, 2.7))
        candado(c, W0 / 2, 620, 120, a, ab, BLANCO)
        titulo(c, t, 1.0, ["Tu sala es privada."], y=950, tam=92)
        av = out3(p(t, 3.0, 3.5))
        c.texto("Solo entra quien tiene tu link.", X, 1060, 44, "Bold", SUAVE, av)
        c.texto("Y a quien bloqueas, no vuelve.", X, 1120, 44, "Bold", SUAVE, out3(p(t, 4.0, 4.5)))

    def efectos(self, s):
        s.tic(2.2, .35, 500)
        s.tic(2.3, .3, 900)


# 20 ─────────────────────────────────────────────────────────────────────────
class Recibo(Base):
    nombre, beneficio = "recibo", "Cada peso, con recibo."

    def escena(self, c, t):
        titulo(c, t, .3, ["Cada peso,", "con recibo."], y=250, tam=104)
        f = out3(p(t, 1.4, 3.4))
        x, w = 270, 540
        h = 560 * f
        c.rect(x - 30, 520, w + 60, 26, 13, (60, 60, 60), out3(p(t, 1.0, 1.3)))
        c.rect(x, 533, w, h, 6, (245, 245, 245), 1)
        lineas = [("RECIBO", "ExtraBold", 40, (20, 20, 20)), ("Entrada a tu sala", "Bold", 34, (40, 40, 40)),
                  ("veme.la/tu-nombre", "Regular", 30, (90, 90, 90)), ("Pagado", "ExtraBold", 40, (20, 140, 60)),
                  ("Te llega por correo", "Regular", 28, (110, 110, 110))]
        for i, (txt, peso, tam, rgb) in enumerate(lineas):
            yy = 533 + 90 + i * 95
            if yy < 533 + h - 20:
                c.texto(txt, W0 / 2, yy, tam, peso, rgb, 1, "centro")
        av = out3(p(t, 4.2, 4.7))
        c.texto("Para ti y para quien paga.", W0 / 2, 1215, 42, "Regular", SUAVE, av, "centro")

    def efectos(self, s):
        for k in range(20):
            s.tecla(1.4 + k * .1, .08)
        s.pop(3.5, .3, 1175)


# 21 ─────────────────────────────────────────────────────────────────────────
class TuHoraVale(Base):
    nombre, beneficio = "tu-hora-vale", "Tú pones el precio de tu hora."

    def escena(self, c, t):
        cx, cy, r = W0 / 2, 700, 230
        a = out3(p(t, .2, .6))
        c.circulo(cx, cy, r, None, a, borde=BLANCO, grosor=10)
        for k in range(12):
            ang = k / 12 * 2 * math.pi
            c.circulo(cx + math.sin(ang) * r * .82, cy - math.cos(ang) * r * .82, 8, BLANCO, a)
        ang = t * 2 * math.pi / 3
        c.linea(cx, cy, cx + math.sin(ang) * r * .7, cy - math.cos(ang) * r * .7, ROJO, 10, a)
        c.linea(cx, cy, cx + math.sin(ang / 12) * r * .45, cy - math.cos(ang / 12) * r * .45, BLANCO, 14, a)
        c.circulo(cx, cy, 16, BLANCO, a)
        titulo(c, t, 1.2, ["Tu hora vale."], y=1080, tam=104)
        av = out3(p(t, 2.8, 3.3))
        c.texto("Tú pones su precio.", X, 1170, 46, "Bold", SUAVE, av)
        c.texto("Quien quiera vivirla, entra pagando.", X, 1230, 40, "Regular", GRIS, out3(p(t, 3.6, 4.1)))

    def efectos(self, s):
        for k in range(int(self.cierre_en * 2)):
            s.tic(k * .5, .12, 1500 if k % 2 else 1100)


# 22 ─────────────────────────────────────────────────────────────────────────
class TresTomas(Base):
    nombre, beneficio = "tres-tomas", "Link. En vivo. Cobrado."
    dur, cierre_en = 8.5, 5.9

    def escena(self, c, t):
        tomas = [("home", 0, 1.5, "Link."), ("sala-duena", 150, 1.3, "En vivo."), ("bitacora", 60, 1.3, "Cobrado.")]
        for i, (cap, y0, al, pal) in enumerate(tomas):
            t0 = .3 + i * 1.8
            if t0 <= t < t0 + 1.8:
                f = p(t, t0, t0 + 1.8)
                esc = 1.0 + .08 * f
                borrar = ((195, 372, 185, 84),) if cap == "bitacora" else ((0, 190, 390, 100),) if cap == "home" else ((0, 380, 390, 120), (0, 0, 390, 60))
                telefono(c, W0 / 2, 700, 430, cap, y0, al, out3(p(t, t0, t0 + .2)), escala=esc, borrar=borrar)
                destello = 1 - p(t, t0, t0 + .18)
                c.rect(0, 0, W0, H0, 0, BLANCO, destello * .7)
                c.rect(0, 1080, W0, 270, 0, NEGRO, .8)
                palabras(c, [pal], t, t0 + .1, W0 / 2, 1230, 130, ancla="centro", resaltar={"vivo": ROJO})

    def efectos(self, s):
        for i in range(3):
            s.golpe(.3 + i * 1.8, .9)
            s.soplo(.15 + i * 1.8, .3, .2)


# 23 ─────────────────────────────────────────────────────────────────────────
class TuSenal(Base):
    nombre, beneficio = "tu-senal", "Sabes si tu internet aguanta antes de salir."

    def escena(self, c, t):
        titulo(c, t, .3, ["Antes de salir,", "mide tu internet."], y=250, tam=90)
        a = out3(p(t, 1.2, 1.6))
        cx, cy = W0 / 2, 860
        for k in range(5):
            h = 70 + k * 70
            lleno = p(t, 1.6 + k * .35, 1.9 + k * .35)
            c.rect(cx - 250 + k * 110, cy + 200 - h, 80, h, 16, (50, 50, 50), a)
            c.rect(cx - 250 + k * 110, cy + 200 - h * lleno, 80, h * lleno, 16, BLANCO, a)
        e = out3(p(t, 3.6, 4.0))
        c.texto("Excelente", cx, cy + 320, 64, "ExtraBold", BLANCO, e, "centro")
        c.texto("Bajada, subida y ping, en segundos.", cx, 1280, 38, "Regular", SUAVE, out3(p(t, 4.3, 4.8)), "centro")

    def efectos(self, s):
        for k in range(5):
            s.tic(1.9 + k * .35, .25, 900 + k * 220)
        s.campana(3.6, .25)


# 24 ─────────────────────────────────────────────────────────────────────────
class SinAlgoritmo(Base):
    nombre, beneficio = "sin-algoritmo", "Sin algoritmo: te ve quien tiene tu link."
    dur, cierre_en = 10.5, 7.9

    def escena(self, c, t):
        # un feed que pasa rápido…
        a = 1 - p(t, 2.6, 3.0)
        if a > 0:
            off = (t * 900) % 300
            for k in range(7):
                y = -300 + k * 300 + off
                c.rect(240, y, 600, 260, 30, (26, 26, 26), a)
                c.rect(270, y + 30, 120, 120, 20, (50, 50, 50), a)
                c.rect(420, y + 50, 360, 26, 13, (55, 55, 55), a)
                c.rect(420, y + 100, 260, 26, 13, (45, 45, 45), a)
                corazon(c, 300, y + 214, 13, (110, 110, 110), a)
                c.texto("1.2 k", 322, y + 225, 30, "Bold", (110, 110, 110), a)
            palabras(c, ["El algoritmo decide", "quién te ve."], t, .3, X, 300, 84, a=a)
        # …y tu sala, quieta
        b = out5(p(t, 2.9, 3.6))
        if b > 0:
            titulo(c, t, 3.0, ["Sin algoritmo.", "Te ve quien tiene", "tu link."], y=330, tam=96)
            barra_url(c, 130, 820, 820, "veme.la/tu-nombre", t, 4.4, b)
            pastilla_vivo(c, W0 / 2, 1040, t, out3(p(t, 5.6, 6.0)))

    def efectos(self, s):
        for k in range(14):
            s.tic(k * .2, .06, 3000)
        s.soplo(2.6, .5, .22, sube=False)
        s.golpe(3.0, .8)
        for k in range(17):
            s.tecla(4.4 + k / 16)


# 25 ─────────────────────────────────────────────────────────────────────────
class SinRequisitos(Base):
    nombre, beneficio = "sin-requisitos", "Cobras desde tu primera sala."

    def escena(self, c, t):
        titulo(c, t, .3, ["Cobras desde", "tu primera sala."], y=250, tam=96)
        reqs = ["Miles de seguidores", "Que te aprueben", "Esperar a fin de mes"]
        for i, r in enumerate(reqs):
            y = 640 + i * 150
            a = out3(p(t, 1.3 + i * .2, 1.7 + i * .2))
            c.texto(r, X, y, 58, "Bold", color(BLANCO, (90, 90, 90), p(t, 2.6 + i * .5, 2.9 + i * .5)), a)
            tachar(c, X - 10, y - 20, X + 20 + ancho(r, "Bold", c.S(58)) / c.s, p(t, 2.6 + i * .5, 2.9 + i * .5), a, ROJO, 9)
        av = out3(p(t, 4.6, 5.1))
        c.texto("Nada de eso.", X, 1150, 64, "ExtraBold", BLANCO, av)
        c.texto("Tu parte cae a tu balance al momento.", X, 1220, 38, "Regular", SUAVE, out3(p(t, 5.2, 5.7)))

    def efectos(self, s):
        for i in range(3):
            s.soplo(2.55 + i * .5, .35, .2)
        s.golpe(4.6, .8)


TODOS = [TresPasos, NadaSeGraba, LinkTaquilla, TuDecides, LlegaCompleto, CuatroDeCinco, SinApp, UnToque, LinkEsTuyo,
         Bitacora, NoSeguidores, WhatsApp, ClaseDeHoy, Manifiesto, Materiales, LikesNoPagan, CuantosAdentro,
         CamaraOPantalla, Privada, Recibo, TuHoraVale, TresTomas, TuSenal, SinAlgoritmo, SinRequisitos]
