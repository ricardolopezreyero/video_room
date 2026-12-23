// RLR · «Invitar a los que no han entrado»
// Durante la transmisión el creador toca un botón y le llega un correo a toda
// su gente que todavía no está adentro: quien pidió «Avísame», quien entró en
// alguna transmisión anterior y sus miembros. Hasta 3 por transmisión, cada
// uno con su texto («está en vivo», «sigue en vivo», «última llamada»), y con
// la foto de cómo se ve ahora si el creador la deja. Quien entra después del
// primero ya no recibe el segundo. Se respeta la baja de la sala, los
// bloqueados y el interruptor «salas que sigo» (a esos les queda la
// notificación en la app).
import type { Env } from "../env";
import { newId, type Room, type Session } from "./db";
import { quiereDeFila } from "./correos";
import { sendEmails, invitacionVivoEmail } from "./email";
import { signUnsubscribeToken } from "./unsubscribe";

export const MAX_INVITACIONES = 3;
export const ESPERA_ENTRE_INVITACIONES_S = 60;

export interface Invitable { id: string; email: string; correos: string | null }

/** Toda la gente de la sala que no está adentro ahora. */
export async function genteSinEntrar(env: Env, room: Room, session: Session): Promise<Invitable[]> {
  const res = await env.DB.prepare(
    `SELECT u.id AS id, u.email AS email, u.correos AS correos FROM users u
      WHERE u.id IN (
          SELECT user_id FROM notify_me WHERE room_id = ?1
          UNION SELECT p.user_id FROM passes p JOIN sessions s ON s.id = p.session_id WHERE s.room_id = ?1
          UNION SELECT user_id FROM memberships WHERE room_id = ?1)
        AND u.id != ?2
        AND u.id NOT IN (SELECT user_id FROM bloqueos WHERE owner_id = ?2 AND quitado_at IS NULL)
        AND u.id NOT IN (SELECT user_id FROM avisos_bajas WHERE room_id = ?1)
        AND u.id NOT IN (SELECT user_id FROM passes WHERE session_id = ?3 AND expires_at > unixepoch())`
  ).bind(room.id, room.owner_id, session.id).all<Invitable>();
  let gente = res.results;
  // Quien ya está viendo la sala (aunque sea en la puerta) tampoco.
  try {
    const stub = env.ROOM_DO.get(env.ROOM_DO.idFromName(room.id));
    const { uids } = await (await stub.fetch("https://do/connected-uids")).json<{ uids: string[] }>();
    const ya = new Set(uids);
    gente = gente.filter((g) => !ya.has(g.id));
  } catch { /* sin el DO, basta con los pases */ }
  return gente;
}

/** Manda la invitación número `numero`. Devuelve cuántos correos salieron. */
export async function mandarInvitacion(
  env: Env,
  room: Room,
  session: Session,
  numero: 1 | 2 | 3,
  creador: { name: string; avatar_url: string | null },
  fotoUrl: string | null,
  gente: Invitable[]
): Promise<number> {
  const roomUrl = `${env.APP_URL}/${room.slug}`;
  // Notificación en la app para todos (también a quien apagó los correos).
  const titulo = numero === 3 ? `⏳ Última llamada: ${creador.name} sigue en vivo` : numero === 2 ? `👋 ${creador.name} sigue en vivo` : `🔴 ${creador.name} está en vivo ahora`;
  for (let i = 0; i < gente.length; i += 50) {
    await env.DB.batch(gente.slice(i, i + 50).map((g) =>
      env.DB.prepare("INSERT INTO notifications (id, user_id, room_id, session_id, title, body) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(newId("ntf"), g.id, room.id, session.id, titulo, `Entra a ${room.title}.`)
    ));
  }
  const conCorreo = gente.filter((g) => quiereDeFila(g.correos, "salas_que_sigo"));
  // Lotes de 100 (el máximo de Resend por llamada). Cada lote se arma justo
  // antes de mandarse: con audiencias grandes no se tienen todos los correos
  // en memoria a la vez.
  for (let i = 0; i < conCorreo.length; i += 100) {
    const lote = await Promise.all(conCorreo.slice(i, i + 100).map(async (g) => {
      const unsubscribeUrl = `${env.APP_URL}/unsubscribe?token=${await signUnsubscribeToken(env.SESSION_SECRET, g.id, room.id)}`;
      const m = invitacionVivoEmail({ appUrl: env.APP_URL, numero, creatorName: creador.name, creatorAvatar: creador.avatar_url, roomTitle: room.title, roomUrl, fotoUrl, unsubscribeUrl });
      return { to: g.email, ...m, unsubscribeUrl };
    }));
    await sendEmails(env.RESEND_API_KEY, lote);
  }
  await env.DB.prepare("UPDATE invitaciones_vivo SET enviados = ? WHERE session_id = ? AND numero = ?").bind(conCorreo.length, session.id, numero).run();
  return conCorreo.length;
}

/** Foto (JPEG en data URL) → R2. Devuelve la URL pública o null. */
export async function guardarFotoInvitacion(env: Env, sessionId: string, numero: number, dataUrl: unknown): Promise<string | null> {
  if (!env.MEDIOS || typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/jpeg;base64,")) return null;
  const b64 = dataUrl.slice("data:image/jpeg;base64,".length);
  if (b64.length > 560_000) return null; // ~400 KB
  let bytes: Uint8Array;
  try { bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0)); } catch { return null; }
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null; // no es JPEG
  // Con un sufijo al azar: el id de la transmisión es público y la foto no
  // debe poder adivinarse sin tener el correo.
  const azar = Array.from(crypto.getRandomValues(new Uint8Array(9)), (b) => (b % 36).toString(36)).join("") + Date.now().toString(36).slice(-3);
  const archivo = `${sessionId}-${numero}-${azar}.jpg`;
  await env.MEDIOS.put(`invitaciones/${archivo}`, bytes, { httpMetadata: { contentType: "image/jpeg", cacheControl: "public, max-age=604800" } });
  return `${env.APP_URL}/invitacion-foto/${archivo}`;
}
