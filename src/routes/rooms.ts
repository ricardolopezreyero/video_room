// RLR
import { Hono } from "hono";
import { currentUser, sessionUid } from "../lib/current-user";
import { gastable, newId, isBlocked, isMuted, type Room, type Session, type User } from "../lib/db";
import { slugify, isNumericSlug, isReservedSlug, nextAvailableSlug, duenoDelSlug } from "../lib/slugs";
import { readUtmCookie } from "../lib/utm";
import { notifyRoomStartingSoon } from "../lib/notify";
import { sendEmail, newFollowerEmail } from "../lib/email";
import { enviarRecibos } from "../lib/recibos";
import { entradaGratis } from "../lib/cortesia";
import { quiereDeFila } from "../lib/correos";
import { estaAdentro } from "../lib/acceso";
import { limpiarAcomodo } from "../durable/room";
import { emitEvent } from "../lib/webhooks";
import { evaluateRelics, viewerMarkFor } from "../lib/status";
import {
  entrySplit, membershipSplit, tipSplit, isPriceOption, isMembershipOption, isTipAmount,
  FAREWELL_TIP_WINDOW_SECONDS, MEMBERSHIP_DAYS, PRICE_OPTIONS_CENTS, MEMBERSHIP_OPTIONS_CENTS, TIP_OPTIONS_CENTS, TIP_PIN_SECONDS,
} from "../lib/pricing";
import { endLiveSession } from "../lib/room-lifecycle";
import type { Env } from "../env";
import { afterResponse } from "../lib/segundo-plano";
import { cobrarConAsientos, asientosAbono } from "../lib/pagos";
import { tramoActual } from "../lib/tarifa";
import { avisarMonedero, avisarBitacora } from "../lib/monedero-vivo";
import { bloquear, quitarBloqueo, esConocido, anotarEntrada, PUERTAS, type Puerta } from "../lib/puerta";
import { genteSinEntrar, mandarInvitacion, guardarFotoInvitacion, MAX_INVITACIONES, ESPERA_ENTRE_INVITACIONES_S } from "../lib/invitar-vivo";

export const rooms = new Hono<{ Bindings: Env }>();

// Respaldo para cuentas creadas antes de que el login asignara sala automáticamente.
rooms.post("/api/rooms", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);

  const existing = await c.env.DB.prepare("SELECT * FROM rooms WHERE owner_id = ?").bind(user.id).first<Room>();
  if (existing) return c.json({ slug: existing.slug });

  const slug = await nextAvailableSlug(c.env.DB);
  await c.env.DB.prepare("INSERT INTO rooms (id, owner_id, slug, title) VALUES (?, ?, ?, ?)")
    .bind(newId("room"), user.id, slug, user.name)
    .run();
  return c.json({ slug });
});

rooms.get("/api/rooms/mine", async (c) => {
  const uid = await sessionUid(c);
  if (!uid) return c.json({ error: "no_session" }, 401);
  // Usuario, sala y conteo de avisos en un solo viaje: el conteo va como
  // subconsulta de la misma fila.
  const [user, room] = await Promise.all([
    currentUser(c),
    c.env.DB.prepare(
      "SELECT rooms.*, (SELECT COUNT(*) FROM notify_me WHERE notify_me.room_id = rooms.id) as notify_count FROM rooms WHERE owner_id = ?"
    ).bind(uid).first<Room & { notify_count: number }>(),
  ]);
  if (!user) return c.json({ error: "no_session" }, 401);
  if (!room) return c.json({ error: "not_found" }, 404);
  // Las primeras salas no tienen fecha de su link (0): cuenta desde que nacieron.
  const ageDays = Math.max(0, Math.floor((Date.now() / 1000 - (room.slug_assigned_at || room.created_at)) / 86400));
  const tramo = await tramoActual(c.env.DB);
  return c.json({
    slug: room.slug,
    is_numeric: isNumericSlug(room.slug),
    age_days: ageDays,
    notify_count: room.notify_count ?? 0,
    price_cents: room.price_cents || 2000,
    membership_cents: room.membership_cents,
    price_options_cents: PRICE_OPTIONS_CENTS,
    membership_options_cents: MEMBERSHIP_OPTIONS_CENTS,
    split: entrySplit(room.price_cents || 2000, tramo),
    membership_split: room.membership_cents ? membershipSplit(room.membership_cents, tramo) : null,
    puerta: room.puerta ?? "libre",
  });
});

const MAX_STARTING_SOON_MINUTES = 24 * 60;

rooms.post("/api/rooms/:slug/notify-starting", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const slug = c.req.param("slug");
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(slug).first<Room>();
  if (!room || room.owner_id !== user.id) return c.json({ error: "forbidden" }, 403);

  const { minutes } = await c.req.json<{ minutes: number }>().catch(() => ({ minutes: NaN }));
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_STARTING_SOON_MINUTES) {
    return c.json({ error: "minutos_invalidos" }, 400);
  }

  const count = await notifyRoomStartingSoon(c.env, room, minutes, user.name, user.avatar_url, user.email);
  return c.json({ ok: true, count });
});

// ---- «Invitar a los que no han entrado» (en vivo, hasta 3 por transmisión) ----
async function invitacionesDe(c: { env: Env }, sessionId: string) {
  const r = await c.env.DB.prepare("SELECT numero, enviados, con_foto, created_at FROM invitaciones_vivo WHERE session_id = ? ORDER BY numero").bind(sessionId).all<{ numero: number; enviados: number; con_foto: number; created_at: number }>();
  return r.results;
}
rooms.get("/api/rooms/:slug/invitar-vivo", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(c.req.param("slug")).first<Room>();
  if (!room || room.owner_id !== user.id) return c.json({ error: "forbidden" }, 403);
  const session = await c.env.DB.prepare("SELECT * FROM sessions WHERE room_id = ? AND status = 'live'").bind(room.id).first<Session>();
  if (!session) return c.json({ en_vivo: false, gente: 0, enviadas: [], restantes: 0, espera: 0 });
  const [gente, enviadas] = await Promise.all([genteSinEntrar(c.env, room, session), invitacionesDe(c, session.id)]);
  const ultima = enviadas.length ? enviadas[enviadas.length - 1].created_at : 0;
  const espera = ultima ? Math.max(0, ultima + ESPERA_ENTRE_INVITACIONES_S - Math.floor(Date.now() / 1000)) : 0;
  return c.json({ en_vivo: true, gente: gente.length, enviadas, restantes: MAX_INVITACIONES - enviadas.length, espera });
});
rooms.post("/api/rooms/:slug/invitar-vivo", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(c.req.param("slug")).first<Room>();
  if (!room || room.owner_id !== user.id) return c.json({ error: "forbidden" }, 403);
  const session = await c.env.DB.prepare("SELECT * FROM sessions WHERE room_id = ? AND status = 'live'").bind(room.id).first<Session>();
  if (!session) return c.json({ error: "no_en_vivo" }, 409);
  const enviadas = await invitacionesDe(c, session.id);
  if (enviadas.length >= MAX_INVITACIONES) return c.json({ error: "ya_son_tres" }, 429);
  const ultima = enviadas.length ? enviadas[enviadas.length - 1].created_at : 0;
  if (ultima && Math.floor(Date.now() / 1000) - ultima < ESPERA_ENTRE_INVITACIONES_S) return c.json({ error: "espera", espera: ultima + ESPERA_ENTRE_INVITACIONES_S - Math.floor(Date.now() / 1000) }, 429);
  const numero = (enviadas.length + 1) as 1 | 2 | 3;
  const body = await c.req.json<{ foto?: string }>().catch(() => ({} as { foto?: string }));
  // El número se aparta primero: dos toques al mismo tiempo no mandan doble.
  try {
    await c.env.DB.prepare("INSERT INTO invitaciones_vivo (id, session_id, room_id, numero) VALUES (?, ?, ?, ?)").bind(newId("inv"), session.id, room.id, numero).run();
  } catch {
    return c.json({ error: "espera", espera: ESPERA_ENTRE_INVITACIONES_S }, 429);
  }
  const fotoUrl = body.foto ? await guardarFotoInvitacion(c.env, session.id, numero, body.foto) : null;
  if (fotoUrl) await c.env.DB.prepare("UPDATE invitaciones_vivo SET con_foto = 1 WHERE session_id = ? AND numero = ?").bind(session.id, numero).run();
  const gente = await genteSinEntrar(c.env, room, session);
  afterResponse(c, mandarInvitacion(c.env, room, session, numero, { name: user.name, avatar_url: user.avatar_url }, fotoUrl, gente));
  return c.json({ ok: true, numero, gente: gente.length, con_foto: !!fotoUrl, restantes: MAX_INVITACIONES - numero });
});
rooms.get("/invitacion-foto/:archivo", async (c) => {
  const archivo = c.req.param("archivo");
  if (!/^[A-Za-z0-9_-]+-[123](-[a-z0-9]{12})?\.jpg$/.test(archivo)) return c.notFound();
  const obj = c.env.MEDIOS ? await c.env.MEDIOS.get(`invitaciones/${archivo}`) : null;
  if (!obj) return c.notFound();
  return new Response(obj.body, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=604800" } });
});

rooms.post("/api/rooms/:slug/rename", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const slug = c.req.param("slug");
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(slug).first<Room>();
  if (!room || room.owner_id !== user.id) return c.json({ error: "forbidden" }, 403);

  const { new_slug: rawSlug } = await c.req.json<{ new_slug: string }>().catch(() => ({ new_slug: "" }));
  const newSlug = slugify(rawSlug ?? "");
  if (!newSlug) return c.json({ error: "slug_invalido" }, 400);
  if (newSlug === slug) return c.json({ error: "mismo_slug" }, 400);
  if (isNumericSlug(newSlug)) return c.json({ error: "slug_numerico_reservado" }, 400);
  if (isReservedSlug(newSlug)) return c.json({ error: "slug_reservado" }, 400);

  // Ocupado si es la sala de otro o una URL que otro tuvo (sus QR siguen en
  // la calle). Una URL que ESTA sala tuvo antes sí se puede recuperar.
  const dueno = await duenoDelSlug(c.env.DB, newSlug);
  if (dueno && dueno !== room.id) return c.json({ error: "slug_ocupado" }, 400);
  // Freno contra el acaparamiento de nombres: 5 cambios por día bastan para
  // corregir un error de dedo; nadie necesita más.
  const cambiosHoy = await c.env.DB.prepare("SELECT COUNT(*) as n FROM slug_aliases WHERE room_id = ? AND since > unixepoch() - 86400").bind(room.id).first<{ n: number }>();
  if ((cambiosHoy?.n ?? 0) >= 5) return c.json({ error: "demasiados_cambios" }, 429);

  // La URL anterior no se libera: queda como alias de esta sala para siempre
  // (301). Un link impreso, un QR pegado en una puerta, un marcador viejo:
  // todos siguen llegando.
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM slug_aliases WHERE slug = ?").bind(newSlug),
    c.env.DB.prepare("UPDATE rooms SET slug = ?, slug_assigned_at = unixepoch() WHERE id = ?").bind(newSlug, room.id),
    c.env.DB.prepare("INSERT OR REPLACE INTO slug_aliases (slug, room_id) VALUES (?, ?)").bind(slug, room.id),
  ]);

  return c.json({ ok: true, slug: newSlug, anterior: slug });
});

rooms.post("/api/rooms/:slug/start", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const slug = c.req.param("slug");
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(slug).first<Room>();
  if (!room || room.owner_id !== user.id) return c.json({ error: "forbidden" }, 403);

  const live = await c.env.DB.prepare("SELECT * FROM sessions WHERE room_id = ? AND status = 'live'")
    .bind(room.id)
    .first<Session>();

  // Tres caminos llegan a una sesión: ya había una viva, se crea aquí, o se
  // perdió la carrera contra otro «Transmitir» (índice único: solo una viva
  // por sala). Ninguno contesta «listo» sin que la sala (el Durable Object)
  // confirme el arranque de ESA sesión; repetirlo no borra nada.
  let sessionId = live?.id ?? "";
  let propia = false;
  if (!sessionId) {
    sessionId = newId("sess");
    try {
      await c.env.DB.prepare("INSERT INTO sessions (id, room_id, status) VALUES (?, ?, 'live')").bind(sessionId, room.id).run();
      propia = true;
    } catch (err) {
      const ganadora = await c.env.DB.prepare("SELECT id FROM sessions WHERE room_id = ? AND status = 'live'").bind(room.id).first<{ id: string }>();
      if (!ganadora) throw err;
      sessionId = ganadora.id;
    }
  }

  const stub = c.env.ROOM_DO.get(c.env.ROOM_DO.idFromName(room.id));
  const arranco = await stub.fetch("https://do/start", { method: "POST", body: JSON.stringify({ sessionId }) }).then((r) => r.ok, () => false);
  if (arranco) {
    // Queda anotado que la sala confirmó. Si la fila ya no está viva (otro
    // intento la borró porque a él la sala no le contestó), no hay sesión.
    const r = await c.env.DB.prepare("UPDATE sessions SET arrancada_at = COALESCE(arrancada_at, unixepoch()) WHERE id = ? AND status = 'live'").bind(sessionId).run();
    if (!r.meta.changes) return c.json({ error: "no_arranco" }, 502);
  } else {
    // La sala no confirmó. Quien creó la fila la borra para que no quede «en
    // vivo» a medias, pero solo si nadie más la confirmó entre tanto (si
    // alguien alcanzó a entrar ya no se puede borrar: se cierra).
    if (propia) {
      await c.env.DB.prepare("DELETE FROM sessions WHERE id = ? AND status = 'live' AND arrancada_at IS NULL").bind(sessionId).run()
        .catch(() => c.env.DB.prepare("UPDATE sessions SET status = 'ended', ended_at = unixepoch() WHERE id = ? AND status = 'live' AND arrancada_at IS NULL").bind(sessionId).run());
    }
    const confirmada = await c.env.DB.prepare("SELECT 1 FROM sessions WHERE id = ? AND status = 'live' AND arrancada_at IS NOT NULL").bind(sessionId).first();
    if (!confirmada) return c.json({ error: "no_arranco" }, 502);
  }

  // El aviso «ya está en vivo» (correo, notificación y room.live) no sale
  // aquí: sale cuando el creador de verdad publica video (ver /publish).
  return c.json({ session_id: sessionId });
});

rooms.post("/api/rooms/:slug/stop", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const slug = c.req.param("slug");
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(slug).first<Room>();
  if (!room || room.owner_id !== user.id) return c.json({ error: "forbidden" }, 403);

  const live = await c.env.DB.prepare("SELECT * FROM sessions WHERE room_id = ? AND status = 'live'")
    .bind(room.id)
    .first<Session>();
  if (!live) return c.json({ error: "no_live_session" }, 400);

  const summary = await endLiveSession(c.env, room, live, (p) => afterResponse(c, p));
  return c.json(summary);
});

rooms.get("/api/rooms/:slug/status", async (c) => {
  const slug = c.req.param("slug");
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(slug).first<Room>();
  if (!room) return c.json({ error: "not_found" }, 404);
  const live = await c.env.DB.prepare("SELECT * FROM sessions WHERE room_id = ? AND status = 'live'")
    .bind(room.id)
    .first<Session>();
  return c.json({ room, live_session: live ?? null });
});

// Compra o renovación del pase de entrada (precio del creador; reparto en src/lib/pricing.ts)
rooms.post("/api/rooms/:slug/pass", async (c) => {
  // Es el paso entre "Entrar" y el video: cada viaje a la base aquí es espera
  // visible. Las lecturas salen en paralelo por rondas, y lo que no cambia la
  // respuesta (recibo, webhook) sale después de responder.
  const slug = c.req.param("slug");
  const [user, room, body] = await Promise.all([
    currentUser(c),
    c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(slug).first<Room>(),
    c.req.json<{ device_id?: string; renovar?: boolean; price_cents?: number; solo_gratis?: boolean } | null>().catch(() => null),
  ]);
  if (!user) return c.json({ error: "no_session" }, 401);
  if (!room) return c.json({ error: "not_found" }, 404);
  const device_id = (typeof body?.device_id === "string" && body.device_id.slice(0, 100)) || "web";
  const now = Math.floor(Date.now() / 1000);
  const esOwner = user.id === room.owner_id;

  // Sesión en vivo + pase vigente (misma fila), bloqueo, membresía y el
  // correo del creador (para la cortesía): una ronda.
  const [session, blocked, membership, owner] = await Promise.all([
    c.env.DB.prepare(
      `SELECT s.*, p.expires_at as pass_expires FROM sessions s
       LEFT JOIN passes p ON p.session_id = s.id AND p.user_id = ? AND p.expires_at > ?
       WHERE s.room_id = ? AND s.status = 'live' ORDER BY p.expires_at DESC LIMIT 1`
    ).bind(user.id, now, room.id).first<Session & { pass_expires: number | null }>(),
    esOwner ? Promise.resolve(false) : isBlocked(c.env.DB, room.id, user.id),
    esOwner
      ? Promise.resolve(null)
      : c.env.DB.prepare(
          "SELECT id, expires_at FROM memberships WHERE room_id = ? AND user_id = ? AND expires_at > ? ORDER BY expires_at DESC LIMIT 1"
        ).bind(room.id, user.id, now).first<{ id: string; expires_at: number }>(),
    c.env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(room.owner_id).first<{ email: string }>(),
  ]);
  if (!session) return c.json({ error: "sala_cerrada" }, 400);
  if (blocked) return c.json({ error: "bloqueado" }, 403);
  // Renovar: en los últimos 10 minutos de la hora se puede comprar la
  // siguiente, que empieza donde termina esta (no se pierde ni un minuto).
  const renovando = !!session.pass_expires && !!body?.renovar && session.pass_expires - now <= 600;
  if (session.pass_expires && !renovando) return c.json({ ok: true, expires_at: session.pass_expires, charged: false });

  const stub = c.env.ROOM_DO.get(c.env.ROOM_DO.idFromName(room.id));
  const passId = newId("pass");
  const expiresAt = renovando ? session.pass_expires! + 3600 : now + 3600;
  // De dónde vino (UTM atados a ESTA sala): va en toda entrada, pagada o no,
  // para que las analíticas del creador cuenten a todos los que llegaron.
  const utm = readUtmCookie(c, slug);
  const utmCols = [utm.utm_source ?? null, utm.utm_medium ?? null, utm.utm_campaign ?? null, utm.utm_content ?? null, utm.utm_term ?? null];

  if (esOwner) {
    // el creador entra gratis a su propia sala
    await c.env.DB.prepare(
      "INSERT INTO passes (id, session_id, user_id, expires_at, device_id, amount_cents, creator_cents, utm_source, utm_medium, utm_campaign, utm_content, utm_term) VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?)"
    ).bind(passId, session.id, user.id, expiresAt, device_id, ...utmCols).run();
    return c.json({ ok: true, expires_at: expiresAt, charged: false });
  }

  // Miembro vigente (ya pagó el mes) o cortesía de la casa (sala de una cuenta
  // de cortesía, o quien entra lo es): entra sin pagar la hora. Se registra el
  // pase igual (cuenta como entrada en estadísticas, con $0); no se mueve
  // dinero, así que no hay recibo.
  const cortesia = !membership && entradaGratis(owner?.email, user.email);

  // `solo_gratis`: lo mandan los reintentos automáticos de la pantalla (volver
  // tras un corte, renovar una hora de miembro o cortesía). Con eso el servidor
  // NUNCA cobra ni forma a nadie en la sala de espera: si hasta aquí no se
  // resolvió gratis (pase vigente, dueño) ni lo resuelve la membresía o la
  // cortesía, contesta que hay que pagar y la persona decide con su dedo.
  if (body?.solo_gratis === true && !membership && !cortesia) return c.json({ error: "requiere_pago", price_cents: room.price_cents || 2000 }, 409);

  // La puerta: con sala de espera, los conocidos pasan directo y los demás
  // esperan a que el creador los deje pasar. Nadie paga mientras espera.
  let paso: "libre" | "conocido" | "admitido" = "libre";
  if (!renovando && room.puerta === "espera" && !membership && !cortesia) {
    if (await esConocido(c.env.DB, room.owner_id, user.email)) paso = "conocido";
    else {
      const sol = await c.env.DB.prepare("SELECT estado FROM solicitudes WHERE session_id = ? AND user_id = ?").bind(session.id, user.id).first<{ estado: string }>();
      if (sol?.estado === "admitida") paso = "admitido";
      else if (sol && sol.estado !== "pendiente") return c.json({ error: "no_paso" }, 403);
      else {
        await c.env.DB.prepare("INSERT OR IGNORE INTO solicitudes (id, room_id, session_id, user_id) VALUES (?, ?, ?, ?)").bind(newId("sol"), room.id, session.id, user.id).run();
        await stub.fetch("https://do/espera-poner", {
          method: "POST",
          body: JSON.stringify({ uid: user.id, nombre: user.name, avatar_url: user.avatar_url ?? null, email: user.email, conocido: false, at: now }),
        });
        return c.json({ ok: false, error: "en_espera", price_cents: room.price_cents || 2000 }, 202);
      }
    }
  }
  const entrada = (como: "pago" | "miembro" | "cortesia", pagado: number) =>
    anotarEntrada(c.env, { session_id: session.id, user_id: user.id, room_id: room.id, room_slug: room.slug, owner_id: room.owner_id, como, paso, nombre: user.name, email: user.email, avatar_url: user.avatar_url ?? null, pagado_cents: pagado, transmision_at: session.started_at })
      .then((fila) => afterResponse(c, avisarBitacora(c.env, room.owner_id, { type: "entrada", fila })))
      .catch((err) => console.error("asistencia", err));

  if (membership || cortesia) {
    await Promise.all([
      c.env.DB.prepare(
        "INSERT INTO passes (id, session_id, user_id, expires_at, device_id, amount_cents, creator_cents, utm_source, utm_medium, utm_campaign, utm_content, utm_term) VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?)"
      ).bind(passId, session.id, user.id, expiresAt, device_id, ...utmCols).run(),
      stub.fetch("https://do/entrada", { method: "POST", body: JSON.stringify({ name: user.name, creator_cents: 0, member: !!membership, cortesia }) }),
      entrada(membership ? "miembro" : "cortesia", 0),
    ]);
    return c.json({ ok: true, expires_at: expiresAt, charged: false, member: !!membership, cortesia });
  }

  const price = room.price_cents || 2000;
  // Si el navegador dice qué precio vio, se cobra ese o nada: si el creador
  // lo cambió en medio, se le enseña el nuevo antes de cobrar.
  if (typeof body?.price_cents === "number" && body.price_cents !== price) return c.json({ error: "precio_cambio", price_cents: price }, 409);
  // Sin señal no se cobra: la sesión puede estar «en vivo» y el creador no
  // estar publicando (aún no da permiso a su cámara, o se le fue el internet y
  // la sala lo está esperando). Se le pregunta a la sala; si no hay video, o
  // si la sala ni contesta (tampoco podría dárselo), nadie paga: vale más un
  // «vuelve en un momento» que un cobro sin nada que ver. Miembros, cortesías
  // y quien ya tiene su hora no pasan por aquí.
  const [tramo, senal] = await Promise.all([
    tramoActual(c.env.DB),
    stub.fetch("https://do/sfu-session").then((r) => (r.ok ? r.json<{ senal?: boolean; sessionId?: string | null }>() : null)).catch((err) => { console.error("do/sfu-session", err); return null; }),
  ]);
  // La señal tiene que ser la de ESTA transmisión: si la sala ya va en otra
  // (o en ninguna), lo que se iba a cobrar ya no existe.
  if (!senal?.senal || senal.sessionId !== session.id) return c.json({ error: "sin_senal", price_cents: price }, 409);
  const split = entrySplit(price, tramo);
  if (gastable(user) < price) return c.json({ error: "saldo_insuficiente", price_cents: price, gastable_cents: gastable(user) }, 402);

  // Idem key atada a sesión+usuario+ventana: dos clics dobles chocan en esta
  // llave y solo uno se cobra. Al renovar, la llave es la hora que se compra.
  // Además, el cobro exige en el mismo instante que no haya ya otro pase que
  // cubra esa hora (la ventana de reloj sola no basta en el borde).
  const llave = renovando ? `renovar:${session.id}:${user.id}:${session.pass_expires}` : `entrada:${session.id}:${user.id}:${Math.floor(now / 30)}`;
  // Cobro, abono al creador y pase: una sola transacción.
  const cobro = await cobrarConAsientos(c.env.DB, {
    userId: user.id, amountCents: price, type: "entrada", refId: passId, idemKey: llave,
    // En el mismo instante del cobro: que no haya ya otro pase para esa hora y
    // que la transmisión siga viva (pudo terminar entre que se leyó y ahora;
    // nadie paga una hora de algo que ya cerró). Vale igual al renovar.
    condicion: {
      sql: "NOT EXISTS (SELECT 1 FROM passes WHERE session_id = ? AND user_id = ? AND expires_at > ?) AND EXISTS (SELECT 1 FROM sessions WHERE id = ? AND room_id = ? AND status = 'live')",
      binds: [session.id, user.id, renovando ? session.pass_expires! : now, session.id, room.id],
    },
    despues: (ldg) => [
      ...asientosAbono(c.env.DB, { userId: room.owner_id, cents: split.creator, type: "ganancia_entrada", refId: passId, idemKey: `ganancia_entrada:${passId}`, field: "creator_balance_cents", siLedger: ldg }),
      c.env.DB.prepare(
        `INSERT INTO passes (id, session_id, user_id, expires_at, device_id, amount_cents, creator_cents, utm_source, utm_medium, utm_campaign, utm_content, utm_term)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM ledger WHERE id = ?)`
      ).bind(passId, session.id, user.id, expiresAt, device_id, price, split.creator, ...utmCols, ldg),
    ],
  });
  if (!cobro.ok) {
    const racedPass = await c.env.DB.prepare(
      "SELECT id, expires_at FROM passes WHERE session_id = ? AND user_id = ? AND expires_at > ? ORDER BY expires_at DESC LIMIT 1"
    ).bind(session.id, user.id, now).first<{ id: string; expires_at: number }>();
    // La transmisión terminó justo antes del cobro: no se cobró nada.
    const sigue = await c.env.DB.prepare("SELECT 1 FROM sessions WHERE id = ? AND status = 'live'").bind(session.id).first();
    if (!sigue) return c.json({ error: "sala_cerrada" }, 400);
    if (racedPass) return c.json({ ok: true, expires_at: racedPass.expires_at, charged: false });
    return c.json({ error: "no_procesado" }, 500);
  }
  await entrada("pago", price);

  // Aviso a la sala (el creador ve caer el dinero) y hitos que esta entrada
  // pudo desbloquear: para el espectador (primera entrada, madrugador, fiel)
  // y para el creador (primer peso). Todo a la vez.
  // Y al monedero abierto del creador, donde esté: el peso sube en vivo.
  afterResponse(c, avisarMonedero(c.env, room.owner_id, { tipo: "entrada", cents: split.creator, monto_cents: price, nombre: user.name, avatar_url: user.avatar_url ?? null, mensaje: "", email: user.email, sala: room.slug }));
  // El dinero ya se movió: nada de aquí puede convertir el cobro en un error.
  const [, newRelics] = await Promise.all([
    stub.fetch("https://do/entrada", { method: "POST", body: JSON.stringify({ name: user.name, creator_cents: split.creator }) }).catch((err) => console.error("do/entrada", err)),
    evaluateRelics(c.env, user.id, { sessionId: session.id }).catch((err) => { console.error("reliquias", err); return []; }),
    evaluateRelics(c.env, room.owner_id, { sessionId: session.id }).catch((err) => { console.error("reliquias", err); return []; }),
  ]);

  // Recibos a las dos partes (mismo folio, mismo segundo) y aviso al creador
  // por webhook, después de responder: el pase ya quedó cobrado y guardado, y
  // quien entra no tiene por qué esperar a un correo para ver el video.
  afterResponse(c, (async () => {
    await enviarRecibos(c.env, {
      tipo: "entrada",
      id: passId,
      at: now,
      amountCents: price,
      creatorCents: split.creator,
      room,
      viewer: { name: user.name, email: user.email, avatarUrl: user.avatar_url, balanceAfterCents: user.balance_cents - price },
      session: { started_at: session.started_at, ended_at: session.ended_at },
      expiresAt,
    });
    try {
      await emitEvent(c.env, room.owner_id, "viewer.entered", {
        session_id: session.id,
        viewer: { id: user.id, name: user.name },
        amount_cents: price,
        creator_cut_cents: split.creator,
        expires_at: expiresAt,
      });
    } catch (err) {
      console.error("viewer.entered", err);
    }
  })());

  return c.json({ ok: true, expires_at: expiresAt, charged: true, new_relics: newRelics.map(({ code, name, icon, how }) => ({ code, name, icon, how })) });
});

const TIP_SESSION_CAP_CENTS = 200000;

rooms.post("/api/rooms/:slug/tip", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const slug = c.req.param("slug");
  const { amount_cents, message, llave } = ((await c.req.json<{ amount_cents: number; message?: string; llave?: string } | null>().catch(() => null)) ?? { amount_cents: 0, message: "" });
  if (!isTipAmount(amount_cents)) return c.json({ error: "monto_invalido", opciones: TIP_OPTIONS_CENTS }, 400);
  // `llave` (opcional) la manda el navegador, una por intento: si la respuesta
  // se pierde y reintenta con la misma, no se cobra dos veces.
  if (llave !== undefined && (typeof llave !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(llave))) return c.json({ error: "llave_invalida" }, 400);

  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(slug).first<Room>();
  if (!room) return c.json({ error: "not_found" }, 404);
  // Propina de despedida: la sala puede haber cerrado hace un momento y el
  // espectador todavía quiere agradecer — vale la última sesión si terminó
  // hace menos de 10 minutos.
  const session = await c.env.DB.prepare(
    "SELECT * FROM sessions WHERE room_id = ? AND (status = 'live' OR ended_at >= ?) ORDER BY started_at DESC LIMIT 1"
  ).bind(room.id, Math.floor(Date.now() / 1000) - FAREWELL_TIP_WINDOW_SECONDS).first<Session>();
  if (!session) return c.json({ error: "sala_cerrada" }, 400);
  if (user.id === room.owner_id) return c.json({ error: "es_tu_sala" }, 400);
  // Bloqueado no manda (ni dinero ni mensaje); silenciado sí manda dinero,
  // pero su mensaje no llega a nadie, igual que sus comentarios.
  const [blocked, muted] = await Promise.all([isBlocked(c.env.DB, room.id, user.id), isMuted(c.env.DB, room.id, user.id)]);
  if (blocked) return c.json({ error: "bloqueado" }, 403);

  // El tope va antes que el saldo: a nadie se le pide recargar para mandar
  // algo que de todos modos no iba a pasar.
  const sumaPropinas = "SELECT COALESCE(SUM(amount_cents), 0) as total FROM tips WHERE session_id = ? AND from_user = ?";
  const alreadyTipped = await c.env.DB.prepare(sumaPropinas).bind(session.id, user.id).first<{ total: number }>();
  if ((alreadyTipped?.total ?? 0) + amount_cents > TIP_SESSION_CAP_CENTS) {
    return c.json({ error: "limite_propinas_alcanzado" }, 400);
  }
  if (gastable(user) < amount_cents) return c.json({ error: "saldo_insuficiente", gastable_cents: gastable(user) }, 402);

  const tipId = newId("tip");
  const creatorCut = tipSplit(amount_cents).creator;
  const now = Math.floor(Date.now() / 1000);
  const texto = muted ? "" : (message ?? "").trim().slice(0, 140);
  // Cobro, abono (llega completo: 0 % para la casa, ver pricing.ts) y la
  // propina: una sola transacción, y el tope por transmisión se revisa en el
  // mismo instante del cobro (dos envíos a la vez no lo brincan).
  const cobro = await cobrarConAsientos(c.env.DB, {
    userId: user.id, amountCents: amount_cents, type: "propina_enviada", refId: tipId,
    idemKey: llave ? `propina_env:${user.id}:${llave}` : `propina_env:${tipId}`,
    condicion: { sql: `(${sumaPropinas}) + ? <= ?`, binds: [session.id, user.id, amount_cents, TIP_SESSION_CAP_CENTS] },
    despues: (ldg) => [
      ...asientosAbono(c.env.DB, { userId: room.owner_id, cents: creatorCut, type: "propina_recibida", refId: tipId, idemKey: `propina_rec:${tipId}`, field: "creator_balance_cents", siLedger: ldg }),
      c.env.DB.prepare(
        "INSERT INTO tips (id, session_id, from_user, to_user, amount_cents, message, kind) SELECT ?, ?, ?, ?, ?, ?, 'tip' WHERE EXISTS (SELECT 1 FROM ledger WHERE id = ?)"
      ).bind(tipId, session.id, user.id, room.owner_id, amount_cents, texto, ldg),
    ],
  });
  if (!cobro.ok) {
    if (cobro.motivo === "duplicado") return c.json({ ok: true, duplicado: true, creator_cut_cents: creatorCut, new_relics: [] });
    const total = await c.env.DB.prepare(sumaPropinas).bind(session.id, user.id).first<{ total: number }>();
    if ((total?.total ?? 0) + amount_cents > TIP_SESSION_CAP_CENTS) return c.json({ error: "limite_propinas_alcanzado" }, 400);
    return c.json({ error: "no_procesado" }, 500);
  }

  afterResponse(c, avisarMonedero(c.env, room.owner_id, { tipo: "propina", cents: creatorCut, monto_cents: amount_cents, nombre: user.name, avatar_url: user.avatar_url ?? null, mensaje: texto, email: user.email, sala: room.slug }));
  const stub = c.env.ROOM_DO.get(c.env.ROOM_DO.idFromName(room.id));
  // El dinero ya se movió: nada de aquí puede convertir el envío en un error.
  if (session.status === "live") {
    // Si trae mensaje, queda fijado arriba del chat un minuto, gratis: el
    // gesto de mandar dinero ya es suficiente para que todos lo vean.
    await stub.fetch("https://do/tip", {
      method: "POST",
      body: JSON.stringify({ from: user.name, avatar_url: user.avatar_url, amount_cents, creator_cents: creatorCut, message: texto, pin_until: texto ? Date.now() + TIP_PIN_SECONDS * 1000 : null }),
    }).catch((err) => console.error("do/tip", err));
  }
  afterResponse(c, emitEvent(c.env, room.owner_id, "tip.received", {
    session_id: session.id,
    from: { id: user.id, name: user.name },
    amount_cents,
    creator_cut_cents: creatorCut,
    message: texto,
  }));
  const [newRelics] = await Promise.all([
    evaluateRelics(c.env, user.id, { sessionId: session.id }).catch((err) => { console.error("reliquias", err); return []; }),
    evaluateRelics(c.env, room.owner_id, { sessionId: session.id }).catch((err) => { console.error("reliquias", err); return []; }),
  ]);
  // Recibos a las dos partes, mismo folio, después de responder.
  afterResponse(c, enviarRecibos(c.env, {
    tipo: session.status === "live" ? "propina" : "despedida",
    id: tipId,
    at: now,
    amountCents: amount_cents,
    creatorCents: creatorCut,
    room,
    viewer: { name: user.name, email: user.email, avatarUrl: user.avatar_url, balanceAfterCents: gastable(user) - amount_cents },
    session: { started_at: session.started_at, ended_at: session.ended_at },
    message: texto,
  }));

  return c.json({ ok: true, creator_cut_cents: creatorCut, new_relics: newRelics.map(({ code, name, icon, how }) => ({ code, name, icon, how })) });
});

// Membresía mensual: 30 días entrando sin pagar la hora. Se cobra una vez,
// del dinero gastable; la casa se queda 1 de cada 5 pesos, como en la puerta.
rooms.post("/api/rooms/:slug/membership", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const slug = c.req.param("slug");
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(slug).first<Room>();
  if (!room) return c.json({ error: "not_found" }, 404);
  if (!room.membership_cents) return c.json({ error: "sin_membresia" }, 400);
  if (user.id === room.owner_id) return c.json({ error: "es_tu_sala" }, 400);
  if (await isBlocked(c.env.DB, room.id, user.id)) return c.json({ error: "bloqueado" }, 403);
  const now = Math.floor(Date.now() / 1000);
  const current = await c.env.DB.prepare(
    "SELECT expires_at FROM memberships WHERE room_id = ? AND user_id = ? AND expires_at > ? ORDER BY expires_at DESC LIMIT 1"
  ).bind(room.id, user.id, now).first<{ expires_at: number }>();
  if (current) return c.json({ ok: true, already: true, expires_at: current.expires_at });
  const price = room.membership_cents;
  const pedido = (await c.req.json<{ price_cents?: number } | null>().catch(() => null))?.price_cents;
  if (typeof pedido === "number" && pedido !== price) return c.json({ error: "precio_cambio", price_cents: price }, 409);
  if (gastable(user) < price) return c.json({ error: "saldo_insuficiente", price_cents: price, gastable_cents: gastable(user) }, 402);

  const id = newId("mem");
  const split = membershipSplit(price, await tramoActual(c.env.DB));
  const expiresAt = now + MEMBERSHIP_DAYS * 86400;
  // Cobro, abono y membresía en una sola transacción, y solo si en ese mismo
  // instante no hay otra membresía vigente: dos toques no pagan dos meses.
  const cobro = await cobrarConAsientos(c.env.DB, {
    userId: user.id, amountCents: price, type: "membresia", refId: id, idemKey: `membresia:${id}`,
    condicion: { sql: "NOT EXISTS (SELECT 1 FROM memberships WHERE room_id = ? AND user_id = ? AND expires_at > ?)", binds: [room.id, user.id, now] },
    despues: (ldg) => [
      ...asientosAbono(c.env.DB, { userId: room.owner_id, cents: split.creator, type: "ganancia_membresia", refId: id, idemKey: `ganancia_membresia:${id}`, field: "creator_balance_cents", siLedger: ldg }),
      c.env.DB.prepare(
        "INSERT INTO memberships (id, room_id, user_id, price_cents, creator_cents, expires_at) SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM ledger WHERE id = ?)"
      ).bind(id, room.id, user.id, price, split.creator, expiresAt, ldg),
    ],
  });
  if (!cobro.ok) {
    const ganadora = await c.env.DB.prepare(
      "SELECT expires_at FROM memberships WHERE room_id = ? AND user_id = ? AND expires_at > ? ORDER BY expires_at DESC LIMIT 1"
    ).bind(room.id, user.id, now).first<{ expires_at: number }>();
    if (ganadora) return c.json({ ok: true, already: true, expires_at: ganadora.expires_at });
    return c.json({ error: "no_procesado" }, 500);
  }
  afterResponse(c, avisarMonedero(c.env, room.owner_id, { tipo: "membresia", cents: split.creator, monto_cents: price, nombre: user.name, avatar_url: user.avatar_url ?? null, mensaje: "", email: user.email, sala: room.slug }));
  afterResponse(c, emitEvent(c.env, room.owner_id, "tip.received", {
    kind: "membership", from: { id: user.id, name: user.name }, amount_cents: price, creator_cut_cents: split.creator, expires_at: expiresAt,
  }));
  // Recibos a las dos partes, mismo folio, después de responder. La sesión
  // en vivo (si la hay) se busca allá, fuera del camino de la respuesta.
  afterResponse(c, enviarRecibos(c.env, {
    tipo: "membresia",
    id,
    at: now,
    amountCents: price,
    creatorCents: split.creator,
    room,
    viewer: { name: user.name, email: user.email, avatarUrl: user.avatar_url, balanceAfterCents: gastable(user) - price },
    expiresAt,
  }));
  return c.json({ ok: true, expires_at: expiresAt, charged: true });
});

// Lo que el espectador necesita saber antes de pagar: precio, si hay
// membresía y si ya es miembro.
rooms.get("/api/rooms/:slug/offer", async (c) => {
  const slug = c.req.param("slug");
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(slug).first<Room>();
  if (!room) return c.json({ error: "not_found" }, 404);
  const [user, owner] = await Promise.all([
    currentUser(c),
    c.env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(room.owner_id).first<{ email: string }>(),
  ]);
  let memberUntil: number | null = null;
  if (user) {
    const m = await c.env.DB.prepare(
      "SELECT expires_at FROM memberships WHERE room_id = ? AND user_id = ? AND expires_at > unixepoch() ORDER BY expires_at DESC LIMIT 1"
    ).bind(room.id, user.id).first<{ expires_at: number }>();
    memberUntil = m?.expires_at ?? null;
  }
  const cortesia = entradaGratis(owner?.email, user?.email);
  return c.json({
    price_cents: cortesia ? 0 : room.price_cents || 2000,
    cortesia,
    membership_cents: cortesia ? null : room.membership_cents,
    tip_options_cents: TIP_OPTIONS_CENTS,
    member_until: memberUntil,
  });
});

// El creador decide cuánto cobra. Opciones acotadas: precios claros, sin
// decimales raros, y el reparto siempre a la vista en el monedero.
rooms.post("/api/rooms/:slug/settings", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const slug = c.req.param("slug");
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(slug).first<Room>();
  if (!room || room.owner_id !== user.id) return c.json({ error: "forbidden" }, 403);
  const body = await c.req.json<{ price_cents?: number; membership_cents?: number | null; puerta?: Puerta }>().catch(() => ({} as { price_cents?: number; membership_cents?: number | null; puerta?: Puerta }));
  const puerta = body.puerta ?? room.puerta ?? "libre";
  if (!PUERTAS.includes(puerta)) return c.json({ error: "puerta_invalida", allowed: PUERTAS }, 400);
  const price = body.price_cents ?? room.price_cents;
  if (!isPriceOption(price)) return c.json({ error: "precio_invalido", allowed: PRICE_OPTIONS_CENTS }, 400);
  const membership = body.membership_cents === undefined ? room.membership_cents : body.membership_cents;
  if (membership !== null && !isMembershipOption(membership)) return c.json({ error: "membresia_invalida", allowed: MEMBERSHIP_OPTIONS_CENTS }, 400);
  // La meta de propinas se retiró (pedir no es nuestro estilo); la columna queda en cero.
  await c.env.DB.prepare("UPDATE rooms SET price_cents = ?, membership_cents = ?, puerta = ?, tip_goal_cents = NULL WHERE id = ?").bind(price, membership, puerta, room.id).run();
  // Si abre la puerta mientras hay gente esperando, pasan todos.
  if (puerta === "libre" && room.puerta === "espera") afterResponse(c, dejarPasarATodos(c.env, room));
  return c.json({ ok: true, price_cents: price, membership_cents: membership, puerta, split: entrySplit(price, await tramoActual(c.env.DB)), membership_split: membership ? membershipSplit(membership, await tramoActual(c.env.DB)) : null });
});

// ── Sala de espera: el creador ve quién toca y decide ──
async function dejarPasarATodos(env: Env, room: Room): Promise<number> {
  const stub = env.ROOM_DO.get(env.ROOM_DO.idFromName(room.id));
  const { lista } = await (await stub.fetch("https://do/espera")).json<{ lista: { uid: string }[] }>();
  const live = await env.DB.prepare("SELECT id FROM sessions WHERE room_id = ? AND status = 'live'").bind(room.id).first<{ id: string }>();
  if (!live || !lista.length) return 0;
  await env.DB.prepare("UPDATE solicitudes SET estado = 'admitida', resuelta_at = unixepoch() WHERE session_id = ? AND estado = 'pendiente'").bind(live.id).run();
  await Promise.all(lista.map((e) => stub.fetch("https://do/espera-quitar", { method: "POST", body: JSON.stringify({ uid: e.uid, decision: "pasa" }) })));
  return lista.length;
}

rooms.get("/api/rooms/:slug/espera", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(c.req.param("slug")).first<Room>();
  if (!room || room.owner_id !== user.id) return c.json({ error: "forbidden" }, 403);
  const stub = c.env.ROOM_DO.get(c.env.ROOM_DO.idFromName(room.id));
  return c.json(await (await stub.fetch("https://do/espera")).json(), 200, { "Cache-Control": "no-store" });
});

rooms.post("/api/rooms/:slug/espera", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(c.req.param("slug")).first<Room>();
  if (!room || room.owner_id !== user.id) return c.json({ error: "forbidden" }, 403);
  const { user_id, accion } = await c.req.json<{ user_id: string; accion: "pasar" | "negar" | "bloquear" }>().catch(() => ({ user_id: "", accion: "" as never }));
  if (!["pasar", "negar", "bloquear"].includes(accion)) return c.json({ error: "accion_invalida" }, 400);
  if (accion === "pasar" && user_id === "todos") return c.json({ ok: true, pasaron: await dejarPasarATodos(c.env, room) });
  if (!user_id || user_id === user.id) return c.json({ error: "user_id_requerido" }, 400);
  const live = await c.env.DB.prepare("SELECT id FROM sessions WHERE room_id = ? AND status = 'live'").bind(room.id).first<{ id: string }>();
  const stub = c.env.ROOM_DO.get(c.env.ROOM_DO.idFromName(room.id));
  if (accion === "bloquear") {
    await bloquear(c.env, room.owner_id, user_id, { room_id: room.id, room_slug: room.slug, session_id: live?.id ?? null, origen: "espera" });
    return c.json({ ok: true });
  }
  if (live) {
    await c.env.DB.prepare("UPDATE solicitudes SET estado = ?, resuelta_at = unixepoch() WHERE session_id = ? AND user_id = ?")
      .bind(accion === "pasar" ? "admitida" : "rechazada", live.id, user_id).run();
  }
  await stub.fetch("https://do/espera-quitar", { method: "POST", body: JSON.stringify({ uid: user_id, decision: accion === "pasar" ? "pasa" : "no" }) });
  return c.json({ ok: true });
});

const MAX_COMMENT_LENGTH = 240;

rooms.post("/api/rooms/:slug/comment", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const slug = c.req.param("slug");
  const { text } = await c.req.json<{ text: string }>().catch(() => ({ text: "" }));
  const body = (text ?? "").trim().slice(0, MAX_COMMENT_LENGTH);
  if (!body) return c.json({ error: "vacio" }, 400);

  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(slug).first<Room>();
  if (!room) return c.json({ error: "not_found" }, 404);
  const session = await c.env.DB.prepare("SELECT * FROM sessions WHERE room_id = ? AND status = 'live'")
    .bind(room.id)
    .first<Session>();
  if (!session) return c.json({ error: "sala_cerrada" }, 400);

  if (user.id !== room.owner_id) {
    if (await isBlocked(c.env.DB, room.id, user.id)) return c.json({ error: "bloqueado" }, 403);
    const now = Math.floor(Date.now() / 1000);
    const validPass = await c.env.DB.prepare(
      "SELECT id FROM passes WHERE session_id = ? AND user_id = ? AND expires_at > ?"
    ).bind(session.id, user.id, now).first();
    if (!validPass) return c.json({ error: "sin_pase" }, 402);
    // Silenciado: a diferencia de bloqueado, la persona no se entera — su
    // comentario "se manda" pero nunca llega a nadie ni queda guardado.
    if (await isMuted(c.env.DB, room.id, user.id)) return c.json({ ok: true });
  }

  const commentId = newId("cmt");
  await c.env.DB.prepare(
    "INSERT INTO comments (id, session_id, user_id, body) VALUES (?, ?, ?, ?)"
  ).bind(commentId, session.id, user.id, body).run();

  // La marca de rango del espectador (◆ Asiduo, ✦ Mecenas) viaja con el
  // comentario: es estatus que se ve donde más importa, en vivo.
  const mark = user.id === room.owner_id ? null : await viewerMarkFor(c.env, user.id).catch(() => null);
  const stub = c.env.ROOM_DO.get(c.env.ROOM_DO.idFromName(room.id));
  const r = await stub.fetch("https://do/comment", {
    method: "POST",
    body: JSON.stringify({
      id: commentId,
      user_id: user.id,
      name: user.name,
      avatar_url: user.avatar_url,
      mark,
      body,
      is_owner: user.id === room.owner_id,
    }),
  });
  if (r.status === 429) {
    // Freno del chat: el comentario no entró; se borra para no inflar nada.
    await c.env.DB.prepare("DELETE FROM comments WHERE id = ?").bind(commentId).run().catch(() => {});
    return c.json({ error: "despacio" }, 429);
  }
  const { seq } = await r.json<{ seq?: number }>().catch(() => ({ seq: undefined }));
  return c.json({ ok: true, seq });
});

// Historial del chat de la transmisión en curso: páginas hacia atrás
// (?antes=<seq>), relleno tras reconectar (?desde=<seq>) y búsqueda. Vive en
// el Durable Object y se borra al terminar; aquí solo se comprueba quién pide.
rooms.get("/api/rooms/:slug/chat", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const room = await c.env.DB.prepare("SELECT id, owner_id FROM rooms WHERE slug = ?").bind(c.req.param("slug")).first<{ id: string; owner_id: string }>();
  if (!room) return c.json({ error: "not_found" }, 404);
  if (!(await estaAdentro(c.env, room, user.id))) return c.json({ error: "sin_pase" }, 402);
  const stub = c.env.ROOM_DO.get(c.env.ROOM_DO.idFromName(room.id));
  const u = new URL("https://do/chat");
  for (const k of ["antes", "desde", "n"]) { const v = c.req.query(k); if (v) u.searchParams.set(k, v); }
  const r = await stub.fetch(u.toString());
  return c.json(await r.json(), 200, { "Cache-Control": "no-store" });
});

rooms.get("/api/rooms/:slug/chat/buscar", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const room = await c.env.DB.prepare("SELECT id, owner_id FROM rooms WHERE slug = ?").bind(c.req.param("slug")).first<{ id: string; owner_id: string }>();
  if (!room) return c.json({ error: "not_found" }, 404);
  if (!(await estaAdentro(c.env, room, user.id))) return c.json({ error: "sin_pase" }, 402);
  const stub = c.env.ROOM_DO.get(c.env.ROOM_DO.idFromName(room.id));
  const u = new URL("https://do/chat/buscar");
  u.searchParams.set("q", c.req.query("q") || "");
  u.searchParams.set("de", c.req.query("de") || "");
  u.searchParams.set("uid", user.id);
  const r = await stub.fetch(u.toString());
  return c.json(await r.json(), 200, { "Cache-Control": "no-store" });
});

rooms.post("/api/rooms/:slug/block", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const slug = c.req.param("slug");
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(slug).first<Room>();
  if (!room || room.owner_id !== user.id) return c.json({ error: "forbidden" }, 403);

  const { user_id: targetUserId } = await c.req.json<{ user_id: string }>().catch(() => ({ user_id: "" }));
  if (!targetUserId) return c.json({ error: "user_id_requerido" }, 400);
  // Bloquear es completo y para todas sus salas: se corta su video y su
  // audio en el SFU, se le vence la hora y su link le deja de existir. Queda
  // en la bitácora con fecha, sala y transmisión (ver lib/puerta.ts).
  const live = await c.env.DB.prepare("SELECT id FROM sessions WHERE room_id = ? AND status = 'live'").bind(room.id).first<{ id: string }>();
  const fila = await bloquear(c.env, room.owner_id, targetUserId, { room_id: room.id, room_slug: room.slug, session_id: live?.id ?? null, origen: "sala" });
  if (!fila) return c.json({ error: "no_se_puede" }, 400);
  return c.json({ ok: true });
});

rooms.post("/api/rooms/:slug/unblock", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const slug = c.req.param("slug");
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(slug).first<Room>();
  if (!room || room.owner_id !== user.id) return c.json({ error: "forbidden" }, 403);

  const { user_id: targetUserId } = await c.req.json<{ user_id: string }>().catch(() => ({ user_id: "" }));
  if (!targetUserId) return c.json({ error: "user_id_requerido" }, 400);
  const b = await c.env.DB.prepare("SELECT id FROM bloqueos WHERE owner_id = ? AND user_id = ? AND quitado_at IS NULL").bind(room.owner_id, targetUserId).first<{ id: string }>();
  if (b) await quitarBloqueo(c.env, room.owner_id, b.id);
  return c.json({ ok: true });
});

rooms.post("/api/rooms/:slug/notify-me", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const slug = c.req.param("slug");
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(slug).first<Room>();
  if (!room) return c.json({ error: "not_found" }, 404);
  if (await isBlocked(c.env.DB, room.id, user.id)) return c.json({ error: "bloqueado" }, 403);
  const ins = await c.env.DB.prepare("INSERT OR IGNORE INTO notify_me (room_id, user_id) VALUES (?, ?)").bind(room.id, user.id).run();

  // Solo la primera vez (INSERT real, no un re-clic): el creador se entera de
  // que alguien lo espera — la señal más temprana de demanda que tiene.
  if (ins.meta.changes > 0 && user.id !== room.owner_id) {
    const [owner, count] = await Promise.all([
      c.env.DB.prepare("SELECT name, email, avatar_url, correos FROM users WHERE id = ?").bind(room.owner_id).first<{ name: string; email: string; avatar_url: string | null; correos: string | null }>(),
      c.env.DB.prepare("SELECT COUNT(*) as n FROM notify_me WHERE room_id = ?").bind(room.id).first<{ n: number }>(),
    ]);
    const followerCount = count?.n ?? 1;
    if (owner && quiereDeFila(owner.correos, "nuevo_seguidor")) {
      try {
        await sendEmail(c.env.RESEND_API_KEY, {
          to: owner.email,
          ...newFollowerEmail({
            appUrl: c.env.APP_URL,
            creatorName: owner.name,
            creatorAvatar: owner.avatar_url,
            followerName: user.name,
            followerAvatar: user.avatar_url,
            followerCount,
            roomUrl: `${c.env.APP_URL}/${room.slug}`,
          }),
        });
      } catch (err) {
        console.error("newFollowerEmail", err);
      }
    }
    afterResponse(c, emitEvent(c.env, room.owner_id, "follower.added", {
      follower: { id: user.id, name: user.name },
      followers: followerCount,
    }));
  }
  return c.json({ ok: true });
});

rooms.post("/api/rooms/:slug/mute", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const slug = c.req.param("slug");
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(slug).first<Room>();
  if (!room || room.owner_id !== user.id) return c.json({ error: "forbidden" }, 403);

  const { user_id: targetUserId } = await c.req.json<{ user_id: string }>().catch(() => ({ user_id: "" }));
  if (!targetUserId) return c.json({ error: "user_id_requerido" }, 400);
  await c.env.DB.prepare("INSERT OR IGNORE INTO muted_viewers (room_id, user_id) VALUES (?, ?)").bind(room.id, targetUserId).run();
  return c.json({ ok: true });
});

rooms.post("/api/rooms/:slug/unmute", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const slug = c.req.param("slug");
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(slug).first<Room>();
  if (!room || room.owner_id !== user.id) return c.json({ error: "forbidden" }, 403);

  const { user_id: targetUserId } = await c.req.json<{ user_id: string }>().catch(() => ({ user_id: "" }));
  if (!targetUserId) return c.json({ error: "user_id_requerido" }, 400);
  await c.env.DB.prepare("DELETE FROM muted_viewers WHERE room_id = ? AND user_id = ?").bind(room.id, targetUserId).run();
  return c.json({ ok: true });
});

// A diferencia de bloquear, expulsar no deja ningún registro permanente — solo
// corta la conexión de este momento. La persona puede volver a entrar (y a
// pagar) si quiere.
rooms.post("/api/rooms/:slug/kick", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const slug = c.req.param("slug");
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(slug).first<Room>();
  if (!room || room.owner_id !== user.id) return c.json({ error: "forbidden" }, 403);

  const { user_id: targetUserId } = await c.req.json<{ user_id: string }>().catch(() => ({ user_id: "" }));
  if (!targetUserId) return c.json({ error: "user_id_requerido" }, 400);

  const stub = c.env.ROOM_DO.get(c.env.ROOM_DO.idFromName(room.id));
  await stub.fetch("https://do/kick-user", { method: "POST", body: JSON.stringify({ user_id: targetUserId, reason: "kicked" }) });
  return c.json({ ok: true });
});

// La palabra: el creador se la da (o se la quita) a una persona que está
// viendo. Darla no la obliga a nada: ella elige entrar solo con su voz, con
// voz y cámara, o no entrar. Quitarla la saca del aire al instante.
rooms.post("/api/rooms/:slug/palabra", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const slug = c.req.param("slug");
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(slug).first<Room>();
  if (!room || room.owner_id !== user.id) return c.json({ error: "forbidden" }, 403);

  const { user_id: targetUserId, dar } = await c.req.json<{ user_id: string; dar?: boolean }>().catch(() => ({ user_id: "", dar: false }));
  if (!targetUserId || targetUserId === user.id) return c.json({ error: "user_id_requerido" }, 400);
  const stub = c.env.ROOM_DO.get(c.env.ROOM_DO.idFromName(room.id));
  if (dar === false) {
    await stub.fetch("https://do/palabra", { method: "POST", body: JSON.stringify({ user_id: targetUserId, dar: false }) });
    return c.json({ ok: true, dar: false });
  }
  const [target, blocked] = await Promise.all([
    c.env.DB.prepare("SELECT id, name, avatar_url FROM users WHERE id = ?").bind(targetUserId).first<{ id: string; name: string; avatar_url: string | null }>(),
    isBlocked(c.env.DB, room.id, targetUserId),
  ]);
  if (!target) return c.json({ error: "no_existe" }, 404);
  if (blocked) return c.json({ error: "bloqueado" }, 400);
  const r = await stub.fetch("https://do/palabra", { method: "POST", body: JSON.stringify({ user_id: target.id, name: target.name, avatar_url: target.avatar_url, dar: true }) });
  const j = await r.json<{ ok?: boolean; error?: string }>();
  if (!r.ok) return c.json({ error: j.error || "no_se_pudo" }, r.status === 409 ? 409 : 400);
  return c.json({ ok: true, dar: true });
});

// El tamaño con que toda la sala ve a quien tiene la palabra: 1 ficha,
// 2 mediana, 3 a dúo con el creador, 4 protagonista.
rooms.post("/api/rooms/:slug/palabra/tamano", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const slug = c.req.param("slug");
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(slug).first<Room>();
  if (!room || room.owner_id !== user.id) return c.json({ error: "forbidden" }, 403);
  const { user_id: targetUserId, tamano } = await c.req.json<{ user_id: string; tamano: number }>().catch(() => ({ user_id: "", tamano: 0 }));
  if (!targetUserId || ![1, 2, 3, 4].includes(tamano)) return c.json({ error: "parametros" }, 400);
  const stub = c.env.ROOM_DO.get(c.env.ROOM_DO.idFromName(room.id));
  const r = await stub.fetch("https://do/invitado-tamano", { method: "POST", body: JSON.stringify({ user_id: targetUserId, tamano }) });
  if (!r.ok) return c.json({ error: "sin_palabra" }, 404);
  return c.json({ ok: true, tamano });
});

// Acomodo libre de una ficha (arrastrar y redimensionar) y escena de la sala.
// Solo el creador: el control de lo que ve la sala no se comparte.
rooms.post("/api/rooms/:slug/palabra/acomodo", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(c.req.param("slug")).first<Room>();
  if (!room || room.owner_id !== user.id) return c.json({ error: "forbidden" }, 403);
  const { user_id: targetUserId, acomodo } = await c.req.json<{ user_id: string; acomodo: unknown }>().catch(() => ({ user_id: "", acomodo: null }));
  if (!targetUserId || !limpiarAcomodo(acomodo)) return c.json({ error: "parametros" }, 400);
  const stub = c.env.ROOM_DO.get(c.env.ROOM_DO.idFromName(room.id));
  const r = await stub.fetch("https://do/invitado-acomodo", { method: "POST", body: JSON.stringify({ user_id: targetUserId, acomodo }) });
  if (!r.ok) return c.json({ error: "sin_palabra" }, 404);
  return c.json(await r.json());
});
rooms.post("/api/rooms/:slug/palabra/escena", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(c.req.param("slug")).first<Room>();
  if (!room || room.owner_id !== user.id) return c.json({ error: "forbidden" }, 403);
  const { modo } = await c.req.json<{ modo: string }>().catch(() => ({ modo: "" }));
  if (modo !== "fichas" && modo !== "mesa") return c.json({ error: "parametros" }, 400);
  const stub = c.env.ROOM_DO.get(c.env.ROOM_DO.idFromName(room.id));
  await stub.fetch("https://do/escena", { method: "POST", body: JSON.stringify({ modo }) });
  return c.json({ ok: true, modo });
});

rooms.post("/api/rooms/:slug/like-comment", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const slug = c.req.param("slug");
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(slug).first<Room>();
  if (!room || room.owner_id !== user.id) return c.json({ error: "forbidden" }, 403);

  const { comment_id: commentId } = await c.req.json<{ comment_id: string }>().catch(() => ({ comment_id: "" }));
  if (!commentId) return c.json({ error: "comment_id_requerido" }, 400);
  // Solo comentarios de una transmisión de ESTA sala.
  const updated = await c.env.DB.prepare(
    "UPDATE comments SET likes = likes + 1 WHERE id = ? AND session_id IN (SELECT id FROM sessions WHERE room_id = ?) RETURNING likes"
  ).bind(commentId, room.id).first<{ likes: number }>();
  if (!updated) return c.json({ error: "not_found" }, 404);

  const stub = c.env.ROOM_DO.get(c.env.ROOM_DO.idFromName(room.id));
  await stub.fetch("https://do/comment-liked", {
    method: "POST",
    body: JSON.stringify({ comment_id: commentId, likes: updated?.likes ?? 0 }),
  });
  return c.json({ ok: true, likes: updated?.likes ?? 0 });
});

// Lista de espectadores conectados ahora mismo, ordenada de mayor a menor
// donador (entradas + propinas de ESTA transmisión) — exclusiva del creador,
// para que sepa a quién está atendiendo antes de moderar.
rooms.get("/api/rooms/:slug/viewers", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const slug = c.req.param("slug");
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE slug = ?").bind(slug).first<Room>();
  if (!room || room.owner_id !== user.id) return c.json({ error: "forbidden" }, 403);

  const session = await c.env.DB.prepare("SELECT * FROM sessions WHERE room_id = ? AND status = 'live'")
    .bind(room.id)
    .first<Session>();
  if (!session) return c.json({ viewers: [] });

  const stub = c.env.ROOM_DO.get(c.env.ROOM_DO.idFromName(room.id));
  const [connRes, invRes] = await Promise.all([stub.fetch("https://do/connected-uids"), stub.fetch("https://do/invitados")]);
  const { uids } = await connRes.json<{ uids: string[] }>();
  const { invitados } = await invRes.json<{ invitados: { user_id: string }[] }>();
  const conPalabra = new Set(invitados.map((i) => i.user_id));
  if (uids.length === 0) return c.json({ viewers: [] });

  // La lista viaja como un solo parámetro JSON: D1 acepta a lo más 100
  // parámetros por consulta y una sala puede tener más gente que eso.
  const lista = JSON.stringify(uids);
  const enLista = "(SELECT value FROM json_each(?))";
  const [usersRes, entradasRes, tipsRes, blockedRes, mutedRes] = await Promise.all([
    c.env.DB.prepare(`SELECT id, name, avatar_url FROM users WHERE id IN ${enLista}`)
      .bind(lista).all<{ id: string; name: string; avatar_url: string | null }>(),
    c.env.DB.prepare(
      `SELECT user_id, COALESCE(SUM(amount_cents), 0) as cents FROM passes WHERE session_id = ? AND user_id IN ${enLista} GROUP BY user_id`
    ).bind(session.id, lista).all<{ user_id: string; cents: number }>(),
    c.env.DB.prepare(
      `SELECT from_user as user_id, COALESCE(SUM(amount_cents), 0) as cents FROM tips WHERE session_id = ? AND from_user IN ${enLista} GROUP BY from_user`
    ).bind(session.id, lista).all<{ user_id: string; cents: number }>(),
    c.env.DB.prepare(`SELECT user_id FROM bloqueos WHERE owner_id = ? AND quitado_at IS NULL AND user_id IN ${enLista}`)
      .bind(room.owner_id, lista).all<{ user_id: string }>(),
    c.env.DB.prepare(`SELECT user_id FROM muted_viewers WHERE room_id = ? AND user_id IN ${enLista}`)
      .bind(room.id, lista).all<{ user_id: string }>(),
  ]);

  const centsByUser = new Map<string, number>();
  for (const row of entradasRes.results) centsByUser.set(row.user_id, (centsByUser.get(row.user_id) ?? 0) + row.cents);
  for (const row of tipsRes.results) centsByUser.set(row.user_id, (centsByUser.get(row.user_id) ?? 0) + row.cents);
  const blockedSet = new Set(blockedRes.results.map((r) => r.user_id));
  const mutedSet = new Set(mutedRes.results.map((r) => r.user_id));

  const viewers = usersRes.results
    .map((u) => ({
      user_id: u.id,
      name: u.name,
      avatar_url: u.avatar_url,
      total_cents: centsByUser.get(u.id) ?? 0,
      is_muted: mutedSet.has(u.id),
      is_blocked: blockedSet.has(u.id),
      tiene_palabra: conPalabra.has(u.id),
    }))
    .sort((a, b) => b.total_cents - a.total_cents);

  return c.json({ viewers });
});
