// RLR · Los colores de cada quien.
//
// veme.la es blanco y negro por omisión: el servicio pasa desapercibido para
// que la persona brille. Cada quien puede escoger dos colores —letra y fondo—
// y con eso se pinta su monedero y su sala (lo que ve su público). Todo lo
// demás (bordes, tonos suaves) sale de esos dos con color-mix en el CSS.
// Se guarda como JSON {letra, fondo} en users.tema; NULL = blanco y negro.

export type Tema = { letra: string; fondo: string };
export const TEMA_CASA: Tema = { letra: "#0a0a0a", fondo: "#ffffff" };

const HEX = /^#[0-9a-f]{6}$/;

export function limpiarHex(v: unknown): string | null {
  const s = String(v ?? "").trim().toLowerCase();
  if (HEX.test(s)) return s;
  const corto = s.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/);
  return corto ? `#${corto[1]}${corto[1]}${corto[2]}${corto[2]}${corto[3]}${corto[3]}` : null;
}

export function leerTema(raw: string | null | undefined): Tema | null {
  if (!raw) return null;
  try {
    const t = JSON.parse(raw) as Partial<Tema>;
    const letra = limpiarHex(t.letra), fondo = limpiarHex(t.fondo);
    return letra && fondo ? { letra, fondo } : null;
  } catch {
    return null;
  }
}

/** Luminancia relativa WCAG. */
function luz(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

export function contraste(a: string, b: string): number {
  const [x, y] = [luz(a), luz(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
}

/** Mínimo para que se pueda leer (WCAG AA en texto grande). */
export const CONTRASTE_MINIMO = 3;

/** El <style> que pinta la sala o la página con los colores de la persona. */
export function estiloTema(t: Tema | null): string {
  if (!t) return "";
  return `<style id="tema-propio">:root{--tinta:${t.letra};--lienzo:${t.fondo}}</style>`;
}
