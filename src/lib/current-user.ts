import type { Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { verifySession, signSession, SESSION_COOKIE, SESSION_MAX_AGE_SECONDS } from "./session";
import type { User } from "./db";
import type { Env } from "../env";
import { afterResponse } from "./segundo-plano";

export async function currentUser(c: Context<{ Bindings: Env }>): Promise<User | null> {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) return null;
  const data = await verifySession(c.env.SESSION_SECRET, token, c.env.SESSION_SECRET_ANTERIOR);
  if (!data) return null;
  const user = await c.env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(data.uid).first<User>();
  if (!user) return null;

  // Sesión deslizante: cada visita válida renueva la cookie otros 400 días,
  // así que mientras la persona use la app de vez en cuando nunca la expulsamos.
  const freshToken = await signSession(c.env.SESSION_SECRET, {
    uid: data.uid,
    exp: Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_SECONDS,
  });
  ponerSesion(c, freshToken, user.google_id, user);

  // Persona activa (la tarifa por tramos cuenta cuántas hay a la semana):
  // se apunta a lo más una vez por hora, después de responder.
  const ahora = Math.floor(Date.now() / 1000);
  if (!user.last_seen || user.last_seen < ahora - 3600) {
    afterResponse(c, c.env.DB.prepare("UPDATE users SET last_seen = ? WHERE id = ?").bind(ahora, user.id).run());
  }

  return user;
}

/** La sesión son cuatro cookies de 400 días (el máximo que permite un
 *  navegador), renovadas en cada visita: `vr_session` (HttpOnly, la que vale) y
 *  tres visibles para JS que no abren nada: `vr_yo` (nombre y liga de la foto,
 *  para pintar la esquina al instante, sin red ni localStorage, que Safari borra
 *  a los 7 días sin visita), `vr_ok` (aquí hay sesión) y `vr_de` (de
 *  qué cuenta de la casa es). Con ellas el puente sabe si hace falta pedirla o
 *  cambiarla porque en este navegador entró otra persona. */
export function ponerSesion(c: Context<{ Bindings: Env }>, token: string, cuenta: string, yo: { name: string; avatar_url: string | null }): void {
  const base = { secure: true, sameSite: "Lax" as const, maxAge: SESSION_MAX_AGE_SECONDS, path: "/" };
  setCookie(c, SESSION_COOKIE, token, { ...base, httpOnly: true });
  setCookie(c, "vr_ok", "1", { ...base, httpOnly: false });
  setCookie(c, "vr_de", cuenta, { ...base, httpOnly: false });
  setCookie(c, "vr_yo", JSON.stringify({ n: String(yo.name || "").slice(0, 60), f: String(yo.avatar_url || "").slice(0, 500) }), { ...base, httpOnly: false });
}
export function quitarSesion(c: Context<{ Bindings: Env }>): void {
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  deleteCookie(c, "vr_ok", { path: "/" });
  deleteCookie(c, "vr_de", { path: "/" });
  deleteCookie(c, "vr_yo", { path: "/" });
}

/** Solo el uid de la cookie (firma verificada), sin tocar la base. Sirve para
 *  lanzar en paralelo la consulta del usuario y las que solo necesitan su id:
 *  un viaje a la base en vez de dos, en cada ruta que lo usa. */
export async function sessionUid(c: Context<{ Bindings: Env }>): Promise<string | null> {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) return null;
  const data = await verifySession(c.env.SESSION_SECRET, token, c.env.SESSION_SECRET_ANTERIOR);
  return data?.uid ?? null;
}
