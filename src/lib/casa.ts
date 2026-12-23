// RLR · Quién es de la casa. Los correos NO viven en el código (el repositorio
// es público): se cargan como secretos del worker, listas separadas por coma.
//   ADMIN_EMAILS     quien administra; el PRIMERO es el correo maestro y es
//                    quien recibe los avisos de la casa (errores, resúmenes).
//   EQUIPO_EMAILS    el equipo de base del plan interno (/gtm), además de los
//                    administradores.
//   CORTESIA_EMAILS  cuentas a las que el sistema no les cobra la entrada.
// Si un secreto falta, nadie gana acceso por él y queda un error claro en los
// registros; los avisos se van al buzón de la casa (el mismo remitente de los
// correos), que no expone a ninguna persona.
import { env } from "cloudflare:workers";

type Secreto = "ADMIN_EMAILS" | "EQUIPO_EMAILS" | "CORTESIA_EMAILS";

/** A dónde van los avisos si falta ADMIN_EMAILS: el buzón de la casa. */
export const BUZON_DE_RESPALDO = "hola@capitaltorreon.com";

/** "A@x.mx, b@y.mx" → ["a@x.mx", "b@y.mx"] (minúsculas, sin vacíos ni repetidos). */
export function leerLista(crudo: unknown): string[] {
  if (typeof crudo !== "string") return [];
  return [...new Set(crudo.split(",").map((e) => e.trim().toLowerCase()).filter((e) => e.includes("@")))];
}

const memoria = new Map<Secreto, { crudo: unknown; lista: string[] }>();
const avisado = new Set<Secreto>();
function lista(nombre: Secreto): string[] {
  const crudo = (env as unknown as Record<string, unknown>)[nombre];
  const m = memoria.get(nombre);
  if (m && m.crudo === crudo) return m.lista;
  const l = leerLista(crudo);
  memoria.set(nombre, { crudo, lista: l });
  if (!l.length && !avisado.has(nombre)) {
    avisado.add(nombre);
    console.error(`Falta el secreto ${nombre} (o está vacío): nadie obtiene acceso por él. Cárgalo con «npx wrangler secret put ${nombre}».`);
  }
  return l;
}

const limpio = (email: string | null | undefined): string => String(email || "").trim().toLowerCase();

/** Quienes administran (el primero es el maestro). */
export const admins = (): string[] => lista("ADMIN_EMAILS");
export const esAdmin = (email: string | null | undefined): boolean => !!limpio(email) && admins().includes(limpio(email));
/** El equipo de base: administradores + EQUIPO_EMAILS. */
export const equipoBase = (): string[] => [...new Set([...admins(), ...lista("EQUIPO_EMAILS")])];
export const esEquipoBase = (email: string | null | undefined): boolean => !!limpio(email) && equipoBase().includes(limpio(email));
/** Cuentas de cortesía con nombre y apellido (los dominios viven en cortesia.ts). */
export const esCuentaCortesia = (email: string | null | undefined): boolean => !!limpio(email) && lista("CORTESIA_EMAILS").includes(limpio(email));

/** A quién se le avisa cuando algo falla por dentro: el maestro o, si falta el
 *  secreto, el buzón de la casa. Nunca da acceso a nada: solo es un destinatario. */
export const correoDeAvisos = (): string => admins()[0] ?? BUZON_DE_RESPALDO;
