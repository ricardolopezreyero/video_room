// RLR · El kit: doce diseños de cada persona, con su nombre, su foto, su link y
// su código QR, dibujados en el servidor. Son los que llegan en los doce
// correos (lib/serie.ts), los que enseña la bienvenida y los que viven juntos
// en /kit/<sala>, sin tener que entrar con la cuenta.
//
// Por qué en el servidor: un correo no puede dibujar nada. Aquí se arma un SVG
// y resvg (WebAssembly) lo hace PNG; el resultado se guarda en R2 con una
// huella de todo lo que lleva, así que cambiar el nombre, el link, la foto o el
// precio hace un diseño nuevo y lo demás sale ya hecho.
//
// Habla la persona, a su gente: nunca es un anuncio de veme.la.
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import resvgWasm from "@resvg/resvg-wasm/index_bg.wasm";
import qrcode from "qrcode-generator";
import type { Env } from "../env";
import { ANCHO_700, ANCHO_800 } from "./letra-anchos";

/** Súbela al cambiar un diseño: los guardados se vuelven a hacer. */
const VERSION = "1";

export type Formato = "historia" | "post" | "correo";
/** «correo» es el mismo de «post», a la medida de un correo. */
export const FORMATOS: Record<Formato, { w: number; h: number; ancho: number }> = {
  historia: { w: 1080, h: 1920, ancho: 1080 },
  post: { w: 1080, h: 1350, ancho: 1080 },
  correo: { w: 1080, h: 1350, ancho: 720 },
};

type Estilo = "noche" | "claro" | "rojo";
export interface Pieza {
  n: number;
  nombre: string;
  ceja: string;
  /** Renglones del título, ya partidos. {precio} = lo que cobra su sala. */
  titulo: string[];
  sub: string;
  estilo: Estilo;
  /** Texto para acompañar la publicación. {link} = su link. */
  texto: string;
}

export const PIEZAS: Pieza[] = [
  { n: 1, nombre: "Ya tengo sala", ceja: "Es oficial", titulo: ["Ya tengo", "mi sala", "en vivo."], sub: "Toca «Avísame» y te llega cuando abra.", estilo: "noche", texto: "Ya tengo mi sala en vivo. Toca «Avísame» y te llega un aviso en cuanto abra: {link}" },
  { n: 2, nombre: "Esta semana", ceja: "Aparta la hora", titulo: ["Esta semana", "salgo en vivo."], sub: "Toca «Avísame» para no perdértelo.", estilo: "claro", texto: "Esta semana salgo en vivo. ¿Qué día te queda mejor? Aquí es: {link}" },
  { n: 3, nombre: "Tú eliges", ceja: "Tú eliges", titulo: ["¿Qué quieres", "que haga", "en vivo?"], sub: "Contéstame y lo armo para ti.", estilo: "rojo", texto: "¿Qué quieres que haga en vivo? Contéstame aquí y lo armo. Mi sala: {link}" },
  { n: 4, nombre: "Guarda mi link", ceja: "Un solo link", titulo: ["Guarda", "mi link."], sub: "Aquí me encuentras en vivo. No cambia.", estilo: "claro", texto: "Guarda este link, no cambia: aquí me encuentras en vivo. {link}" },
  { n: 5, nombre: "Venta en vivo", ceja: "Venta en vivo", titulo: ["Lo ves,", "preguntas", "y lo apartas."], sub: "Te lo enseño por todos lados, en vivo.", estilo: "noche", texto: "Venta en vivo: te enseño cada pieza, contesto tus dudas y la apartas ahí mismo. Entra: {link}" },
  { n: 6, nombre: "Clase en vivo", ceja: "Clase en vivo", titulo: ["Entra,", "pregunta", "y aprende."], sub: "Doy clase en vivo, desde mi sala.", estilo: "claro", texto: "Doy clase en vivo. Entra, pregunta lo que quieras y aprende conmigo: {link}" },
  { n: 7, nombre: "Resuelvo tu caso", ceja: "Uno a uno", titulo: ["Trae tu caso.", "Lo vemos", "en vivo."], sub: "Una hora contigo. Nada se graba.", estilo: "noche", texto: "Trae tu caso y lo vemos en vivo, tú y yo. Nada se graba. {link}" },
  { n: 8, nombre: "Hoy se practica", ceja: "Práctica en vivo", titulo: ["Aquí", "se aprende", "haciéndolo."], sub: "Practicamos y te corrijo en el momento.", estilo: "rojo", texto: "Práctica en vivo: lo haces, te corrijo en el momento y lo vuelves a hacer. {link}" },
  { n: 9, nombre: "Lo que sé", ceja: "En vivo", titulo: ["Lo que sé", "te puede", "servir hoy."], sub: "Una hora, en vivo, para lo que necesites.", estilo: "claro", texto: "Lo que sé te puede servir hoy. Entra y pregúntame: {link}" },
  { n: 10, nombre: "Mi hora", ceja: "Una hora en vivo conmigo", titulo: ["{precio}"], sub: "Entras, preguntas y te contesto a ti.", estilo: "noche", texto: "Una hora en vivo conmigo: {precio}. Entras, preguntas y te contesto a ti. {link}" },
  { n: 11, nombre: "Cada semana", ceja: "Cada semana", titulo: ["Mismo día,", "misma hora."], sub: "Toca «Avísame» y nos vemos adentro.", estilo: "claro", texto: "Cada semana, mismo día y misma hora, en vivo. Toca «Avísame» y nos vemos adentro: {link}" },
  { n: 12, nombre: "Te espero adentro", ceja: "Nada se graba", titulo: ["Te espero", "adentro."], sub: "Pasa en vivo, una sola vez.", estilo: "rojo", texto: "Nada se graba: pasa en vivo, una sola vez. Te espero adentro: {link}" },
];

export interface Quien {
  slug: string;
  nombre: string;
  precioCents: number;
  /** data:image/…;base64 — ya descargada; null = sin foto. */
  foto: string | null;
}

// ── Medir y escribir ─────────────────────────────────────────────────────
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
type Peso = 700 | 800;
export function anchoDe(t: string, tam: number, peso: Peso = 800, aire = 0): number {
  const tabla = peso === 800 ? ANCHO_800 : ANCHO_700;
  let w = 0;
  for (const ch of t) w += tabla[ch] ?? 620;
  return ((w / 1000) + aire * [...t].length) * tam;
}
/** El tamaño más grande (hasta `max`) con que estos renglones caben en `w`. */
const queQuepa = (renglones: string[], w: number, max: number, peso: Peso = 800, aire = 0) =>
  Math.min(max, ...renglones.map((r) => (w / anchoDe(r, 1, peso, aire)) * 0.985));
/** Corta con «…» lo que no cabe ni al tamaño mínimo. Quita lo que la letra no tiene (emojis). */
function recortar(t: string, w: number, tam: number, peso: Peso): string {
  const limpio = [...t].filter((ch) => ch in ANCHO_800).join("").replace(/\s+/g, " ").trim();
  if (anchoDe(limpio, tam, peso) <= w) return limpio;
  const letras = [...limpio];
  while (letras.length > 1 && anchoDe(letras.join("") + "…", tam, peso) > w) letras.pop();
  return letras.join("").trim() + "…";
}
const FUENTE = "Plus Jakarta Sans";
const txt = (t: string, x: number, y: number, tam: number, color: string, peso: Peso = 800, extra = "") =>
  `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" font-family="${FUENTE}" font-weight="${peso}" font-size="${tam.toFixed(1)}" fill="${color}" ${extra}>${esc(t)}</text>`;

const ROJO = "#FF3B3B", TINTA = "#0A0A0A";
interface Paleta { bg: string; fg: string; suave: string; ac: string; linea: string; tarjeta: string; tFg: string; tSuave: string }
const PALETAS: Record<Estilo, Paleta> = {
  noche: { bg: TINTA, fg: "#FFFFFF", suave: "#B4B4B4", ac: ROJO, linea: "#2A2A2A", tarjeta: "#FFFFFF", tFg: TINTA, tSuave: "#5C5C5C" },
  claro: { bg: "#F3F3F1", fg: TINTA, suave: "#55555A", ac: ROJO, linea: "#D9D9D5", tarjeta: TINTA, tFg: "#FFFFFF", tSuave: "#B4B4B4" },
  rojo: { bg: "#E3262B", fg: "#FFFFFF", suave: "#FFE1E1", ac: "#FFFFFF", linea: "#F2595D", tarjeta: "#FFFFFF", tFg: TINTA, tSuave: "#5C5C5C" },
};

/** El QR como una sola figura. `lado` incluye el margen blanco que pide el lector. */
export function qrSvg(url: string, x: number, y: number, lado: number, radio = 22): string {
  const q = qrcode(0, "M");
  q.addData(url);
  q.make();
  const n = q.getModuleCount(), margen = 3, m = lado / (n + margen * 2);
  let d = "";
  for (let f = 0; f < n; f++) for (let c = 0; c < n; c++) if (q.isDark(f, c)) d += `M${c} ${f}h1v1h-1z`;
  return `<rect x="${x}" y="${y}" width="${lado}" height="${lado}" rx="${radio}" fill="#FFFFFF"/><g transform="translate(${x + margen * m} ${y + margen * m}) scale(${m})" shape-rendering="crispEdges"><path d="${d}" fill="${TINTA}"/></g>`;
}

// ── El dibujo de cada pieza ──────────────────────────────────────────────
// Cada una trae una sola figura, hecha de trazos simples y del punto rojo de
// la marca. Se dibuja en una caja (x, y, w, h) que cambia con el formato.
type Caja = { x: number; y: number; w: number; h: number };
const DIBUJOS: Record<number, (b: Caja, P: Paleta) => string> = {
  // El punto en vivo, con sus ondas saliéndose del cuadro.
  1: (b, P) => {
    const cx = b.x + b.w * 0.8, cy = b.y + b.h * 0.5, r = b.h * 0.2;
    return [4.6, 3.4, 2.3].map((k, i) => `<circle cx="${cx}" cy="${cy}" r="${r * k}" fill="${P.ac}" fill-opacity="${[0.1, 0.18, 0.34][i]}"/>`).join("") + `<circle cx="${cx}" cy="${cy}" r="${r * 1.35}" fill="${P.ac}"/>`;
  },
  // Siete días; uno está marcado.
  2: (b, P) => {
    const g = 16, w = (b.w - g * 6) / 7, h = Math.min(b.h * 0.86, w * 2.1), y = b.y + (b.h - h) / 2;
    return ["L", "M", "M", "J", "V", "S", "D"].map((d, i) => {
      const x = b.x + i * (w + g), si = i === 3;
      return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="24" fill="${si ? P.ac : "none"}" stroke="${si ? P.ac : P.linea}" stroke-width="5"/>` +
        txt(d, x + w / 2, y + h * 0.36, w * 0.42, si ? "#FFFFFF" : P.suave, 800, 'text-anchor="middle"') +
        (si ? `<circle cx="${x + w / 2}" cy="${y + h * 0.7}" r="${w * 0.17}" fill="#FFFFFF"/>` : "");
    }).join("");
  },
  // Tres respuestas, una sobre otra.
  3: (b, P) => {
    const h = Math.min(b.h * 0.3, 128), g = (b.h - h * 3) / 2, tam = h * 0.47;
    return ([["Una clase", 0, false], ["Una venta con ofertas", 1, true], ["Resuelve mis dudas", 0, false]] as [string, number, boolean][]).map(([t, der, lleno], i) => {
      const w = anchoDe(t, tam) + h * 0.95, x = der ? b.x + b.w - w : b.x, y = b.y + i * (h + g);
      return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${h / 2}" fill="${lleno ? "#FFFFFF" : "none"}" stroke="#FFFFFF" stroke-width="5"/>` + txt(t, x + h * 0.475, y + h * 0.665, tam, lleno ? "#E3262B" : P.fg);
    }).join("");
  },
  // Una barra de direcciones con su cursor.
  4: (b, P) => {
    const h = Math.min(b.h * 0.5, 190), y = b.y + (b.h - h) / 2, r = h * 0.17;
    return `<rect x="${b.x}" y="${y}" width="${b.w}" height="${h}" rx="${h / 2}" fill="#FFFFFF" stroke="${P.fg}" stroke-width="6"/><circle cx="${b.x + h * 0.55}" cy="${y + h / 2}" r="${r * 1.75}" fill="${P.ac}" fill-opacity=".22"/><circle cx="${b.x + h * 0.55}" cy="${y + h / 2}" r="${r}" fill="${P.ac}"/>` +
      `{{LINK:${b.x + h}:${y + h * 0.635}:${h * 0.4}:${b.w - h * 1.55}}}`;
  },
  // Una etiqueta colgada.
  5: (b, P) => {
    const h = b.h * 0.72, w = Math.min(b.w * 0.8, h * 2.1), x = b.x + b.w - w, y = b.y + (b.h - h) / 2, c = h / 2;
    return `<g transform="rotate(-7 ${x + w / 2} ${y + c})"><path d="M${x + c * 0.8} ${y}H${x + w - 28}a28 28 0 0 1 28 28V${y + h - 28}a28 28 0 0 1 -28 28H${x + c * 0.8}L${x} ${y + c}Z" fill="${P.ac}"/><circle cx="${x + c * 0.86}" cy="${y + c}" r="${h * 0.085}" fill="${P.bg}"/>` +
      txt("APARTADO", x + c * 1.35, y + c + h * 0.105, queQuepa(["APARTADO"], w - c * 1.75, h * 0.32), "#FFFFFF") + `</g>`;
  },
  // Un pizarrón con el botón de reproducir.
  6: (b, P) => {
    const w = Math.min(b.w, b.h * 1.95), h = b.h * 0.88, x = b.x + (b.w - w), y = b.y + (b.h - h) / 2, t = h * 0.17;
    return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="34" fill="${P.fg}"/>` +
      [0.5, 0.36, 0.43].map((k, i) => `<rect x="${x + w * 0.08}" y="${y + h * (0.24 + i * 0.2)}" width="${w * k}" height="${h * 0.075}" rx="${h * 0.0375}" fill="#FFFFFF" fill-opacity="${i ? 0.35 : 1}"/>`).join("") +
      `<circle cx="${x + w * 0.79}" cy="${y + h / 2}" r="${t * 1.45}" fill="${P.ac}"/><path d="M${x + w * 0.79 - t * 0.42} ${y + h / 2 - t * 0.68}l${t * 1.15} ${t * 0.68}l${-t * 1.15} ${t * 0.68}z" fill="#FFFFFF"/>`;
  },
  // Dos personas frente a frente.
  7: (b, P) => {
    const r = Math.min(b.h * 0.46, b.w * 0.27), cy = b.y + b.h / 2, x1 = b.x + b.w / 2 - r * 0.72, x2 = b.x + b.w / 2 + r * 0.72;
    return `<circle cx="${x1}" cy="${cy}" r="${r}" fill="#FFFFFF"/><circle cx="${x2}" cy="${cy}" r="${r}" fill="${P.ac}"/><path d="M${b.x + b.w / 2} ${cy - r * 0.694}A${r} ${r} 0 0 1 ${b.x + b.w / 2} ${cy + r * 0.694}A${r} ${r} 0 0 1 ${b.x + b.w / 2} ${cy - r * 0.694}Z" fill="${P.bg}"/>` +
      txt("TÚ", x1 - r * 0.36, cy + r * 0.12, r * 0.34, TINTA, 800, 'text-anchor="middle"') + txt("YO", x2 + r * 0.36, cy + r * 0.12, r * 0.34, "#FFFFFF", 800, 'text-anchor="middle"');
  },
  // Intento, intento, bien.
  8: (b) => {
    const r = Math.min(b.h * 0.34, b.w * 0.145), cy = b.y + b.h / 2, paso = (b.w - r * 2) / 2;
    const c = (i: number) => b.x + r + i * paso;
    return `<path d="M${c(0) + r + 18} ${cy}H${c(1) - r - 18}M${c(1) + r + 18} ${cy}H${c(2) - r - 18}" stroke="#FFFFFF" stroke-width="9" stroke-linecap="round" stroke-dasharray="1 24"/>` +
      [0, 1].map((i) => `<circle cx="${c(i)}" cy="${cy}" r="${r}" fill="none" stroke="#FFFFFF" stroke-width="7"/>` + txt(String(i + 1), c(i), cy + r * 0.29, r * 0.82, "#FFFFFF", 800, 'text-anchor="middle"')).join("") +
      `<circle cx="${c(2)}" cy="${cy}" r="${r * 1.12}" fill="#FFFFFF"/><path d="M${c(2) - r * 0.46} ${cy + r * 0.04}l${r * 0.34} ${r * 0.36}l${r * 0.62} ${-r * 0.72}" fill="none" stroke="#E3262B" stroke-width="${r * 0.2}" stroke-linecap="round" stroke-linejoin="round"/>`;
  },
  // La hora completa: un cronómetro en 60.
  9: (b, P) => {
    const r = b.h * 0.47, cx = b.x + b.w - r - 6, cy = b.y + b.h / 2;
    const rayas = Array.from({ length: 12 }, (_, i) => { const a = (i * Math.PI) / 6, x = Math.sin(a), y = -Math.cos(a); return `M${cx + x * r * 0.84} ${cy + y * r * 0.84}L${cx + x * r * 0.94} ${cy + y * r * 0.94}`; }).join("");
    return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${P.ac}"/><path d="${rayas}" stroke="#FFFFFF" stroke-width="${r * 0.035}" stroke-linecap="round"/>` +
      txt("60", cx, cy + r * 0.17, r * 0.78, "#FFFFFF", 800, 'text-anchor="middle"') + txt("minutos", cx, cy + r * 0.46, r * 0.22, "#FFFFFF", 700, 'text-anchor="middle"');
  },
  // Un boleto.
  10: (b, P) => {
    const h = b.h * 0.8, w = b.w, x = b.x, y = b.y + (b.h - h) / 2, m = h * 0.13, corte = x + w * 0.68;
    return `<path d="M${x + 30} ${y}H${corte - m}A${m} ${m} 0 0 0 ${corte + m} ${y}H${x + w - 30}a30 30 0 0 1 30 30V${y + h - 30}a30 30 0 0 1 -30 30H${corte + m}A${m} ${m} 0 0 0 ${corte - m} ${y + h}H${x + 30}a30 30 0 0 1 -30 -30V${y + 30}a30 30 0 0 1 30 -30Z" fill="${P.ac}"/><path d="M${corte} ${y + m * 1.8}V${y + h - m * 1.6}" stroke="${P.bg}" stroke-width="6" stroke-dasharray="4 18" stroke-linecap="round"/>` +
      txt("ENTRADA", x + w * 0.06, y + h * 0.47, queQuepa(["ENTRADA"], w * 0.52, h * 0.3), "#FFFFFF") + txt("60 minutos en vivo", x + w * 0.06, y + h * 0.73, h * 0.13, "#FFE1E1", 700) +
      txt("1", x + w * 0.84, y + h * 0.68, h * 0.54, "#FFFFFF", 800, 'text-anchor="middle"');
  },
  // Cuatro semanas; siempre el mismo día.
  11: (b, P) => {
    const cols = 7, filas = 4, paso = Math.min(b.w / cols, b.h / filas), r = paso * 0.3, x0 = b.x + (b.w - paso * cols) / 2 + paso / 2, y0 = b.y + (b.h - paso * filas) / 2 + paso / 2;
    let s = "";
    for (let f = 0; f < filas; f++) for (let c = 0; c < cols; c++) s += `<circle cx="${x0 + c * paso}" cy="${y0 + f * paso}" r="${c === 3 ? r * 1.28 : r}" fill="${c === 3 ? P.ac : P.linea}"/>`;
    return s;
  },
  // Una puerta entreabierta con luz.
  12: (b, P) => {
    const h = b.h * 0.96, w = h * 0.62, x = b.x + b.w - w * 1.75, y = b.y + b.h - h;
    return `<path d="M${x} ${y + h}L${x - w * 1.5} ${y + h}L${x} ${y + h * 0.35}Z" fill="#FFFFFF" fill-opacity=".16"/><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" fill="#FFFFFF"/><path d="M${x + w} ${y}l${w * 0.58} ${h * 0.09}V${y + h}H${x + w}Z" fill="${TINTA}"/><circle cx="${x + w * 1.13}" cy="${y + h * 0.55}" r="${h * 0.026}" fill="${P.fg}"/>`;
  },
};

/** El link con que cada diseño entra: dice de qué diseño vino la persona. */
export const linkDeKit = (slug: string, n: number) => `https://veme.la/${slug}?de=kit-${n}`;
export const precioTexto = (cents: number) => `$${Math.round(cents / 100).toLocaleString("en-US")} MXN`;

export function svgDePieza(p: Pieza, formato: Formato, q: Quien): string {
  const { w: W, h: H, ancho } = FORMATOS[formato];
  const P = PALETAS[p.estilo], alta = formato === "historia", M = 84, util = W - M * 2;
  const precio = precioTexto(q.precioCents);
  // En historias se deja libre arriba y abajo: ahí van los botones de cada red.
  const arriba = alta ? 200 : 84, abajo = alta ? 250 : 84;

  // Marca, arriba.
  let s = `<circle cx="${M + 22}" cy="${arriba + 22}" r="22" fill="${P.ac}" fill-opacity=".2"/><circle cx="${M + 22}" cy="${arriba + 22}" r="15" fill="${P.ac}" fill-opacity=".4"/><circle cx="${M + 22}" cy="${arriba + 22}" r="9.5" fill="${P.ac}"/>` + txt("veme.la", M + 60, arriba + 34, 36, P.fg);
  // Ceja, a la derecha de la marca.
  const ceja = p.ceja.toUpperCase(), tc = 25, wc = anchoDe(ceja, tc, 800, 0.05) + 46;
  s += `<rect x="${W - M - wc}" y="${arriba - 6}" width="${wc}" height="56" rx="28" fill="none" stroke="${P.fg}" stroke-opacity=".35" stroke-width="3"/>` + txt(ceja, W - M - wc + 23, arriba + 31, tc, P.fg, 800, 'letter-spacing="1.25"');

  // Título.
  const titulo = p.titulo.map((t) => t.replace("{precio}", precio));
  const tam = queQuepa(titulo, util, alta ? (titulo.length > 2 ? 160 : 176) : titulo.length > 2 ? 142 : 160, 800, -0.03);
  const il = tam * 1.03;
  let y = arriba + (alta ? 150 : 104) + tam * 0.78;
  titulo.forEach((t, i) => { s += txt(t, M - tam * 0.03, y + i * il, tam, P.fg, 800, `letter-spacing="${(-tam * 0.03).toFixed(2)}"`); });
  y += il * (titulo.length - 1);
  const ts = Math.min(alta ? 46 : 40, queQuepa([p.sub], util, 99, 700));
  y += ts + (alta ? 46 : 34);
  s += txt(p.sub, M, y, ts, P.suave, 700);

  // Tarjeta con el QR, el nombre y el link.
  const hT = alta ? 330 : 276, yT = H - abajo - hT, qr = hT - 48;
  s += `<rect x="${M - 24}" y="${yT}" width="${util + 48}" height="${hT}" rx="44" fill="${P.tarjeta}"/>` + qrSvg(linkDeKit(q.slug, p.n), M, yT + 24, qr);
  const xD = M + qr + 36, wD = W - M - xD, f = alta ? 84 : 72, yN = yT + hT * 0.3;
  let xN = xD;
  if (q.foto) {
    s += `<clipPath id="cara"><circle cx="${xD + f / 2}" cy="${yN}" r="${f / 2}"/></clipPath><image href="${q.foto}" x="${xD}" y="${yN - f / 2}" width="${f}" height="${f}" preserveAspectRatio="xMidYMid slice" clip-path="url(#cara)"/><circle cx="${xD + f / 2}" cy="${yN}" r="${f / 2 - 1.5}" fill="none" stroke="${P.tFg}" stroke-opacity=".28" stroke-width="3"/>`;
    xN += f + 20;
  }
  const tn = Math.max(26, Math.min(alta ? 40 : 36, queQuepa([q.nombre || " "], W - M - xN, 99, 700)));
  s += txt(recortar(q.nombre, W - M - xN, tn, 700), xN, yN + tn * 0.35, tn, P.tFg, 700);
  const link = `veme.la/${q.slug}`, tl = queQuepa([link], wD, alta ? 80 : 68, 800, -0.02);
  s += txt(link, xD, yT + hT * 0.655, tl, P.tFg, 800, `letter-spacing="${(-tl * 0.02).toFixed(2)}"`);
  s += txt("Escanea o escribe el link", xD, yT + hT * 0.855, alta ? 31 : 28, P.tSuave, 700);

  // El dibujo ocupa lo que queda en medio.
  const y0 = y + (alta ? 80 : 46), caja = { x: M, y: y0, w: util, h: yT - (alta ? 80 : 46) - y0 };
  if (alta && caja.h > 560) { caja.y += (caja.h - 560) / 2; caja.h = 560; }
  const dibujo = DIBUJOS[p.n](caja, P).replace(/\{\{LINK:([\d.]+):([\d.]+):([\d.]+):([\d.]+)\}\}/, (_, x, yy, t, w) => txt(link, +x, +yy, queQuepa([link], +w, +t), TINTA));
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${ancho}" height="${Math.round((ancho * H) / W)}" viewBox="0 0 ${W} ${H}"><rect width="${W}" height="${H}" fill="${P.bg}"/>${dibujo}${s}</svg>`;
}

/** Solo el código QR de la sala, para imprimir o pegar donde sea. */
export const svgDelQr = (slug: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="1200" viewBox="0 0 1200 1200">${qrSvg(`https://veme.la/${slug}?de=qr`, 0, 0, 1200, 0)}</svg>`;

// ── De SVG a PNG ─────────────────────────────────────────────────────────
let listo: Promise<void> | null = null;
let letras: Uint8Array[] | null = null;
async function preparar(env: Env): Promise<Uint8Array[]> {
  // Si falla, el siguiente intento empieza de cero en vez de quedarse roto.
  listo ??= initWasm(resvgWasm).catch((err) => { listo = null; throw err; });
  letras ??= await Promise.all(["ExtraBold", "Bold"].map(async (p) => {
    const r = await env.ASSETS.fetch(new Request(`https://veme.la/fonts/PlusJakartaSans-${p}.ttf`));
    if (!r.ok) throw new Error(`letra ${p}: ${r.status}`);
    return new Uint8Array(await r.arrayBuffer());
  }));
  await listo;
  return letras;
}
export async function aPng(env: Env, svg: string): Promise<Uint8Array> {
  const fontBuffers = await preparar(env);
  const r = new Resvg(svg, { font: { fontBuffers, defaultFontFamily: FUENTE } });
  try {
    const img = r.render();
    try { return img.asPng(); } finally { img.free(); }
  } finally { r.free(); }
}

const aBase64 = (b: Uint8Array) => { let s = ""; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return btoa(s); };
/** La foto desde nuestra copia en R2. Sin copia (o en un formato raro), el diseño sale sin foto. */
async function fotoDe(env: Env, avatar: string | null): Promise<string | null> {
  const m = (avatar || "").match(/\/foto-perfil\/([a-z0-9_]+)\/([0-9a-f]{12}\.jpg)$/);
  if (!m || !env.MEDIOS) return null;
  const obj = await env.MEDIOS.get(`avatares/${m[1]}/${m[2]}`);
  if (!obj || obj.size > 1_500_000) return null;
  const b = new Uint8Array(await obj.arrayBuffer());
  const tipo = b[0] === 0xff && b[1] === 0xd8 ? "image/jpeg" : b[0] === 0x89 && b[1] === 0x50 ? "image/png" : null;
  return tipo ? `data:${tipo};base64,${aBase64(b)}` : null;
}

export interface SalaDeKit { id: string; slug: string; nombre: string; avatar: string | null; precioCents: number }
/** La sala por su link; también por uno anterior, para que los correos viejos sigan sirviendo. */
export async function salaDeKit(env: Env, slug: string): Promise<SalaDeKit | null> {
  const r = await env.DB.prepare(
    `SELECT r.id, r.slug, u.name AS nombre, u.avatar_url AS avatar, r.price_cents AS precio FROM rooms r JOIN users u ON u.id = r.owner_id
      WHERE r.id = COALESCE((SELECT id FROM rooms WHERE slug = ?1), (SELECT room_id FROM slug_aliases WHERE slug = ?1))`
  ).bind(slug.toLowerCase()).first<{ id: string; slug: string; nombre: string; avatar: string | null; precio: number | null }>();
  return r ? { id: r.id, slug: r.slug, nombre: r.nombre, avatar: r.avatar, precioCents: r.precio || 2000 } : null;
}

/** El PNG de una pieza: de R2 si ya se hizo; si no, se dibuja y se guarda. */
export async function imagenDeKit(env: Env, sala: SalaDeKit, n: number | "qr", formato: Formato, despues: (p: Promise<unknown>) => void): Promise<Uint8Array | ReadableStream> {
  const firma = n === "qr" ? [VERSION, sala.slug] : [VERSION, sala.slug, sala.nombre, sala.avatar, sala.precioCents];
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(firma))));
  const huella = Array.from(h.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
  const llave = `kit/${sala.id}/${huella}/${n}-${formato}.png`;
  const hecha = env.MEDIOS ? await env.MEDIOS.get(llave) : null;
  if (hecha) return hecha.body;
  const foto = n === "qr" ? null : await fotoDe(env, sala.avatar);
  const quien = { slug: sala.slug, nombre: sala.nombre, precioCents: sala.precioCents, foto };
  let png: Uint8Array;
  if (n === "qr") png = await aPng(env, svgDelQr(sala.slug));
  else {
    const pieza = PIEZAS[n - 1];
    png = await aPng(env, svgDePieza(pieza, formato, quien)).catch((err) => {
      if (!foto) throw err;
      console.error("kit con foto", err); // una foto que no se pudo leer no deja a nadie sin diseño
      return aPng(env, svgDePieza(pieza, formato, { ...quien, foto: null }));
    });
  }
  if (env.MEDIOS) despues(env.MEDIOS.put(llave, png, { httpMetadata: { contentType: "image/png" } }).catch((err) => console.error("kit en R2", err)));
  return png;
}
