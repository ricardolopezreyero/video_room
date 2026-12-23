import { quiere, quiereDeFila } from "./correos";
// RLR
import { newId, type Room } from "./db";
import { sendEmail, sendEmails, liveNotificationEmail, startingSoonEmail, creatorNotifyConfirmationEmail, type Mail } from "./email";
import { signUnsubscribeToken } from "./unsubscribe";
import type { Env } from "../env";
import { emitEvent } from "./webhooks";

interface Follower {
  id: string;
  email: string;
  /** false si apagó «salas que sigo»: la notificación en la app sí le llega. */
  correo?: boolean;
}

// Los avisos salen en lotes de 100 (el máximo de Resend por llamada) y las
// notificaciones en lotes de 50: una sala con miles de seguidores no debe
// abrir miles de conexiones a la vez ni pasarse del tope de peticiones.
async function mandarEnLotes(env: Env, followers: Follower[], roomId: string, armar: (unsubscribeUrl: string) => Mail): Promise<void> {
  const correos = await Promise.all(
    followers.filter((f) => f.correo !== false).map(async (f) => {
      const unsubscribeUrl = `${env.APP_URL}/unsubscribe?token=${await signUnsubscribeToken(env.SESSION_SECRET, f.id, roomId)}`;
      return { to: f.email, ...armar(unsubscribeUrl), unsubscribeUrl };
    })
  );
  for (let i = 0; i < correos.length; i += 100) await sendEmails(env.RESEND_API_KEY, correos.slice(i, i + 100));
}

async function getFollowers(env: Env, roomId: string): Promise<Follower[]> {
  const res = await env.DB.prepare(
    "SELECT u.id as id, u.email as email, u.correos as correos FROM notify_me n JOIN users u ON u.id = n.user_id WHERE n.room_id = ?"
  ).bind(roomId).all<Follower & { correos: string | null }>();
  // Quien apagó «salas que sigo» recibe la notificación en la app, no el correo.
  return res.results.map((f) => ({ ...f, correo: quiereDeFila(f.correos, "salas_que_sigo") }));
}

/** «Ya está en vivo», una sola vez por transmisión: correo y notificación a
 *  quienes siguen la sala, y el evento room.live a los webhooks del creador.
 *  Sale tras el primer /publish que funciona (ya hay video), no al tocar
 *  «Transmitir»: si la cámara o Calls fallan, a nadie le llega un aviso falso.
 *  Va atado a ESA transmisión (`sessionId`): una publicación que llega tarde
 *  no gasta el aviso de la siguiente. La marca es atómica: republicar tras un
 *  corte, o dos /publish a la vez, no lo repiten. Si algo falla antes de
 *  mandar nada (leer a quién avisar), la marca se suelta y el siguiente
 *  /publish lo vuelve a intentar. Devuelve true si esta llamada fue la que avisó. */
export async function avisarEnVivoUnaVez(
  env: Env,
  room: Room,
  creador: { id: string; name: string; avatar_url: string | null; email: string },
  sessionId: string
): Promise<boolean> {
  const sesion = await env.DB.prepare(
    "UPDATE sessions SET avisada_at = unixepoch() WHERE id = ? AND room_id = ? AND status = 'live' AND avisada_at IS NULL RETURNING id"
  ).bind(sessionId, room.id).first<{ id: string }>();
  if (!sesion) return false;
  let followers: Follower[];
  try {
    followers = await getFollowers(env, room.id);
  } catch (err) {
    console.error("aviso en vivo: no se pudo leer a quién avisar; se suelta la marca", err);
    await env.DB.prepare("UPDATE sessions SET avisada_at = NULL WHERE id = ?").bind(sesion.id).run().catch(() => {});
    return false;
  }
  // El evento sale primero y aparte de los correos: una sala con miles de
  // seguidores tarda en mandarlos, y room.live no debe llegar después de
  // room.ended ni perderse si se acaba el tiempo a media tanda.
  await emitEvent(env, creador.id, "room.live", {
    session_id: sesion.id,
    room: { slug: room.slug, url: `${env.APP_URL}/${room.slug}` },
  });
  try {
    await notifyRoomLive(env, room, sesion.id, creador.name, creador.avatar_url, creador.email, followers);
  } catch (err) {
    console.error("aviso en vivo", err);
  }
  return true;
}

// Avisa por correo y deja una notificación in-app a
// cada persona que pidió "avísame cuando abra" para esta sala.
export async function notifyRoomLive(
  env: Env,
  room: Room,
  sessionId: string,
  creatorName: string,
  creatorAvatar: string | null,
  creatorEmail: string,
  /** Si ya se leyeron (avisarEnVivoUnaVez), no se vuelven a pedir. */
  yaLeidos?: Follower[]
): Promise<void> {
  const followers = yaLeidos ?? (await getFollowers(env, room.id));
  const roomUrl = `${env.APP_URL}/${room.slug}`;

  if (followers.length > 0) {
    const title = `🔴 ${creatorName} ya está en vivo`;
    const body = `Entra a ${room.title} antes de que se acabe.`;

    for (let i = 0; i < followers.length; i += 50) {
      await env.DB.batch(followers.slice(i, i + 50).map((f) =>
        env.DB.prepare(
          "INSERT INTO notifications (id, user_id, room_id, session_id, title, body) VALUES (?, ?, ?, ?, ?, ?)"
        ).bind(newId("ntf"), f.id, room.id, sessionId, title, body)
      ));
    }

    await mandarEnLotes(env, followers, room.id, (unsubscribeUrl) => liveNotificationEmail({
      appUrl: env.APP_URL,
      creatorName,
      creatorAvatar,
      roomTitle: room.title,
      roomUrl,
      unsubscribeUrl,
      priceCents: room.price_cents,
    }));
  }

  // Copia de confirmación para el creador — siempre, tenga o no seguidores,
  // así comprueba con sus propios ojos que el envío sí salió.
  const confirmation = creatorNotifyConfirmationEmail({
    appUrl: env.APP_URL,
    creatorName,
    creatorAvatar,
    roomTitle: room.title,
    roomUrl,
    followerCount: followers.length,
    kind: "live",
  });
  if (await quiere(env, room.owner_id, "confirmacion_avisos")) await sendEmail(env.RESEND_API_KEY, { to: creatorEmail, ...confirmation });
}

// Se llama desde /api/rooms/:slug/notify-starting cuando el creador avisa
// manualmente "empiezo en X minutos". Devuelve cuántas personas se avisaron.
export async function notifyRoomStartingSoon(
  env: Env,
  room: Room,
  minutes: number,
  creatorName: string,
  creatorAvatar: string | null,
  creatorEmail: string
): Promise<number> {
  const followers = await getFollowers(env, room.id);
  const roomUrl = `${env.APP_URL}/${room.slug}`;

  if (followers.length > 0) {
    await mandarEnLotes(env, followers, room.id, (unsubscribeUrl) => startingSoonEmail({
      appUrl: env.APP_URL,
      creatorName,
      creatorAvatar,
      roomTitle: room.title,
      roomUrl,
      minutes,
      unsubscribeUrl,
      priceCents: room.price_cents,
    }));
  }

  // Copia de confirmación para el creador — siempre, tenga o no seguidores,
  // así comprueba con sus propios ojos que el envío sí salió.
  const confirmation = creatorNotifyConfirmationEmail({
    appUrl: env.APP_URL,
    creatorName,
    creatorAvatar,
    roomTitle: room.title,
    roomUrl,
    followerCount: followers.length,
    kind: "starting_soon",
    minutes,
  });
  if (await quiere(env, room.owner_id, "confirmacion_avisos")) await sendEmail(env.RESEND_API_KEY, { to: creatorEmail, ...confirmation });

  return followers.length;
}
