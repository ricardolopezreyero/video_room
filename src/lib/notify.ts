import { quiere, quiereDeFila } from "./correos";
// RLR
import { newId, type Room } from "./db";
import { sendEmail, sendEmails, liveNotificationEmail, startingSoonEmail, creatorNotifyConfirmationEmail, type Mail } from "./email";
import { signUnsubscribeToken } from "./unsubscribe";
import type { Env } from "../env";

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

// Se llama vía waitUntil desde /api/rooms/:slug/start — no debe bloquear la
// respuesta al creador. Avisa por correo y deja una notificación in-app a
// cada persona que pidió "avísame cuando abra" para esta sala.
export async function notifyRoomLive(
  env: Env,
  room: Room,
  sessionId: string,
  creatorName: string,
  creatorAvatar: string | null,
  creatorEmail: string
): Promise<void> {
  const followers = await getFollowers(env, room.id);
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
