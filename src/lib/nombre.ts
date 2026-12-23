// RLR · Cómo se le dice a la persona: su primer nombre, sin el título que
// traiga su cuenta de Google («Ing. Ricardo López» → «Ricardo»). La misma regla
// vive en public/app/bienvenida.html: si cambia una, cambia la otra.
const TITULO = /^(ing|lic|dra?|mtr[oa]|prof|profra|arq|c\.?p|sra?|srta|ph\.?d|psic|don|doña)\.?$/i;

export function primerNombre(nombre: string | null | undefined): string {
  const partes = (nombre || "").trim().split(/\s+/).filter(Boolean);
  while (partes.length > 1 && TITULO.test(partes[0]!)) partes.shift();
  return partes[0] || "";
}
