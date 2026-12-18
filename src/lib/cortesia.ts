// RLR · Cuentas de cortesía: la casa, la familia y los socios que ayudan a
// arrancar. A estas cuentas el sistema no les cobra en ningún sentido: sus
// salas son gratis para quien entre, y ellas entran gratis a cualquier sala.
// Lo que sí pueden es ganar (propinas, membresías que otros decidan pagar).
// Todo lo demás —para todas las demás cuentas— sigue exactamente igual.
// Para agregar una cuenta: una línea aquí y deploy.
//
// Además, toda la gente de SuperLeads es de cortesía por su dominio: se le
// manda la liga, entra con su cuenta de Google del trabajo y ya tiene video,
// sin pagar ni recargar. El correo llega verificado por Google (el login de
// la casa y el directo exigen email_verified), así que nadie puede hacerse
// pasar por @superleads.mx.
export const CUENTAS_CORTESIA = new Set(
  [
    "akosta_33@hotmail.com",
    "eacosta@acorp.mx",
    "ana.acosta.lopez@gmail.com",
    "aacosta@institutosanford.edu.mx",
    "reyero.ricardo@gmail.com",
    "ricardo@superleads.mx",
    "yudiel@superleads.mx",
    "victor@superleads.mx",
    "enrique@superleads.mx",
  ].map((e) => e.toLowerCase())
);

export const DOMINIOS_CORTESIA = new Set(["superleads.mx", "ingenieriadigital.mx"]);

export function esCortesia(email: string | null | undefined): boolean {
  if (!email) return false;
  const e = email.trim().toLowerCase();
  if (CUENTAS_CORTESIA.has(e)) return true;
  const at = e.lastIndexOf("@");
  return at > 0 && DOMINIOS_CORTESIA.has(e.slice(at + 1));
}

/** La entrada es gratis si la sala es de una cuenta de cortesía o si quien
 *  entra lo es. */
export function entradaGratis(ownerEmail: string | null | undefined, viewerEmail: string | null | undefined): boolean {
  return esCortesia(ownerEmail) || esCortesia(viewerEmail);
}
