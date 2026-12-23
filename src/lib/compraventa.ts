// RLR · Compraventa de links: el link es un negocio, y se puede vender.
//
// Quien tiene un link decide si lo vende (apagado por omisión): lo prende,
// pone su precio y recibe ofertas. El precio también es «cómpralo ya»: una
// oferta igual o mayor se cierra sola, sin esperar respuesta. Una oferta menor
// espera a que quien vende la acepte o la rechace (7 días).
//
// Cómo se paga: con el dinero de veme.la de quien compra (recargado o ganado).
// Para ofertar hay que tenerlo en el monedero: así toda oferta es seria. Al
// cerrarse, en un solo paso: se cobra a quien compra, la sala cambia de dueño
// (lib/heredable.ts: el mismo link, sus seguidores, su historia) y a quien
// vende le llega lo suyo como ganancia (se retira al banco o se gasta adentro).
// La casa se queda 1 de cada 10 pesos de la venta (pricing.ts, LINK_SALE_SHARE).
//
// Si al aceptar quien compra ya no tiene el dinero, la oferta queda
// «aceptada» y tiene 3 días para pagarla desde su monedero.
import type { Env } from "../env";
import { newId, gastable } from "./db";
import { crearTraspaso, ejecutarTraspaso, tieneHistoria, correo, type Resultado } from "./heredable";
import { cobrarConAsientos, asientosAbono } from "./pagos";
import { ventaSplit, LINK_PRECIO_MIN_CENTS, LINK_PRECIO_MAX_CENTS } from "./pricing";
import { sendEmail, escapeHtml, fmtMXN } from "./email";

export const DIAS_OFERTA = 7;
export const DIAS_PARA_PAGAR = 3;
const DIA = 86400;

export type Oferta = {
  id: string; room_id: string; vendedor: string; comprador: string; monto_cents: number;
  estado: string; creado: number; vence: number; resuelto: number | null;
};

export const montoValido = (c: unknown): c is number =>
  Number.isInteger(c) && (c as number) >= LINK_PRECIO_MIN_CENTS && (c as number) <= LINK_PRECIO_MAX_CENTS && (c as number) % 100 === 0;

type Sala = { id: string; slug: string; owner_id: string; venta_abierta: number; venta_precio_cents: number | null };

export async function salaPorSlug(db: D1Database, slug: string): Promise<Sala | null> {
  return db.prepare("SELECT id, slug, owner_id, venta_abierta, venta_precio_cents FROM rooms WHERE slug = ?").bind(slug).first<Sala>();
}

/** ¿Puede esta persona recibir una sala? (una persona, una sala) */
export async function puedeRecibir(db: D1Database, userId: string): Promise<boolean> {
  const suya = await db.prepare("SELECT id FROM rooms WHERE owner_id = ?").bind(userId).first<{ id: string }>();
  return !suya || !(await tieneHistoria(db, suya.id));
}

export type Cierre = { ok: true; slug: string } | { ok: false; error: string };

/** Cobra, pasa la sala y paga a quien vende. Nunca deja medio hecho lo del dinero. */
export async function liquidar(env: Env, o: Oferta): Promise<Cierre> {
  const db = env.DB;
  const sala = await db.prepare("SELECT id, slug, owner_id FROM rooms WHERE id = ?").bind(o.room_id).first<{ id: string; slug: string; owner_id: string }>();
  if (!sala || sala.owner_id !== o.vendedor) return { ok: false, error: "ya_no_es_de_quien_vende" };
  if (await db.prepare("SELECT 1 FROM sessions WHERE room_id = ? AND status = 'live' LIMIT 1").bind(sala.id).first()) return { ok: false, error: "en_vivo" };
  if (!(await puedeRecibir(db, o.comprador))) return { ok: false, error: "ya_tienes_sala" };
  const comprador = await db.prepare("SELECT email, balance_cents, creator_balance_cents FROM users WHERE id = ?").bind(o.comprador).first<{ email: string; balance_cents: number; creator_balance_cents: number }>();
  if (!comprador || gastable(comprador) < o.monto_cents) return { ok: false, error: "sin_saldo" };

  // 0. La oferta se aparta: mientras se cobra queda «cobrando», y ni retirarla,
  //    ni rechazarla, ni el vencimiento la pueden pisar. Solo si sigue como se
  //    leyó y no ha vencido.
  const previo = o.estado;
  //    Queda apuntado desde cuándo, cómo estaba y cuál va a ser SU traspaso:
  //    si esto se cae a medias, el vigilante la termina o la suelta mirando
  //    ese traspaso y ningún otro (resolverOfertaAtorada).
  const traspasoId = newId("trp");
  const apartada = await db.prepare("UPDATE ofertas SET estado = 'cobrando', cobrando_desde = unixepoch(), estado_previo = ?, traspaso_id = ? WHERE id = ? AND estado = ? AND vence > unixepoch()").bind(previo, traspasoId, o.id, previo).run();
  if (!apartada.meta.changes) return { ok: false, error: "ya_no_esta_pendiente" };
  const soltar = () => db.prepare("UPDATE ofertas SET estado = ?, cobrando_desde = NULL WHERE id = ? AND estado = 'cobrando'").bind(previo, o.id).run();

  // 1. Se cobra (idempotente por oferta). En la misma transacción se apunta
  //    en la oferta de dónde salió cada peso: así, si hay que regresarlo
  //    después, vuelve a donde estaba.
  const cobro = await cobrarConAsientos(db, {
    userId: o.comprador, amountCents: o.monto_cents, type: "compra_link", refId: o.id, idemKey: `compra_link:${o.id}`,
    despues: (ldg, parte) => [
      db.prepare("UPDATE ofertas SET de_recarga_cents = ?, de_ganado_cents = ? WHERE id = ? AND EXISTS (SELECT 1 FROM ledger WHERE id = ?)").bind(parte.deRecarga, parte.deGanado, o.id, ldg),
    ],
  });
  if (!cobro.ok) {
    await soltar();
    return { ok: false, error: cobro.motivo === "duplicado" ? "ya_cobrada" : "sin_saldo" };
  }
  // 2. La sala cambia de dueño. Si algo truena en medio, se mira cómo quedó
  //    de verdad el traspaso de ESTA venta antes de decidir (pasa a «hecho»
  //    en la misma transacción que cambia al dueño): nunca se regresa dinero
  //    de una sala que sí pasó, ni se queda con dinero de una que no pasó.
  let r: Resultado;
  try {
    const t = await crearTraspaso(env, { roomId: sala.id, deUser: o.vendedor, paraEmail: comprador.email.toLowerCase(), tipo: "venta", dias: 1, id: traspasoId });
    r = await ejecutarTraspaso(env, t, o.comprador);
  } catch (err) {
    console.error("compraventa traspaso", o.id, err);
    r = { ok: false, error: "no_se_pudo_pasar" };
  }
  const hecho = await db.prepare("SELECT 1 FROM traspasos WHERE id = ? AND estado = 'hecho'").bind(traspasoId).first();
  const paso = !!hecho;
  if (!paso) {
    // No se pudo pasar (algo cambió en medio): se le regresa todo a quien
    // compra, cada peso a donde estaba (lo recargado a lo recargado, lo ganado
    // a lo ganado, que se puede retirar), y la oferta se cae. Su traspaso se
    // cancela primero y el regreso exige que no esté hecho: todo o nada.
    const noHecho = { sql: "NOT EXISTS (SELECT 1 FROM traspasos WHERE id = ? AND estado = 'hecho')", binds: [traspasoId] };
    await db.batch([
      db.prepare("UPDATE traspasos SET estado = 'cancelado', resuelto = unixepoch() WHERE id = ? AND estado = 'pendiente'").bind(traspasoId),
      ...(cobro.deRecarga > 0 ? asientosAbono(db, { userId: o.comprador, cents: cobro.deRecarga, type: "compra_link_reembolso", refId: o.id, idemKey: `compra_link_reembolso:${o.id}`, field: "balance_cents", si: noHecho }) : []),
      ...(cobro.deGanado > 0 ? asientosAbono(db, { userId: o.comprador, cents: cobro.deGanado, type: "compra_link_reembolso_ganado", refId: o.id, idemKey: `compra_link_reembolso_ganado:${o.id}`, field: "creator_balance_cents", si: noHecho }) : []),
      db.prepare(`UPDATE ofertas SET estado = 'cancelada', resuelto = unixepoch() WHERE id = ? AND estado = 'cobrando' AND ${noHecho.sql}`).bind(o.id, ...noHecho.binds),
    ]);
    return { ok: false, error: r.ok ? "no_se_pudo_pasar" : r.error };
  }
  // 3. A quien vende le llega lo suyo como ganancia, y la oferta queda pagada:
  //    juntos, en una transacción.
  const { seller } = ventaSplit(o.monto_cents);
  await db.batch([
    ...asientosAbono(db, { userId: o.vendedor, cents: seller, type: "venta_link", refId: o.id, idemKey: `venta_link:${o.id}`, field: "creator_balance_cents" }),
    db.prepare("UPDATE ofertas SET estado = 'pagada', resuelto = unixepoch() WHERE id = ?").bind(o.id),
  ]);
  return { ok: true, slug: sala.slug };
}

export async function crearOferta(env: Env, sala: Sala, comprador: string, monto: number): Promise<Oferta> {
  const o: Oferta = {
    id: newId("ofr"), room_id: sala.id, vendedor: sala.owner_id, comprador, monto_cents: monto, estado: "pendiente",
    creado: Math.floor(Date.now() / 1000), vence: Math.floor(Date.now() / 1000) + DIAS_OFERTA * DIA, resuelto: null,
  };
  await env.DB.batch([
    // Una oferta viva por persona y sala: la nueva sustituye a la anterior.
    env.DB.prepare("UPDATE ofertas SET estado = 'retirada', resuelto = unixepoch() WHERE room_id = ? AND comprador = ? AND estado = 'pendiente'").bind(sala.id, comprador),
    env.DB.prepare("INSERT INTO ofertas (id, room_id, vendedor, comprador, monto_cents, estado, creado, vence) VALUES (?, ?, ?, ?, ?, 'pendiente', ?, ?)")
      .bind(o.id, o.room_id, o.vendedor, o.comprador, o.monto_cents, o.creado, o.vence),
  ]);
  return o;
}

// ── Avisos por correo ────────────────────────────────────────────────────
async function avisar(env: Env, userId: string, asunto: string, titulo: string, cuerpo: string, boton = "Ir a mi monedero") {
  try {
    const u = await env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(userId).first<{ email: string }>();
    if (!u) return;
    const liga = `${env.APP_URL}/app/monedero#compraventa`;
    await sendEmail(env.RESEND_API_KEY, {
      to: u.email,
      ...correo({ appUrl: env.APP_URL, asunto, badge: "🔑 Tu link", titulo, cuerpo: escapeHtml(cuerpo), lineas: [cuerpo], boton, liga }),
    });
  } catch (err) {
    console.error("aviso compraventa", err);
  }
}

export async function avisarOferta(env: Env, o: Oferta, slug: string) {
  const host = env.APP_URL.replace(/^https?:\/\//, "");
  await avisar(env, o.vendedor, `Te ofrecen ${fmtMXN(o.monto_cents)} por ${host}/${slug}`, `Te ofrecen ${fmtMXN(o.monto_cents)} por tu link`,
    `Alguien ofrece ${fmtMXN(o.monto_cents)} por ${host}/${slug}. Tienes ${DIAS_OFERTA} días para aceptarla o rechazarla desde tu monedero.`, "Ver la oferta");
}

export async function avisarVenta(env: Env, o: Oferta, slug: string) {
  const host = env.APP_URL.replace(/^https?:\/\//, "");
  const { seller } = ventaSplit(o.monto_cents);
  await avisar(env, o.vendedor, `Vendiste ${host}/${slug}`, `Vendiste ${host}/${slug}`,
    `La venta se cerró en ${fmtMXN(o.monto_cents)}. Te llegaron ${fmtMXN(seller)} a lo ganado (la casa se queda 1 de cada 10 pesos). Ya tienes una sala nueva.`);
  await avisar(env, o.comprador, `${host}/${slug} ya es tuyo`, `${host}/${slug} ya es tuyo`,
    `Compraste ${host}/${slug} en ${fmtMXN(o.monto_cents)}: el mismo link, sus seguidores y su historia. Desde hoy transmites y cobras ahí.`);
}

export async function avisarAceptada(env: Env, o: Oferta, slug: string) {
  const host = env.APP_URL.replace(/^https?:\/\//, "");
  await avisar(env, o.comprador, `Aceptaron tu oferta por ${host}/${slug}`, "Aceptaron tu oferta",
    `Aceptaron tu oferta de ${fmtMXN(o.monto_cents)} por ${host}/${slug}. Recarga lo que falte y págala desde tu monedero en ${DIAS_PARA_PAGAR} días.`, "Pagar y recibir el link");
}

// ── Ofertas que se quedaron a medias ─────────────────────────────────────
/** Una oferta lleva «cobrando» solo unos segundos. Si sigue así pasado este
 *  tiempo, quien la cobraba ya no existe (se cayó a medias). */
export const OFERTA_ATORADA_SEG = 600;

export type Desatorada =
  | { hecho: "terminada" | "regresada" | "soltada"; slug?: string }
  | { hecho: "nada"; por: string };

/**
 * Termina o regresa una oferta que se quedó en «cobrando». Decide mirando lo
 * que de verdad pasó, no lo que debía pasar, y lo mira en el traspaso de
 * ESTA venta (`ofertas.traspaso_id`), no en quién es dueño hoy: quien compró
 * pudo pasar la sala a alguien más después, y la sala pudo llegarle por otra
 * vía.
 *  · sin cobro en el libro: no se movió dinero; la oferta vuelve a como estaba;
 *  · con cobro y su traspaso hecho: se le paga a quien vendió y queda pagada;
 *  · con cobro y su traspaso sin hacer: ese traspaso (y ningún otro) se
 *    cancela, el dinero regresa a quien compró, cada peso a donde estaba, y
 *    la oferta se cancela. Todo en una transacción que exige que el traspaso
 *    siga sin hacerse.
 * Todo con las mismas llaves de liquidar(): repetirlo no paga ni regresa dos
 * veces. Lo que no se puede decidir con certeza no se toca («nada»).
 */
export async function resolverOfertaAtorada(env: Env, ofertaId: string): Promise<Desatorada> {
  const db = env.DB;
  // Se aparta la revisión: dos vueltas a la vez no trabajan la misma oferta,
  // y una oferta que se está cobrando ahora mismo no se toca.
  const mia = await db.prepare(
    "UPDATE ofertas SET cobrando_desde = unixepoch() WHERE id = ? AND estado = 'cobrando' AND COALESCE(cobrando_desde, creado) <= unixepoch() - ?"
  ).bind(ofertaId, OFERTA_ATORADA_SEG).run();
  if (!mia.meta.changes) return { hecho: "nada", por: "no_esta_atorada" };
  const o = await db.prepare("SELECT * FROM ofertas WHERE id = ?").bind(ofertaId).first<Oferta & { estado_previo: string | null; de_recarga_cents: number | null; de_ganado_cents: number | null; traspaso_id: string | null }>();
  if (!o) return { hecho: "nada", por: "no_existe" };
  const [cobro, pagoVendedor, sala, reembolso, traspaso] = await Promise.all([
    db.prepare("SELECT id FROM ledger WHERE idem_key = ?").bind(`compra_link:${o.id}`).first<{ id: string }>(),
    db.prepare("SELECT 1 FROM ledger WHERE idem_key = ?").bind(`venta_link:${o.id}`).first(),
    db.prepare("SELECT slug FROM rooms WHERE id = ?").bind(o.room_id).first<{ slug: string }>(),
    db.prepare("SELECT 1 FROM ledger WHERE idem_key IN (?, ?)").bind(`compra_link_reembolso:${o.id}`, `compra_link_reembolso_ganado:${o.id}`).first(),
    o.traspaso_id
      ? db.prepare("SELECT estado, room_id, de_user, para_user FROM traspasos WHERE id = ? AND tipo = 'venta'").bind(o.traspaso_id).first<{ estado: string; room_id: string; de_user: string; para_user: string | null }>()
      : null,
  ]);
  const sigueCobrando = "EXISTS (SELECT 1 FROM ofertas WHERE id = ? AND estado = 'cobrando')";

  if (!cobro) {
    // No se cobró nada: vuelve a como estaba (o vence, si ya se le pasó el plazo).
    const previo = o.estado_previo === "aceptada" ? "aceptada" : "pendiente";
    await db.prepare(
      `UPDATE ofertas SET estado = CASE WHEN vence > unixepoch() THEN ? ELSE 'vencida' END,
              resuelto = CASE WHEN vence > unixepoch() THEN NULL ELSE unixepoch() END, cobrando_desde = NULL
        WHERE id = ? AND estado = 'cobrando' AND NOT EXISTS (SELECT 1 FROM ledger WHERE idem_key = ?)`
    ).bind(previo, o.id, `compra_link:${o.id}`).run();
    return { hecho: "soltada" };
  }
  if (reembolso && pagoVendedor) return { hecho: "nada", por: "regresada_y_pagada" };
  // Sin su traspaso apuntado (ofertas de antes) no se puede saber si la sala
  // pasó por esta venta: lo decide una persona.
  if (!o.traspaso_id) return { hecho: "nada", por: "sin_traspaso_apuntado" };
  if (traspaso && (traspaso.room_id !== o.room_id || traspaso.de_user !== o.vendedor)) return { hecho: "nada", por: "traspaso_de_otra_venta" };

  if (traspaso?.estado === "hecho") {
    // La sala pasó por ESTA venta (sea de quien sea hoy): se paga a quien vendió.
    if (reembolso) return { hecho: "nada", por: "regresada_y_la_sala_paso" };
    if (traspaso.para_user !== o.comprador) return { hecho: "nada", por: "la_sala_paso_a_otra_persona" };
    const { seller } = ventaSplit(o.monto_cents);
    const hecho = { sql: `${sigueCobrando} AND EXISTS (SELECT 1 FROM traspasos WHERE id = ? AND estado = 'hecho')`, binds: [o.id, o.traspaso_id] };
    await db.batch([
      ...asientosAbono(db, { userId: o.vendedor, cents: seller, type: "venta_link", refId: o.id, idemKey: `venta_link:${o.id}`, field: "creator_balance_cents", si: hecho }),
      db.prepare("UPDATE ofertas SET estado = 'pagada', resuelto = unixepoch() WHERE id = ? AND estado = 'cobrando' AND EXISTS (SELECT 1 FROM ledger WHERE idem_key = ?)").bind(o.id, `venta_link:${o.id}`),
    ]);
    const quedo = await db.prepare("SELECT estado FROM ofertas WHERE id = ?").bind(o.id).first<{ estado: string }>();
    return quedo?.estado === "pagada" ? { hecho: "terminada", slug: sala?.slug } : { hecho: "nada", por: "cambio_en_medio" };
  }

  // Su traspaso no se hizo (pendiente, cancelado, vencido o ni se creó): el
  // dinero regresa. Si a quien vendía ya se le pagó, o no se sabe de dónde
  // salió cada peso (ofertas de antes), lo decide una persona.
  if (pagoVendedor) return { hecho: "nada", por: "pagada_sin_pasar_la_sala" };
  const deRecarga = o.de_recarga_cents, deGanado = o.de_ganado_cents;
  if (deRecarga === null || deGanado === null || deRecarga < 0 || deGanado < 0 || deRecarga + deGanado !== o.monto_cents) return { hecho: "nada", por: "sin_desglose_del_cobro" };
  // Dentro de la transacción: primero se cancela ESE traspaso si seguía
  // pendiente (ya nadie lo puede ejecutar) y cada paso exige que no esté hecho.
  const noPaso = { sql: `${sigueCobrando} AND NOT EXISTS (SELECT 1 FROM traspasos WHERE id = ? AND estado = 'hecho')`, binds: [o.id, o.traspaso_id] };
  await db.batch([
    db.prepare(`UPDATE traspasos SET estado = 'cancelado', resuelto = unixepoch() WHERE id = ? AND estado = 'pendiente' AND ${sigueCobrando}`).bind(o.traspaso_id, o.id),
    ...(deRecarga > 0 ? asientosAbono(db, { userId: o.comprador, cents: deRecarga, type: "compra_link_reembolso", refId: o.id, idemKey: `compra_link_reembolso:${o.id}`, field: "balance_cents", si: noPaso }) : []),
    ...(deGanado > 0 ? asientosAbono(db, { userId: o.comprador, cents: deGanado, type: "compra_link_reembolso_ganado", refId: o.id, idemKey: `compra_link_reembolso_ganado:${o.id}`, field: "creator_balance_cents", si: noPaso }) : []),
    db.prepare("UPDATE ofertas SET estado = 'cancelada', resuelto = unixepoch() WHERE id = ? AND estado = 'cobrando' AND NOT EXISTS (SELECT 1 FROM traspasos WHERE id = ? AND estado = 'hecho')").bind(o.id, o.traspaso_id),
  ]);
  const quedo = await db.prepare("SELECT estado FROM ofertas WHERE id = ?").bind(o.id).first<{ estado: string }>();
  return quedo?.estado === "cancelada" ? { hecho: "regresada", slug: sala?.slug } : { hecho: "nada", por: "cambio_en_medio" };
}

/** Cron: ofertas y aceptaciones viejas, vencidas. */
export async function vencerOfertas(env: Env): Promise<number> {
  const r = await env.DB.prepare("UPDATE ofertas SET estado = 'vencida', resuelto = unixepoch() WHERE estado IN ('pendiente', 'aceptada') AND vence <= unixepoch()").run();
  return r.meta.changes ?? 0;
}
