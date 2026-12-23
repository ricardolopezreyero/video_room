// RLR · La puerta de la sala: quién entra, quién espera y quién ya no vuelve.
//
// Bloquear vale para todas las salas del creador y es completo: se corta su
// video y su audio en el SFU, se le vence la hora, se le cierra el chat y su
// link le deja de existir (404; con sesión, de regreso al inicio, sin aviso).
// Nada se borra: quitar un bloqueo le pone fecha, y la bitácora guarda
// cuándo, en qué sala, en qué transmisión y cuántas veces intentó volver.
import type { Env } from "../env";
import { newId } from "./db";
import { avisarBitacora } from "./monedero-vivo";

export type Puerta = "libre" | "espera";
export const PUERTAS: Puerta[] = ["libre", "espera"];

export function normalizarCorreo(e: string | null | undefined): string {
  return String(e ?? "").trim().toLowerCase();
}
export function correoValido(e: string): boolean {
  return e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
}

/** ¿El dueño de esta sala bloqueó a esta persona? */
export async function bloqueadoEnSala(db: D1Database, roomId: string, userId: string): Promise<boolean> {
  const r = await db.prepare(
    `SELECT 1 FROM bloqueos b JOIN rooms r ON r.owner_id = b.owner_id
      WHERE r.id = ? AND b.user_id = ? AND b.quitado_at IS NULL LIMIT 1`
  ).bind(roomId, userId).first();
  return !!r;
}

/** Igual, por el link. Devuelve el bloqueo (para anotar el intento) o null. */
export async function bloqueoPorSlug(db: D1Database, slug: string, userId: string): Promise<{ id: string } | null> {
  return db.prepare(
    `SELECT b.id FROM bloqueos b JOIN rooms r ON r.owner_id = b.owner_id
      WHERE r.slug = ? AND b.user_id = ? AND b.quitado_at IS NULL LIMIT 1`
  ).bind(slug.toLowerCase(), userId).first<{ id: string }>();
}

export async function anotarIntento(db: D1Database, bloqueoId: string): Promise<void> {
  await db.prepare("UPDATE bloqueos SET intentos = intentos + 1, ultimo_intento_at = unixepoch() WHERE id = ?").bind(bloqueoId).run();
}

export interface Bloqueo {
  id: string; owner_id: string; user_id: string; email: string | null; nombre: string | null;
  room_id: string | null; room_slug: string | null; session_id: string | null; origen: string;
  intentos: number; ultimo_intento_at: number | null; created_at: number; quitado_at: number | null;
}

/** Bloquea a alguien de todas las salas del creador, de inmediato y por completo. */
export async function bloquear(
  env: Env,
  ownerId: string,
  userId: string,
  donde: { room_id?: string | null; room_slug?: string | null; session_id?: string | null; origen: "sala" | "espera" | "bitacora" },
): Promise<Bloqueo | null> {
  if (!userId || userId === ownerId) return null;
  const persona = await env.DB.prepare("SELECT id, email, name FROM users WHERE id = ?").bind(userId).first<{ id: string; email: string; name: string }>();
  if (!persona) return null;
  const ya = await env.DB.prepare("SELECT * FROM bloqueos WHERE owner_id = ? AND user_id = ? AND quitado_at IS NULL LIMIT 1").bind(ownerId, userId).first<Bloqueo>();
  const id = ya?.id ?? newId("blq");
  const vivas = await env.DB.prepare(
    `SELECT r.id AS room_id, s.id AS session_id FROM rooms r JOIN sessions s ON s.room_id = r.id AND s.status = 'live' WHERE r.owner_id = ?`
  ).bind(ownerId).all<{ room_id: string; session_id: string }>();
  await env.DB.batch([
    ...(ya ? [] : [env.DB.prepare(
      `INSERT INTO bloqueos (id, owner_id, user_id, email, nombre, room_id, room_slug, session_id, origen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(id, ownerId, userId, persona.email, persona.name, donde.room_id ?? null, donde.room_slug ?? null, donde.session_id ?? null, donde.origen)]),
    // Ni avisos ni la hora que le quedaba: se le vence ya.
    env.DB.prepare("DELETE FROM notify_me WHERE user_id = ? AND room_id IN (SELECT id FROM rooms WHERE owner_id = ?)").bind(userId, ownerId),
    env.DB.prepare(
      `UPDATE passes SET expires_at = unixepoch() WHERE user_id = ? AND expires_at > unixepoch()
         AND session_id IN (SELECT s.id FROM sessions s JOIN rooms r ON r.id = s.room_id WHERE r.owner_id = ? AND s.status = 'live')`
    ).bind(userId, ownerId),
    env.DB.prepare(
      `UPDATE solicitudes SET estado = 'bloqueada', resuelta_at = unixepoch() WHERE user_id = ? AND estado = 'pendiente'
         AND room_id IN (SELECT id FROM rooms WHERE owner_id = ?)`
    ).bind(userId, ownerId),
  ]);
  // Cortar lo que esté viendo ahora mismo, en cualquiera de sus salas: el
  // WebSocket y, sobre todo, el video y el audio en el SFU.
  // Si la sala no confirma, se intenta una vez más y queda en el registro.
  // El bloqueo y el pase vencido ya están en la base: volver a suscribirse
  // no procede, y la revisión de cada minuto corta a quien no tiene hora.
  const alDO = async (stub: DurableObjectStub, ruta: string, cuerpo: unknown) => {
    for (let intento = 1; intento <= 2; intento++) {
      const r = await stub.fetch(`https://do/${ruta}`, { method: "POST", body: JSON.stringify(cuerpo) }).catch(() => null);
      if (r?.ok) return;
    }
    console.error("bloqueo sin confirmar", ruta, ownerId, userId);
  };
  await Promise.all(vivas.results.map(async (v) => {
    const stub = env.ROOM_DO.get(env.ROOM_DO.idFromName(v.room_id));
    await Promise.all([
      alDO(stub, "kick-user", { user_id: userId, reason: "blocked" }),
      alDO(stub, "vista-cortar", { uid: userId }),
      alDO(stub, "espera-quitar", { uid: userId }),
    ]);
  }));
  const fila = await env.DB.prepare("SELECT * FROM bloqueos WHERE id = ?").bind(id).first<Bloqueo>();
  if (fila && !ya) await avisarBitacora(env, ownerId, { type: "bloqueo", fila });
  return fila;
}

/** Quita el bloqueo (queda el registro, con la fecha en que se quitó). */
export async function quitarBloqueo(env: Env, ownerId: string, bloqueoId: string): Promise<Bloqueo | null> {
  await env.DB.prepare("UPDATE bloqueos SET quitado_at = unixepoch() WHERE id = ? AND owner_id = ? AND quitado_at IS NULL").bind(bloqueoId, ownerId).run();
  const fila = await env.DB.prepare("SELECT * FROM bloqueos WHERE id = ? AND owner_id = ?").bind(bloqueoId, ownerId).first<Bloqueo>();
  if (fila) await avisarBitacora(env, ownerId, { type: "bloqueo", fila });
  return fila;
}

export async function esConocido(db: D1Database, ownerId: string, email: string | null | undefined): Promise<boolean> {
  const e = normalizarCorreo(email);
  if (!e) return false;
  return !!(await db.prepare("SELECT 1 FROM conocidos WHERE owner_id = ? AND email = ?").bind(ownerId, e).first());
}

export interface FilaAsistencia {
  session_id: string; user_id: string; room_id: string; room_slug: string; owner_id: string;
  como: "pago" | "miembro" | "cortesia"; paso: "libre" | "conocido" | "admitido";
  entro_at: number; ultimo_at: number; segundos: number; medido: number;
  nombre: string; email: string; avatar_url: string | null; pagado_cents: number; transmision_at?: number | null;
}

/** Anota que alguien entró a una transmisión (la primera vez cuenta como su
 *  entrada). Devuelve la fila para avisarla a la bitácora después de responder. */
export async function anotarEntrada(
  env: Env,
  e: { session_id: string; user_id: string; room_id: string; room_slug: string; owner_id: string; como: FilaAsistencia["como"]; paso: FilaAsistencia["paso"]; nombre: string; email: string; avatar_url: string | null; pagado_cents: number; transmision_at?: number | null },
): Promise<FilaAsistencia> {
  const now = Math.floor(Date.now() / 1000);
  const r = await env.DB.prepare(
    `INSERT INTO asistencia (session_id, user_id, room_id, owner_id, como, paso, entro_at, ultimo_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id, user_id) DO UPDATE SET ultimo_at = excluded.ultimo_at
     RETURNING entro_at, segundos, como, paso`
  ).bind(e.session_id, e.user_id, e.room_id, e.owner_id, e.como, e.paso, now, now).first<{ entro_at: number; segundos: number; como: FilaAsistencia["como"]; paso: FilaAsistencia["paso"] }>();
  // Al volver a entrar, cuenta la primera entrada (lo que quedó guardado).
  const fila: FilaAsistencia = {
    session_id: e.session_id, user_id: e.user_id, room_id: e.room_id, room_slug: e.room_slug, owner_id: e.owner_id,
    como: r?.como ?? e.como, paso: r?.paso ?? e.paso, entro_at: r?.entro_at ?? now, ultimo_at: now, segundos: r?.segundos ?? 0, medido: 1,
    nombre: e.nombre, email: e.email, avatar_url: e.avatar_url, pagado_cents: e.pagado_cents, transmision_at: e.transmision_at ?? null,
  };
  return fila;
}
