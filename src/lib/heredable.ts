// RLR · Una sala es heredable.
//
// El link (veme.la/<slug>) es el activo del creador: está impreso, en QR, en
// su puerta. Una sala es su room.id; el dueño es rooms.owner_id. Pasarla a
// otra persona es cambiar owner_id: el link, sus seguidores, sus miembros, su
// historia y sus links viejos se van con la sala, sin que nada se rompa.
//
// Dos caminos:
//  · Traspaso: el dueño escribe el correo de alguien; esa persona recibe un
//    correo, entra con ese mismo Google y acepta. Vence en 14 días.
//  · Herencia: el dueño nombra a un heredero (un correo). Si el dueño pasa un
//    año sin entrar, el heredero puede pedirla; se le avisa al dueño y, si en
//    30 días no entra, la sala pasa sola (cron). Si el dueño entra, se cancela.
//
// Reglas que no se rompen:
//  · Toda cuenta tiene exactamente una sala. Quien recibe deja su sala vacía
//    (sin historia) a quien la entrega, así nadie se queda sin link y ningún
//    link se borra ni se recicla. Si quien recibe ya tiene una sala con
//    historia, el traspaso no procede (una persona, una sala).
//  · El dinero ya ganado se queda con quien lo ganó: el saldo es de la
//    persona, no de la sala.
//  · Una sala en vivo no se traspasa en ese momento.
import type { Env } from "../env";
import { newId } from "./db";
import { nextAvailableSlug } from "./slugs";
import { sendEmail, renderShell, renderText, escapeHtml, type Mail } from "./email";

export const DIAS_TRASPASO = 14;
export const DIAS_SIN_ENTRAR = 365;
export const DIAS_AVISO_HERENCIA = 30;
const DIA = 86400;

export type Traspaso = {
  id: string; codigo: string; room_id: string; de_user: string; para_email: string; para_user: string | null;
  tipo: "traspaso" | "herencia" | "venta"; estado: string; creado: number; vence: number; resuelto: number | null;
};

export const correoValido = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) && e.length <= 160;
export const normalizarCorreo = (e: unknown) => String(e ?? "").trim().toLowerCase();

function codigo(): string {
  const b = crypto.getRandomValues(new Uint8Array(18));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** ¿La sala ya tuvo vida (transmisiones, miembros o gente esperándola)? */
export async function tieneHistoria(db: D1Database, roomId: string): Promise<boolean> {
  const r = await db.prepare(
    // Entradas y dinero cuelgan de las sesiones: con contar sesiones basta.
    `SELECT (SELECT COUNT(*) FROM sessions WHERE room_id = ?1) + (SELECT COUNT(*) FROM memberships WHERE room_id = ?1)
          + (SELECT COUNT(*) FROM notify_me WHERE room_id = ?1) AS n`
  ).bind(roomId).first<{ n: number }>();
  return (r?.n ?? 0) > 0;
}

export async function crearTraspaso(env: Env, o: { roomId: string; deUser: string; paraEmail: string; tipo: "traspaso" | "herencia" | "venta"; dias: number; id?: string }): Promise<Traspaso> {
  const t: Traspaso = {
    // La venta trae su id ya apuntado en la oferta (lib/compraventa.ts).
    id: o.id ?? newId("trp"), codigo: codigo(), room_id: o.roomId, de_user: o.deUser, para_email: o.paraEmail, para_user: null,
    tipo: o.tipo, estado: "pendiente", creado: Math.floor(Date.now() / 1000), vence: Math.floor(Date.now() / 1000) + o.dias * DIA, resuelto: null,
  };
  await env.DB.batch([
    // Un solo pendiente por sala y tipo: el nuevo sustituye al anterior.
    env.DB.prepare("UPDATE traspasos SET estado = 'cancelado', resuelto = unixepoch() WHERE room_id = ? AND tipo = ? AND estado = 'pendiente'").bind(o.roomId, o.tipo),
    env.DB.prepare("INSERT INTO traspasos (id, codigo, room_id, de_user, para_email, tipo, estado, creado, vence) VALUES (?, ?, ?, ?, ?, ?, 'pendiente', ?, ?)")
      .bind(t.id, t.codigo, t.room_id, t.de_user, t.para_email, t.tipo, t.creado, t.vence),
  ]);
  return t;
}

export type Resultado = { ok: true; slug: string; nuevaSalaDelQueEntrega: string } | { ok: false; error: string };

/** Pasa la sala a paraUser. Todo en un solo batch: o pasa completo o no pasa nada. */
export async function ejecutarTraspaso(env: Env, t: Traspaso, paraUser: string): Promise<Resultado> {
  const db = env.DB;
  if (t.estado !== "pendiente") return { ok: false, error: "ya_no_esta_pendiente" };
  if (paraUser === t.de_user) return { ok: false, error: "es_tu_sala" };
  const sala = await db.prepare("SELECT id, slug, owner_id FROM rooms WHERE id = ?").bind(t.room_id).first<{ id: string; slug: string; owner_id: string }>();
  if (!sala || sala.owner_id !== t.de_user) {
    await db.prepare("UPDATE traspasos SET estado = 'cancelado', resuelto = unixepoch() WHERE id = ?").bind(t.id).run();
    return { ok: false, error: "ya_no_es_de_quien_la_dio" };
  }
  const vivo = await db.prepare("SELECT 1 FROM sessions WHERE room_id = ? AND status = 'live' LIMIT 1").bind(sala.id).first();
  if (vivo) return { ok: false, error: "en_vivo" };

  const suya = await db.prepare("SELECT id, slug FROM rooms WHERE owner_id = ?").bind(paraUser).first<{ id: string; slug: string }>();
  if (suya && (await tieneHistoria(db, suya.id))) return { ok: false, error: "ya_tienes_sala" };

  const entrega = await db.prepare("SELECT name FROM users WHERE id = ?").bind(t.de_user).first<{ name: string }>();
  // Lo de arriba se leyó antes del batch y pudo cambiar en medio (otro
  // traspaso, una cancelación, el dueño que volvió a entrar, una sesión que
  // empezó). Por eso el primer paso reclama el traspaso volviendo a exigir
  // TODO dentro de la misma transacción, y el segundo aborta el batch entero
  // si la reclamación no tocó exactamente una fila: o pasa completo o no
  // pasa nada.
  const condSuya = suya
    ? `AND EXISTS (SELECT 1 FROM rooms WHERE id = ?5 AND owner_id = ?4)
       AND NOT EXISTS (SELECT 1 FROM sessions WHERE room_id = ?5)
       AND NOT EXISTS (SELECT 1 FROM memberships WHERE room_id = ?5)
       AND NOT EXISTS (SELECT 1 FROM notify_me WHERE room_id = ?5)`
    : "AND NOT EXISTS (SELECT 1 FROM rooms WHERE owner_id = ?4)";
  const pasos: D1PreparedStatement[] = [
    db.prepare(
      `UPDATE traspasos SET estado = 'hecho', para_user = ?4, resuelto = unixepoch()
        WHERE id = ?1 AND estado = 'pendiente' AND room_id = ?2 AND de_user = ?3
          AND EXISTS (SELECT 1 FROM rooms WHERE id = ?2 AND owner_id = ?3)
          AND NOT EXISTS (SELECT 1 FROM sessions WHERE room_id = ?2 AND status = 'live')
          AND (CASE WHEN tipo = 'herencia'
                    THEN vence <= unixepoch() AND COALESCE((SELECT last_login FROM users WHERE id = ?3), 0) < creado
                    ELSE vence > unixepoch() END)
          ${condSuya}`
    ).bind(...[t.id, sala.id, t.de_user, paraUser, ...(suya ? [suya.id] : [])]),
    db.prepare("SELECT CASE WHEN changes() = 1 THEN 1 ELSE json('traspaso_ya_no_procede') END AS ok"),
  ];
  let nueva: string;
  if (suya) {
    // La sala vacía de quien recibe se queda con quien entrega: nadie sin link.
    nueva = suya.slug;
    pasos.push(db.prepare("UPDATE rooms SET owner_id = ?, title = ? WHERE id = ?").bind(t.de_user, entrega?.name || "Mi sala", suya.id));
  } else {
    nueva = await nextAvailableSlug(db);
    pasos.push(db.prepare("INSERT INTO rooms (id, owner_id, slug, title) VALUES (?, ?, ?, ?)").bind(newId("room"), t.de_user, nueva, entrega?.name || "Mi sala"));
  }
  // Con dueño nuevo, la venta se apaga y las ofertas abiertas se caen: decide
  // quien la tiene ahora. Vale para las dos salas que cambian de manos (la
  // vacía de quien recibe tampoco se lleva herederos, venta ni ofertas ajenas).
  const cambianDeDueno = suya ? [sala.id, suya.id] : [sala.id];
  pasos.push(db.prepare("UPDATE rooms SET owner_id = ? WHERE id = ? AND owner_id = ?").bind(paraUser, sala.id, t.de_user));
  for (const id of cambianDeDueno) {
    pasos.push(
      db.prepare("DELETE FROM herederos WHERE room_id = ?").bind(id),
      db.prepare("UPDATE rooms SET venta_abierta = 0, venta_precio_cents = NULL, venta_desde = NULL WHERE id = ?").bind(id),
      db.prepare("UPDATE ofertas SET estado = 'cancelada', resuelto = unixepoch() WHERE room_id = ? AND estado IN ('pendiente', 'aceptada')").bind(id),
      db.prepare("UPDATE traspasos SET estado = 'cancelado', resuelto = unixepoch() WHERE room_id = ? AND estado = 'pendiente' AND id != ?").bind(id, t.id),
    );
  }
  try {
    await db.batch(pasos);
  } catch (err) {
    // La reclamación no procedió (algo cambió en medio) o falló la base: no se
    // tocó nada. Quien llama lo trata como cualquier otro «no se pudo».
    console.error("traspaso", t.id, err);
    return { ok: false, error: "ya_no_procede" };
  }
  return { ok: true, slug: sala.slug, nuevaSalaDelQueEntrega: nueva };
}

// ── Correos ──────────────────────────────────────────────────────────────
export function correo(o: { appUrl: string; asunto: string; badge: string; titulo: string; cuerpo: string; lineas: string[]; boton: string; liga: string; letra?: string; tono?: "green" | "red" | "gold" }): Mail {
  const html = renderShell({
    appUrl: o.appUrl, preheader: o.lineas[0], badgeText: o.badge, tone: o.tono, avatarUrl: null, avatarAlt: "",
    headline: o.titulo, bodyHtml: o.cuerpo, ctaLabel: o.boton, linkUrl: o.liga, fineprint: o.letra,
  });
  return { subject: o.asunto, html, text: renderText({ headline: o.titulo, lines: o.lineas, ctaLabel: o.boton, linkUrl: o.liga, fineprint: o.letra }) };
}

export function correoTraspaso(appUrl: string, de: string, slug: string, cod: string): Mail {
  const link = `${appUrl.replace(/^https?:\/\//, "")}/${slug}`;
  return correo({
    appUrl, asunto: `${de} te quiere pasar su sala ${link}`, badge: "🔑 Una sala para ti",
    titulo: `${de} te quiere pasar su sala`,
    cuerpo: `La sala <strong>${escapeHtml(link)}</strong> pasaría a ser tuya: el mismo link, sus seguidores, sus miembros y su historia. El dinero que ${escapeHtml(de)} ya ganó se queda con quien lo ganó. Para aceptarla entra con este mismo correo.`,
    lineas: [`${de} te quiere pasar su sala ${link}.`, "El mismo link, sus seguidores, sus miembros y su historia. Para aceptarla entra con este mismo correo."],
    boton: "Ver y aceptar", liga: `${appUrl}/app/recibir?c=${encodeURIComponent(cod)}`,
    letra: `La invitación vence en ${DIAS_TRASPASO} días. Si no esperabas este correo, ignóralo: no pasa nada.`,
  });
}

export function correoHeredero(appUrl: string, de: string, slug: string): Mail {
  const link = `${appUrl.replace(/^https?:\/\//, "")}/${slug}`;
  return correo({
    appUrl, asunto: `${de} te nombró heredero de su sala ${link}`, badge: "🔑 Heredero",
    titulo: `${de} te nombró heredero de su sala`,
    cuerpo: `Si un día ${escapeHtml(de)} pasa un año sin entrar, podrás pedir la sala <strong>${escapeHtml(link)}</strong>: se le avisa, y si en ${DIAS_AVISO_HERENCIA} días no entra, pasa a ser tuya con su link, sus seguidores y su historia. Mientras tanto no tienes que hacer nada.`,
    lineas: [`${de} te nombró heredero de su sala ${link}.`, `Si pasa un año sin entrar, podrás pedirla desde tu monedero; si en ${DIAS_AVISO_HERENCIA} días no entra, pasa a ser tuya.`],
    boton: "Ver la sala", liga: `${appUrl}/${slug}`,
  });
}

export function correoHerenciaPedida(appUrl: string, heredero: string, slug: string, vence: number): Mail {
  const fecha = new Date(vence * 1000).toLocaleDateString("es-MX", { day: "numeric", month: "long", year: "numeric", timeZone: "America/Mexico_City" });
  return correo({
    appUrl, asunto: `Tu sala ${slug}: ${heredero} pidió heredarla`, badge: "⚠️ Tu sala", tono: "red",
    titulo: "Pidieron heredar tu sala",
    cuerpo: `Como pasó un año sin que entraras, ${escapeHtml(heredero)} (a quien nombraste heredero) pidió tu sala. <strong>Si entras antes del ${escapeHtml(fecha)}, se cancela sola</strong> y todo sigue igual. Si no, la sala pasa a ser suya; tu dinero ganado se queda contigo.`,
    lineas: [`${heredero} pidió heredar tu sala.`, `Si entras antes del ${fecha}, se cancela sola. Si no, pasa a ser suya; tu dinero se queda contigo.`],
    boton: "Entrar y conservarla", liga: `${appUrl}/app/monedero`,
  });
}

export function correoTraspasoHecho(appUrl: string, quien: string, slug: string, recibe: boolean, nueva?: string): Mail {
  const link = `${appUrl.replace(/^https?:\/\//, "")}/${slug}`;
  return recibe
    ? correo({
        appUrl, asunto: `${link} ya es tuya`, badge: "🔑 Tu sala", titulo: `${link} ya es tuya`,
        cuerpo: `${escapeHtml(quien)} te pasó su sala. Desde hoy transmites y cobras ahí, con el mismo link de siempre.`,
        lineas: [`${quien} te pasó su sala ${link}.`], boton: "Ir a mi monedero", liga: `${appUrl}/app/monedero`,
      })
    : correo({
        appUrl, asunto: `${link} ahora es de ${quien}`, badge: "🔑 Traspaso hecho", titulo: `${link} ahora es de ${quien}`,
        cuerpo: `La sala ya es de ${escapeHtml(quien)}. Tu dinero ganado se queda contigo, y tienes una sala nueva: <strong>${escapeHtml(appUrl.replace(/^https?:\/\//, ""))}/${escapeHtml(nueva || "")}</strong>.`,
        lineas: [`La sala ${link} ya es de ${quien}.`, `Tu dinero se queda contigo. Tu sala nueva: ${appUrl}/${nueva || ""}`], boton: "Ir a mi monedero", liga: `${appUrl}/app/monedero`,
      });
}

/** Después de un traspaso hecho: avisa a los dos. Nunca lanza. */
export async function avisarTraspasoHecho(env: Env, t: Traspaso, r: Extract<Resultado, { ok: true }>, paraUser: string): Promise<void> {
  try {
    const [de, para] = await Promise.all([
      env.DB.prepare("SELECT name, email FROM users WHERE id = ?").bind(t.de_user).first<{ name: string; email: string }>(),
      env.DB.prepare("SELECT name, email FROM users WHERE id = ?").bind(paraUser).first<{ name: string; email: string }>(),
    ]);
    if (para) await sendEmail(env.RESEND_API_KEY, { to: para.email, ...correoTraspasoHecho(env.APP_URL, de?.name || "Alguien", r.slug, true) });
    if (de) await sendEmail(env.RESEND_API_KEY, { to: de.email, ...correoTraspasoHecho(env.APP_URL, para?.name || "otra persona", r.slug, false, r.nuevaSalaDelQueEntrega) });
  } catch (err) {
    console.error("aviso traspaso", err);
  }
}

/** Cron: herencias cuyo plazo venció sin que el dueño entrara → se ejecutan; traspasos viejos → vencidos. */
export async function revisarTraspasos(env: Env): Promise<{ heredadas: number; vencidos: number }> {
  const ahora = Math.floor(Date.now() / 1000);
  // El dueño volvió a entrar después de que se pidió: la petición se cae.
  await env.DB.prepare(
    `UPDATE traspasos SET estado = 'cancelado', resuelto = ? WHERE tipo = 'herencia' AND estado = 'pendiente'
        AND de_user IN (SELECT id FROM users WHERE COALESCE(last_login, 0) >= traspasos.creado)`
  ).bind(ahora).run();
  const listas = await env.DB.prepare(
    `SELECT t.* FROM traspasos t JOIN users u ON u.id = t.de_user
      WHERE t.tipo = 'herencia' AND t.estado = 'pendiente' AND t.vence <= ? AND t.para_user IS NOT NULL
        AND COALESCE(u.last_login, 0) < t.creado LIMIT 20`
  ).bind(ahora).all<Traspaso>();
  let heredadas = 0;
  for (const t of listas.results) {
    const r = await ejecutarTraspaso(env, t, t.para_user!);
    if (r.ok) { heredadas++; await avisarTraspasoHecho(env, t, r, t.para_user!); }
  }
  const v = await env.DB.prepare("UPDATE traspasos SET estado = 'vencido', resuelto = ? WHERE tipo = 'traspaso' AND estado = 'pendiente' AND vence <= ?").bind(ahora, ahora).run();
  return { heredadas, vencidos: v.meta.changes ?? 0 };
}
