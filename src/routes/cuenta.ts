// RLR · La cuenta que dura: foto propia, colores propios y sala heredable.
import { Hono } from "hono";
import { currentUser } from "../lib/current-user";
import type { Env } from "../env";
import { leerTema, limpiarHex, contraste, CONTRASTE_MINIMO } from "../lib/tema";
import { sendEmail } from "../lib/email";
import {
  correoValido, normalizarCorreo, crearTraspaso, ejecutarTraspaso, avisarTraspasoHecho, tieneHistoria,
  correoTraspaso, correoHeredero, correoHerenciaPedida,
  DIAS_TRASPASO, DIAS_SIN_ENTRAR, DIAS_AVISO_HERENCIA, type Traspaso,
} from "../lib/heredable";
import { afterResponse } from "../lib/segundo-plano";
import { gastable } from "../lib/db";
import { estadoTarifa } from "../lib/tarifa";
import { AGENTES, leerAbierta } from "../lib/visibilidad";
import { ventaSplit, LINK_PRECIO_MIN_CENTS } from "../lib/pricing";
import {
  salaPorSlug, puedeRecibir, crearOferta, liquidar, montoValido, avisarOferta, avisarVenta, avisarAceptada,
  DIAS_OFERTA, DIAS_PARA_PAGAR, type Oferta,
} from "../lib/compraventa";

export const cuenta = new Hono<{ Bindings: Env }>();
const DIA = 86400;

// ── La foto de perfil, servida desde la casa ─────────────────────────────
// La liga lleva la huella del archivo: nunca cambia de contenido, así que el
// navegador la guarda un año. Foto nueva = liga nueva.
cuenta.get("/foto-perfil/:uid/:archivo", async (c) => {
  const { uid, archivo } = c.req.param();
  if (!/^[a-z0-9_]+$/.test(uid) || !/^[0-9a-f]{12}\.jpg$/.test(archivo) || !c.env.MEDIOS) return c.text("", 404);
  const obj = await c.env.MEDIOS.get(`avatares/${uid}/${archivo}`);
  if (!obj) return c.text("", 404);
  return new Response(obj.body, {
    headers: {
      "Content-Type": obj.httpMetadata?.contentType || "image/jpeg",
      "Cache-Control": "public, max-age=31536000, immutable",
      "Access-Control-Allow-Origin": "*",
    },
  });
});

// ── Los colores ──────────────────────────────────────────────────────────
cuenta.get("/api/cuenta/tema", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  return c.json({ tema: leerTema(user.tema) });
});

cuenta.put("/api/cuenta/tema", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const b = await c.req.json<{ letra?: string; fondo?: string } | null>().catch(() => null);
  // Sin colores = regresar al blanco y negro de la casa.
  if (!b || (!b.letra && !b.fondo)) {
    await c.env.DB.prepare("UPDATE users SET tema = NULL WHERE id = ?").bind(user.id).run();
    return c.json({ ok: true, tema: null });
  }
  const letra = limpiarHex(b.letra), fondo = limpiarHex(b.fondo);
  if (!letra || !fondo) return c.json({ error: "color_invalido" }, 400);
  const k = contraste(letra, fondo);
  if (k < CONTRASTE_MINIMO) return c.json({ error: "poco_contraste", contraste: Math.round(k * 100) / 100 }, 400);
  const tema = { letra, fondo };
  await c.env.DB.prepare("UPDATE users SET tema = ? WHERE id = ?").bind(JSON.stringify(tema), user.id).run();
  return c.json({ ok: true, tema });
});

// ── La sala heredable ────────────────────────────────────────────────────
async function salaDe(env: Env, userId: string) {
  return env.DB.prepare("SELECT id, slug FROM rooms WHERE owner_id = ?").bind(userId).first<{ id: string; slug: string }>();
}

/** Todo lo que el monedero necesita para el cuadro «Tu sala es heredable». */
cuenta.get("/api/cuenta/heredable", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const sala = await salaDe(c.env, user.id);
  const correo = normalizarCorreo(user.email);
  const [heredero, traspaso, paraMi, deMi] = await Promise.all([
    sala ? c.env.DB.prepare("SELECT email, creado FROM herederos WHERE room_id = ?").bind(sala.id).first<{ email: string; creado: number }>() : null,
    sala ? c.env.DB.prepare("SELECT para_email, vence FROM traspasos WHERE room_id = ? AND tipo = 'traspaso' AND estado = 'pendiente'").bind(sala.id).first<{ para_email: string; vence: number }>() : null,
    // Traspasos que me ofrecen a mí.
    c.env.DB.prepare(
      `SELECT t.codigo, t.vence, r.slug, u.name AS de FROM traspasos t JOIN rooms r ON r.id = t.room_id JOIN users u ON u.id = t.de_user
        WHERE t.para_email = ? AND t.tipo = 'traspaso' AND t.estado = 'pendiente' AND t.vence > unixepoch()`
    ).bind(correo).all<{ codigo: string; vence: number; slug: string; de: string }>(),
    // Salas de las que soy heredero (y si ya se pueden pedir).
    c.env.DB.prepare(
      `SELECT r.slug, u.name AS de, COALESCE(u.last_login, u.created_at) AS ultimo,
              (SELECT vence FROM traspasos t WHERE t.room_id = r.id AND t.tipo = 'herencia' AND t.estado = 'pendiente') AS pedida_vence
         FROM herederos h JOIN rooms r ON r.id = h.room_id JOIN users u ON u.id = r.owner_id
        WHERE h.email = ? AND r.owner_id != ?`
    ).bind(correo, user.id).all<{ slug: string; de: string; ultimo: number; pedida_vence: number | null }>(),
  ]);
  const ahora = Math.floor(Date.now() / 1000);
  return c.json({
    sala: sala?.slug ?? null,
    heredero: heredero?.email ?? null,
    traspaso: traspaso ? { para: traspaso.para_email, vence: traspaso.vence } : null,
    me_ofrecen: paraMi.results,
    heredo: deMi.results.map((h) => ({
      slug: h.slug, de: h.de, pedida_vence: h.pedida_vence,
      se_puede_pedir: !h.pedida_vence && ahora - h.ultimo >= DIAS_SIN_ENTRAR * DIA,
      desde: ahora - h.ultimo >= DIAS_SIN_ENTRAR * DIA ? null : h.ultimo + DIAS_SIN_ENTRAR * DIA,
    })),
    reglas: { dias_traspaso: DIAS_TRASPASO, dias_sin_entrar: DIAS_SIN_ENTRAR, dias_aviso: DIAS_AVISO_HERENCIA },
  });
});

cuenta.put("/api/cuenta/heredero", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const sala = await salaDe(c.env, user.id);
  if (!sala) return c.json({ error: "sin_sala" }, 404);
  const b = await c.req.json<{ email?: string } | null>().catch(() => null);
  const email = normalizarCorreo(b?.email);
  if (!email) {
    await c.env.DB.prepare("DELETE FROM herederos WHERE room_id = ?").bind(sala.id).run();
    return c.json({ ok: true, heredero: null });
  }
  if (!correoValido(email)) return c.json({ error: "correo_invalido" }, 400);
  if (email === normalizarCorreo(user.email)) return c.json({ error: "es_tu_correo" }, 400);
  const antes = await c.env.DB.prepare("SELECT email FROM herederos WHERE room_id = ?").bind(sala.id).first<{ email: string }>();
  await c.env.DB.prepare("INSERT INTO herederos (room_id, email) VALUES (?, ?) ON CONFLICT(room_id) DO UPDATE SET email = excluded.email, creado = unixepoch()")
    .bind(sala.id, email).run();
  if (antes?.email !== email) afterResponse(c, sendEmail(c.env.RESEND_API_KEY, { to: email, ...correoHeredero(c.env.APP_URL, user.name, sala.slug) }));
  return c.json({ ok: true, heredero: email });
});

cuenta.post("/api/cuenta/traspaso", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const sala = await salaDe(c.env, user.id);
  if (!sala) return c.json({ error: "sin_sala" }, 404);
  const b = await c.req.json<{ email?: string } | null>().catch(() => null);
  const email = normalizarCorreo(b?.email);
  if (!correoValido(email)) return c.json({ error: "correo_invalido" }, 400);
  if (email === normalizarCorreo(user.email)) return c.json({ error: "es_tu_correo" }, 400);
  const t = await crearTraspaso(c.env, { roomId: sala.id, deUser: user.id, paraEmail: email, tipo: "traspaso", dias: DIAS_TRASPASO });
  afterResponse(c, sendEmail(c.env.RESEND_API_KEY, { to: email, ...correoTraspaso(c.env.APP_URL, user.name, sala.slug, t.codigo) }));
  return c.json({ ok: true, para: email, vence: t.vence });
});

cuenta.delete("/api/cuenta/traspaso", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const sala = await salaDe(c.env, user.id);
  if (sala) await c.env.DB.prepare("UPDATE traspasos SET estado = 'cancelado', resuelto = unixepoch() WHERE room_id = ? AND tipo = 'traspaso' AND estado = 'pendiente'").bind(sala.id).run();
  return c.json({ ok: true });
});

/** Lo que ve quien recibe la invitación (sin sesión: solo lo público). */
cuenta.get("/api/traspasos/:codigo", async (c) => {
  const t = await c.env.DB.prepare(
    `SELECT t.estado, t.vence, t.para_email, r.slug, r.title, u.name AS de FROM traspasos t JOIN rooms r ON r.id = t.room_id JOIN users u ON u.id = t.de_user
      WHERE t.codigo = ? AND t.tipo = 'traspaso'`
  ).bind(c.req.param("codigo")).first<{ estado: string; vence: number; para_email: string; slug: string; title: string; de: string }>();
  if (!t) return c.json({ error: "no_existe" }, 404);
  const user = await currentUser(c);
  const vigente = t.estado === "pendiente" && t.vence > Date.now() / 1000;
  return c.json({
    de: t.de, slug: t.slug, estado: vigente ? "pendiente" : t.estado === "pendiente" ? "vencido" : t.estado, vence: t.vence,
    sesion: !!user,
    es_para_ti: !!user && normalizarCorreo(user.email) === t.para_email,
    tu_sala_tiene_historia: user ? await (async () => { const s = await salaDe(c.env, user.id); return s ? tieneHistoria(c.env.DB, s.id) : false; })() : null,
  });
});

cuenta.post("/api/traspasos/:codigo/aceptar", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const t = await c.env.DB.prepare("SELECT * FROM traspasos WHERE codigo = ? AND tipo = 'traspaso'").bind(c.req.param("codigo")).first<Traspaso>();
  if (!t) return c.json({ error: "no_existe" }, 404);
  if (t.estado !== "pendiente" || t.vence <= Date.now() / 1000) return c.json({ error: "vencido" }, 410);
  // Solo la persona a la que se le ofreció, con ese mismo correo.
  if (normalizarCorreo(user.email) !== t.para_email) return c.json({ error: "otro_correo" }, 403);
  const r = await ejecutarTraspaso(c.env, t, user.id);
  if (!r.ok) return c.json({ error: r.error }, 409);
  afterResponse(c, avisarTraspasoHecho(c.env, t, r, user.id));
  return c.json({ ok: true, slug: r.slug });
});

/** El heredero pide la sala: solo si el dueño lleva un año sin entrar. */
cuenta.post("/api/cuenta/herencia/:slug", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const fila = await c.env.DB.prepare(
    `SELECT r.id AS room_id, r.slug, r.owner_id, u.name, u.email, COALESCE(u.last_login, u.created_at) AS ultimo, h.email AS heredero
       FROM rooms r JOIN users u ON u.id = r.owner_id JOIN herederos h ON h.room_id = r.id WHERE r.slug = ?`
  ).bind(c.req.param("slug")).first<{ room_id: string; slug: string; owner_id: string; name: string; email: string; ultimo: number; heredero: string }>();
  if (!fila || fila.heredero !== normalizarCorreo(user.email) || fila.owner_id === user.id) return c.json({ error: "no_eres_heredero" }, 403);
  const ahora = Math.floor(Date.now() / 1000);
  if (ahora - fila.ultimo < DIAS_SIN_ENTRAR * DIA) return c.json({ error: "todavia_no", desde: fila.ultimo + DIAS_SIN_ENTRAR * DIA }, 409);
  const ya = await c.env.DB.prepare("SELECT vence FROM traspasos WHERE room_id = ? AND tipo = 'herencia' AND estado = 'pendiente'").bind(fila.room_id).first<{ vence: number }>();
  if (ya) return c.json({ ok: true, vence: ya.vence });
  const t = await crearTraspaso(c.env, { roomId: fila.room_id, deUser: fila.owner_id, paraEmail: fila.heredero, tipo: "herencia", dias: DIAS_AVISO_HERENCIA });
  await c.env.DB.prepare("UPDATE traspasos SET para_user = ? WHERE id = ?").bind(user.id, t.id).run();
  afterResponse(c, sendEmail(c.env.RESEND_API_KEY, { to: fila.email, ...correoHerenciaPedida(c.env.APP_URL, user.name, fila.slug, t.vence) }));
  return c.json({ ok: true, vence: t.vence });
});

// ── La tarifa, pública ───────────────────────────────────────────────────
cuenta.get("/api/tarifa", async (c) => {
  const t = await estadoTarifa(c.env.DB);
  return c.json(t, 200, { "Cache-Control": "public, max-age=300" });
});

// ── Compraventa de links ─────────────────────────────────────────────────
const ERROR_OFERTA: Record<string, number> = { sin_saldo: 402, ya_tienes_sala: 409, en_vivo: 409, ya_no_es_de_quien_vende: 409 };

/** El cuadrito de Ajustes: mi link (si lo vendo) y las ofertas, recibidas y hechas. */
cuenta.get("/api/compraventa", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const sala = await c.env.DB.prepare("SELECT id, slug, venta_abierta, venta_precio_cents FROM rooms WHERE owner_id = ?").bind(user.id)
    .first<{ id: string; slug: string; venta_abierta: number; venta_precio_cents: number | null }>();
  const [recibidas, hechas] = await Promise.all([
    sala ? c.env.DB.prepare(
      `SELECT o.id, o.monto_cents, o.estado, o.creado, o.vence, u.name AS de FROM ofertas o JOIN users u ON u.id = o.comprador
        WHERE o.room_id = ? AND o.vendedor = ? AND o.estado IN ('pendiente', 'aceptada', 'cobrando') ORDER BY o.monto_cents DESC LIMIT 20`
    ).bind(sala.id, user.id).all() : { results: [] },
    c.env.DB.prepare(
      `SELECT o.id, o.monto_cents, o.estado, o.creado, o.vence, r.slug FROM ofertas o JOIN rooms r ON r.id = o.room_id
        WHERE o.comprador = ? AND (o.estado IN ('pendiente', 'aceptada', 'cobrando') OR o.resuelto > unixepoch() - 30 * 86400) ORDER BY o.creado DESC LIMIT 10`
    ).bind(user.id).all(),
  ]);
  return c.json({
    sala: sala ? { slug: sala.slug, abierta: !!sala.venta_abierta, precio_cents: sala.venta_precio_cents } : null,
    recibidas: recibidas.results,
    hechas: hechas.results,
    gastable_cents: gastable(user),
    puedes_recibir: await puedeRecibir(c.env.DB, user.id),
    regla: { casa: "1 de cada 10 pesos de la venta, a quien vende", min_cents: LINK_PRECIO_MIN_CENTS, dias_oferta: DIAS_OFERTA, dias_pagar: DIAS_PARA_PAGAR },
  });
});

/** Prender o apagar la venta de mi link, con su precio. */
cuenta.put("/api/compraventa/venta", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const b = await c.req.json<{ abierta?: boolean; precio_cents?: number } | null>().catch(() => null);
  const sala = await c.env.DB.prepare("SELECT id FROM rooms WHERE owner_id = ?").bind(user.id).first<{ id: string }>();
  if (!sala || !b) return c.json({ error: "sin_sala" }, 404);
  // Cada escritura vuelve a exigir que la sala siga siendo de esta persona:
  // si cambió de dueño en medio, no se toca nada.
  if (!b.abierta) {
    const [apagada] = await c.env.DB.batch([
      c.env.DB.prepare("UPDATE rooms SET venta_abierta = 0, venta_desde = NULL WHERE id = ? AND owner_id = ?").bind(sala.id, user.id),
      c.env.DB.prepare("UPDATE ofertas SET estado = 'cancelada', resuelto = unixepoch() WHERE room_id = ? AND vendedor = ? AND estado = 'pendiente' AND EXISTS (SELECT 1 FROM rooms WHERE id = ? AND owner_id = ?)")
        .bind(sala.id, user.id, sala.id, user.id),
    ]);
    if (!apagada.meta.changes) return c.json({ error: "sin_sala" }, 404);
    return c.json({ ok: true, abierta: false });
  }
  if (!montoValido(b.precio_cents)) return c.json({ error: "precio_invalido", min_cents: LINK_PRECIO_MIN_CENTS }, 400);
  const prendida = await c.env.DB.prepare("UPDATE rooms SET venta_abierta = 1, venta_precio_cents = ?, venta_desde = COALESCE(venta_desde, unixepoch()) WHERE id = ? AND owner_id = ?")
    .bind(b.precio_cents, sala.id, user.id).run();
  if (!prendida.meta.changes) return c.json({ error: "sin_sala" }, 404);
  return c.json({ ok: true, abierta: true, precio_cents: b.precio_cents, recibes_cents: ventaSplit(b.precio_cents!).seller });
});

/** Lo público de un link: si acepta ofertas y en cuánto. */
cuenta.get("/api/compraventa/link/:slug", async (c) => {
  const sala = await salaPorSlug(c.env.DB, c.req.param("slug").toLowerCase());
  if (!sala) return c.json({ error: "no_existe" }, 404);
  const user = await currentUser(c);
  return c.json({
    slug: sala.slug,
    abierta: !!sala.venta_abierta,
    precio_cents: sala.venta_abierta ? sala.venta_precio_cents : null,
    es_tuyo: !!user && user.id === sala.owner_id,
  });
});

cuenta.post("/api/compraventa/link/:slug/oferta", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const sala = await salaPorSlug(c.env.DB, c.req.param("slug").toLowerCase());
  if (!sala) return c.json({ error: "no_existe" }, 404);
  if (sala.owner_id === user.id) return c.json({ error: "es_tuyo" }, 400);
  if (!sala.venta_abierta || !sala.venta_precio_cents) return c.json({ error: "no_se_vende" }, 409);
  const b = await c.req.json<{ monto_cents?: number } | null>().catch(() => null);
  const monto = b?.monto_cents;
  if (!montoValido(monto)) return c.json({ error: "monto_invalido", min_cents: LINK_PRECIO_MIN_CENTS }, 400);
  if (!(await puedeRecibir(c.env.DB, user.id))) return c.json({ error: "ya_tienes_sala" }, 409);
  // Toda oferta es seria: el dinero tiene que estar en el monedero.
  if (gastable(user) < monto) return c.json({ error: "sin_saldo", faltan_cents: monto - gastable(user) }, 402);
  const o = await crearOferta(c.env, sala, user.id, monto);
  // Igual o arriba del precio publicado: se cierra sola.
  if (monto >= sala.venta_precio_cents) {
    const r = await liquidar(c.env, o);
    if (!r.ok) {
      await c.env.DB.prepare("UPDATE ofertas SET estado = 'cancelada', resuelto = unixepoch() WHERE id = ? AND estado = 'pendiente'").bind(o.id).run();
      return c.json({ error: r.error }, (ERROR_OFERTA[r.error] ?? 409) as 409);
    }
    afterResponse(c, avisarVenta(c.env, o, r.slug));
    return c.json({ ok: true, comprado: true, slug: r.slug });
  }
  afterResponse(c, avisarOferta(c.env, o, sala.slug));
  return c.json({ ok: true, comprado: false, oferta: o.id, vence: o.vence });
});


cuenta.post("/api/ofertas/:id/:accion", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const o = await c.env.DB.prepare("SELECT * FROM ofertas WHERE id = ?").bind(c.req.param("id")).first<Oferta>();
  if (!o) return c.json({ error: "no_existe" }, 404);
  const accion = c.req.param("accion");
  const ahora = Math.floor(Date.now() / 1000);
  const slug = (await c.env.DB.prepare("SELECT slug FROM rooms WHERE id = ?").bind(o.room_id).first<{ slug: string }>())?.slug || "";
  if (o.vence <= ahora && (o.estado === "pendiente" || o.estado === "aceptada")) return c.json({ error: "vencida" }, 410);

  if (accion === "rechazar" || accion === "aceptar") {
    if (user.id !== o.vendedor) return c.json({ error: "no_es_tuya" }, 403);
    if (o.estado !== "pendiente") return c.json({ error: "ya_no_esta_pendiente" }, 409);
    // Cada cambio de estado exige el estado que se leyó y que no haya vencido:
    // si otra operación ya la resolvió (o la está cobrando), 409.
    if (accion === "rechazar") {
      const r = await c.env.DB.prepare("UPDATE ofertas SET estado = 'rechazada', resuelto = unixepoch() WHERE id = ? AND estado = 'pendiente' AND vence > unixepoch()").bind(o.id).run();
      if (!r.meta.changes) return c.json({ error: "ya_no_esta_pendiente" }, 409);
      return c.json({ ok: true });
    }
    const r = await liquidar(c.env, o);
    if (r.ok) { afterResponse(c, avisarVenta(c.env, o, r.slug)); return c.json({ ok: true, vendido: true }); }
    if (r.error === "sin_saldo") {
      // Aceptada: quien compra tiene unos días para pagarla.
      const a = await c.env.DB.prepare("UPDATE ofertas SET estado = 'aceptada', vence = ? WHERE id = ? AND estado = 'pendiente' AND vence > unixepoch()").bind(ahora + DIAS_PARA_PAGAR * 86400, o.id).run();
      if (!a.meta.changes) return c.json({ error: "ya_no_esta_pendiente" }, 409);
      afterResponse(c, avisarAceptada(c.env, o, slug));
      return c.json({ ok: true, vendido: false, esperando_pago: true });
    }
    return c.json({ error: r.error }, (ERROR_OFERTA[r.error] ?? 409) as 409);
  }

  if (accion === "retirar" || accion === "pagar") {
    if (user.id !== o.comprador) return c.json({ error: "no_es_tuya" }, 403);
    if (accion === "retirar") {
      if (o.estado !== "pendiente" && o.estado !== "aceptada") return c.json({ error: "ya_no_esta_pendiente" }, 409);
      const r = await c.env.DB.prepare("UPDATE ofertas SET estado = 'retirada', resuelto = unixepoch() WHERE id = ? AND estado IN ('pendiente', 'aceptada')").bind(o.id).run();
      if (!r.meta.changes) return c.json({ error: "ya_no_esta_pendiente" }, 409);
      return c.json({ ok: true });
    }
    if (o.estado !== "aceptada") return c.json({ error: "no_esta_aceptada" }, 409);
    const r = await liquidar(c.env, o);
    if (!r.ok) return c.json({ error: r.error }, (ERROR_OFERTA[r.error] ?? 409) as 409);
    afterResponse(c, avisarVenta(c.env, o, r.slug));
    return c.json({ ok: true, comprado: true, slug: r.slug });
  }
  return c.json({ error: "accion" }, 404);
});

// ── Quién puede encontrar tu sala ───────────────────────────────────────
cuenta.get("/api/cuenta/visibilidad", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const sala = await c.env.DB.prepare("SELECT slug, abierta_a FROM rooms WHERE owner_id = ?").bind(user.id).first<{ slug: string; abierta_a: string | null }>();
  if (!sala) return c.json({ error: "sin_sala" }, 404);
  return c.json({
    slug: sala.slug,
    abierta: leerAbierta(sala.abierta_a),
    agentes: AGENTES.map(({ id, nombre, grupo, para }) => ({ id, nombre, grupo, para, logo: `/marcas/${id}.png` })),
  });
});

cuenta.put("/api/cuenta/visibilidad", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const b = await c.req.json<{ abierta?: unknown }>().catch(() => null);
  if (!b || !Array.isArray(b.abierta)) return c.json({ error: "lista_invalida" }, 400);
  const abierta = leerAbierta(JSON.stringify(b.abierta));
  const r = await c.env.DB.prepare("UPDATE rooms SET abierta_a = ? WHERE owner_id = ?").bind(abierta.length ? JSON.stringify(abierta) : null, user.id).run();
  if (!r.meta.changes) return c.json({ error: "sin_sala" }, 404);
  return c.json({ ok: true, abierta });
});

// Los logotipos de buscadores e IA: se piden una vez a su propio sitio (vía
// el servicio de íconos de Google), se guardan en R2 y se sirven desde aquí,
// para que quien abre su monedero no le avise a nadie de afuera.
cuenta.get("/marcas/:archivo", async (c) => {
  const id = c.req.param("archivo").replace(/\.png$/, "");
  const ag = AGENTES.find((a) => a.id === id);
  if (!ag) return c.notFound();
  const llave = `marcas/${id}.png`;
  const cache = { "Content-Type": "image/png", "Cache-Control": "public, max-age=2592000" };
  const guardado = await c.env.MEDIOS?.get(llave).catch(() => null);
  if (guardado) return new Response(guardado.body, { headers: cache });
  try {
    const r = await fetch(`https://www.google.com/s2/favicons?domain=${encodeURIComponent(ag.dominio)}&sz=64`);
    const tipo = r.headers.get("content-type") || "";
    const bytes = await r.arrayBuffer();
    if (!r.ok || !tipo.startsWith("image/") || bytes.byteLength < 100 || bytes.byteLength > 200_000) throw new Error("sin logo");
    afterResponse(c, c.env.MEDIOS?.put(llave, bytes, { httpMetadata: { contentType: "image/png" } }).then(() => undefined) ?? Promise.resolve());
    return new Response(bytes, { headers: cache });
  } catch {
    const letra = ag.nombre.slice(0, 1);
    return c.body(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#0a0a0a"/><text x="32" y="42" font-family="system-ui,sans-serif" font-size="30" font-weight="700" fill="#fff" text-anchor="middle">${letra}</text></svg>`, 200, { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=3600" });
  }
});
