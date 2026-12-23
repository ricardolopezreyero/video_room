import { quiereDeFila } from "./correos";
import type { Env } from "../env";
import type { Room, Session } from "./db";
import { sendEmail, streamSummaryEmail } from "./email";
import { emitEvent } from "./webhooks";
import { evaluateRelics, statusFor } from "./status";

// Cierra una sesión en vivo: la marca 'ended', borra sus comentarios (son
// eventos fugaces, no sobreviven al cierre de la sala), avisa al Durable
// Object para que reparta el resumen y desconecte a quien siga viendo, y le
// manda al creador un correo con el resumen — así siempre se entera de cómo
// le fue sin tener que entrar a revisar sus estadísticas por su cuenta.
// La usan tanto el botón "Terminar" del creador como la limpieza automática
// de salas abandonadas (ver scheduled() en src/index.ts).
export async function endLiveSession(
  env: Env,
  room: Room,
  session: Session,
  waitUntil?: (promise: Promise<unknown>) => void,
  opts: { summary?: { earned_cents: number; peak_viewers: number; hearts: number; comments?: number } } = {}
): Promise<{ earned_cents: number; peak_viewers: number; hearts: number; new_relics?: { code: string; name: string; icon: string }[] }> {
  const endedAt = Math.floor(Date.now() / 1000);
  // Solo una ejecución cierra cada sesión: el botón «Terminar», la limpieza
  // automática y el cierre por ausencia pueden coincidir. Quien no logra la
  // transición live → ended no repite nada (ni el /stop del Durable Object,
  // que ya devolvería ceros, ni el correo ni el webhook): devuelve lo guardado.
  const claim = await env.DB.prepare("UPDATE sessions SET status = 'ended', ended_at = ? WHERE id = ? AND status = 'live'").bind(endedAt, session.id).run();
  if (!claim.meta.changes) {
    const guardada = await env.DB.prepare("SELECT earned_cents, peak_viewers, hearts FROM sessions WHERE id = ?")
      .bind(session.id).first<{ earned_cents: number | null; peak_viewers: number | null; hearts: number | null }>();
    return { earned_cents: guardada?.earned_cents ?? 0, peak_viewers: guardada?.peak_viewers ?? 0, hearts: guardada?.hearts ?? 0, new_relics: [] };
  }

  // Si el cierre lo pidió el propio Durable Object (creador ausente), el
  // resumen ya viene calculado y no hay que volver a llamarlo.
  let summary = opts.summary;
  if (!summary) {
    try {
      const stub = env.ROOM_DO.get(env.ROOM_DO.idFromName(room.id));
      const res = await stub.fetch(`https://do/stop?session=${encodeURIComponent(session.id)}`, { method: "POST" });
      if (!res.ok) throw new Error(`do/stop ${res.status}`);
      summary = await res.json<{ earned_cents: number; peak_viewers: number; hearts: number; comments?: number }>();
    } catch (err) {
      // El Durable Object no pudo cerrar: la sesión vuelve a quedar en vivo
      // para que el cierre se pueda reintentar (el botón o el cron), en vez de
      // quedar «terminada» sin resumen ni avisos.
      await env.DB.prepare("UPDATE sessions SET status = 'live', ended_at = NULL WHERE id = ? AND status = 'ended' AND ended_at = ?").bind(session.id, endedAt).run().catch(() => {});
      throw err;
    }
  }

  const deleteComments = env.DB.prepare("DELETE FROM comments WHERE session_id = ?").bind(session.id).run();
  if (waitUntil) waitUntil(deleteComments);
  else await deleteComments;

  // El resumen queda en la sesión: alimenta reliquias (Sala llena, Maratón…)
  // y la API de sesiones. El conteo de comentarios sobrevive al borrado de
  // los comentarios. Luego se revisa qué hitos se ganaron con esta
  // transmisión, para enseñarlos en el correo y en pantalla.
  await env.DB.prepare("UPDATE sessions SET peak_viewers = ?, earned_cents = ?, hearts = ?, comments_count = ? WHERE id = ?")
    .bind(summary.peak_viewers, summary.earned_cents, summary.hearts, summary.comments ?? 0, session.id).run()
    .catch((err) => console.error("resumen de la sesión", session.id, err));
  const newRelics = await evaluateRelics(env, room.owner_id, { sessionId: session.id });
  const status = await statusFor(env, room.owner_id).catch(() => null);

  // Se espera a que termine de mandarse (no waitUntil) — un correo que se
  // manda "en segundo plano" y nunca comprobamos que salió es un correo que
  // en la práctica no confiamos en que llegue.
  try {
    const owner = await env.DB.prepare("SELECT email, name, avatar_url, correos FROM users WHERE id = ?")
      .bind(room.owner_id)
      .first<{ email: string; name: string; avatar_url: string | null; correos: string | null }>();
    if (owner && quiereDeFila(owner.correos, "resumen_transmision")) {
      const durationMinutes = Math.max(0, Math.round((endedAt - session.started_at) / 60));
      const { subject, html, text } = streamSummaryEmail({
        appUrl: env.APP_URL,
        name: owner.name,
        avatarUrl: owner.avatar_url,
        roomTitle: room.title,
        durationMinutes,
        earnedCents: summary.earned_cents,
        peakViewers: summary.peak_viewers,
        hearts: summary.hearts,
        newRelics: newRelics.map((r) => ({ icon: r.icon, name: r.name, how: r.how })),
        rankLine: status
          ? `${status.creator.rank.name} · ${status.creator.hours} h en vivo${status.creator.next ? ` · ${Math.max(0, Math.ceil(status.creator.next.hours - status.creator.hours))} h para ${status.creator.next.name}` : ""}`
          : undefined,
      });
      await sendEmail(env.RESEND_API_KEY, { to: owner.email, subject, html, text });
    }
  } catch (err) {
    console.error(err);
  }

  // El webhook del creador no frena la respuesta de «Terminar» (un servidor
  // lento suyo son hasta 6 s): con waitUntil sale después; sin él (cron, la
  // sala misma) no hay nadie esperando y se manda aquí.
  const aviso = emitEvent(env, room.owner_id, "room.ended", {
    session_id: session.id,
    room: { slug: room.slug, url: `${env.APP_URL}/${room.slug}` },
    started_at: session.started_at,
    ended_at: endedAt,
    duration_seconds: Math.max(0, endedAt - session.started_at),
    earned_cents: summary.earned_cents,
    peak_viewers: summary.peak_viewers,
    hearts: summary.hearts,
  });
  if (waitUntil) waitUntil(aviso);
  else await aviso;

  return { ...summary, new_relics: newRelics.map(({ code, name, icon }) => ({ code, name, icon })) };
}
