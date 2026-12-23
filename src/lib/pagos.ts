// RLR
// Pagar en veme.la, lo más simple posible (hoy con Stripe; mañana Orkesta):
//  · La primera vez, Stripe Checkout (Apple Pay / Google Pay / tarjeta). La
//    tarjeta se queda guardada en Stripe; aquí solo marca y últimos 4.
//  · Después, un toque: se cobra la tarjeta guardada sin salir de la sala y
//    la acción (entrar, otra hora, mandar dinero, membresía) sigue sola.
//  · Si el banco pide verificar o rechaza, se vuelve a Checkout, y Checkout
//    regresa directo a donde estaba la persona.
// Todo abono de dinero pasa por la misma llave `recarga:<id de Stripe>`: el
// webhook y la confirmación al volver pueden llegar juntos y solo uno abona.
import type { Env } from "../env";
import type { User } from "./db";
import { creditLedger, gastable, newId } from "./db";
import { stripeCreateCustomer, stripeGetAccount, type SesionCheckout, type TarjetaStripe } from "./stripe";
import { sendEmail, walletRechargeEmail, avisarError } from "./email";
import { emitEvent } from "./webhooks";

/** Lo mínimo que Stripe cobra en pesos ($10) y lo más que se carga de una vez. */
export const PAGO_MIN_CENTS = 1000;
export const PAGO_MAX_CENTS = 500_000;
/** Lo más que se cobra con un toque en 24 horas; más que eso pasa por Checkout
 *  (si alguien se roba la sesión, no puede vaciar la tarjeta). */
export const UN_TOQUE_TOPE_DIA_CENTS = 500_000;

// ── Cobrar del monedero y repartir en una sola transacción ─────────────
// El cobro, el abono a quien recibe y el registro de lo comprado (pase,
// propina, membresía) van en el mismo batch de D1: o pasan todos o no pasa
// ninguno. Nunca queda alguien cobrado sin lo que compró ni un creador sin
// lo suyo.

/** Una condición extra (SQL con sus parámetros) que tiene que cumplirse en el
 *  mismo instante del cobro: «no hay otro pase vigente», «cabe en el tope». */
export type Condicion = { sql: string; binds: unknown[] };

export type Cobro =
  | { ok: true; ledgerId: string; deRecarga: number; deGanado: number }
  | { ok: false; motivo: "duplicado" | "rechazado" };

/**
 * Cobra `amountCents` del dinero gastable (primero lo recargado, luego lo
 * ganado), con la misma regla que debitarGastable, y en la MISMA transacción
 * corre `despues(ledgerId)`: cada sentencia de ahí debe ir condicionada a que
 * exista ese apunte (`asientosAbono(..., siLedger)` o `WHERE EXISTS (SELECT 1
 * FROM ledger WHERE id = ?)`), así solo se escribe si el cobro pasó. `despues`
 * recibe también de dónde salió el dinero (lo recargado y lo ganado).
 * «duplicado»: la llave ya estaba cobrada. «rechazado»: no alcanzó o la
 * condición no se cumplió.
 */
export async function cobrarConAsientos(
  db: D1Database,
  p: { userId: string; amountCents: number; type: string; refId: string | null; idemKey: string; condicion?: Condicion; despues?: (ledgerId: string, parte: { deRecarga: number; deGanado: number }) => D1PreparedStatement[] }
): Promise<Cobro> {
  if (!(p.amountCents > 0)) return { ok: false, motivo: "rechazado" };
  const cond = p.condicion ? ` AND (${p.condicion.sql})` : "";
  for (let intento = 0; intento < 2; intento++) {
    const u = await db.prepare("SELECT balance_cents, creator_balance_cents FROM users WHERE id = ?").bind(p.userId).first<{ balance_cents: number; creator_balance_cents: number }>();
    if (!u || gastable(u) < p.amountCents) break;
    const deRecarga = Math.min(Math.max(0, u.balance_cents), p.amountCents);
    const deGanado = p.amountCents - deRecarga;
    const ledgerId = newId("ldg");
    const res = await db.batch([
      db.prepare(
        `INSERT INTO ledger (id, user_id, amount_cents, type, ref_id, idem_key)
         SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM ledger WHERE idem_key = ?)
           AND EXISTS (SELECT 1 FROM users WHERE id = ? AND balance_cents = ? AND creator_balance_cents = ?)${cond}`
      ).bind(ledgerId, p.userId, -p.amountCents, p.type, p.refId, p.idemKey, p.idemKey, p.userId, u.balance_cents, u.creator_balance_cents, ...(p.condicion?.binds ?? [])),
      db.prepare(
        `UPDATE users SET balance_cents = balance_cents - ?, creator_balance_cents = creator_balance_cents - ?
          WHERE id = ? AND balance_cents = ? AND creator_balance_cents = ? AND EXISTS (SELECT 1 FROM ledger WHERE id = ?)`
      ).bind(deRecarga, deGanado, p.userId, u.balance_cents, u.creator_balance_cents, ledgerId),
      ...(p.despues?.(ledgerId, { deRecarga, deGanado }) ?? []),
    ]);
    if (res[1].meta.changes === 1) return { ok: true, ledgerId, deRecarga, deGanado };
    if (await db.prepare("SELECT 1 FROM ledger WHERE idem_key = ?").bind(p.idemKey).first()) return { ok: false, motivo: "duplicado" };
  }
  return { ok: false, motivo: "rechazado" };
}

/** Los dos pasos de un abono (apunte + saldo) para meterlos en un batch. Con
 *  `siLedger`, solo abona si existe ese apunte (el cobro que lo paga); con
 *  `si`, solo si esa condición se cumple en ese mismo instante. La llave
 *  decide: nunca abona dos veces. */
export function asientosAbono(
  db: D1Database,
  a: { userId: string; cents: number; type: string; refId: string | null; idemKey: string; field: "balance_cents" | "creator_balance_cents"; siLedger?: string; si?: Condicion }
): D1PreparedStatement[] {
  const id = newId("ldg");
  const condiciones = [...(a.siLedger ? ["EXISTS (SELECT 1 FROM ledger WHERE id = ?)"] : []), ...(a.si ? [`(${a.si.sql})`] : [])];
  const guarda = condiciones.length ? ` WHERE ${condiciones.join(" AND ")}` : "";
  return [
    db.prepare(`INSERT OR IGNORE INTO ledger (id, user_id, amount_cents, type, ref_id, idem_key) SELECT ?, ?, ?, ?, ?, ?${guarda}`)
      .bind(id, a.userId, a.cents, a.type, a.refId, a.idemKey, ...(a.siLedger ? [a.siLedger] : []), ...(a.si?.binds ?? [])),
    db.prepare(`UPDATE users SET ${a.field} = ${a.field} + ? WHERE id = ? AND EXISTS (SELECT 1 FROM ledger WHERE id = ?)`).bind(a.cents, a.userId, id),
  ];
}

export function montoValido(cents: unknown): cents is number {
  return typeof cents === "number" && Number.isInteger(cents) && cents % 100 === 0 && cents >= PAGO_MIN_CENTS && cents <= PAGO_MAX_CENTS;
}

export interface Tarjeta { pm: string; marca: string; ultimos4: string; mes: number; anio: number }

export function leerTarjeta(raw: string | null | undefined): Tarjeta | null {
  if (!raw) return null;
  try {
    const t = JSON.parse(raw);
    return t && typeof t.pm === "string" ? t : null;
  } catch {
    return null;
  }
}

/** Lo que se le enseña a la persona: nunca el id del método. */
export function tarjetaPublica(raw: string | null | undefined): { marca: string; ultimos4: string; vence: string } | null {
  const t = leerTarjeta(raw);
  if (!t) return null;
  return { marca: nombreMarca(t.marca), ultimos4: t.ultimos4, vence: `${String(t.mes).padStart(2, "0")}/${String(t.anio).slice(-2)}` };
}

function nombreMarca(m: string): string {
  return ({ visa: "Visa", mastercard: "Mastercard", amex: "American Express", discover: "Discover", jcb: "JCB", diners: "Diners", unionpay: "UnionPay" } as Record<string, string>)[m] || "Tarjeta";
}

/** El cliente de Stripe de la persona; se crea la primera vez que paga. */
export async function asegurarCliente(env: Env, user: User): Promise<string> {
  if (user.stripe_customer_id) return user.stripe_customer_id;
  const cliente = await stripeCreateCustomer(env.STRIPE_SECRET_KEY, { userId: user.id, email: user.email, name: user.name });
  await env.DB.prepare("UPDATE users SET stripe_customer_id = ? WHERE id = ? AND stripe_customer_id IS NULL").bind(cliente.id, user.id).run();
  const u = await env.DB.prepare("SELECT stripe_customer_id FROM users WHERE id = ?").bind(user.id).first<{ stripe_customer_id: string | null }>();
  return u?.stripe_customer_id || cliente.id;
}

export async function guardarTarjeta(env: Env, userId: string, pm: TarjetaStripe | string | null | undefined): Promise<boolean> {
  if (!pm || typeof pm === "string" || !pm.card?.last4) return false;
  const t: Tarjeta = { pm: pm.id, marca: pm.card.brand || "", ultimos4: pm.card.last4, mes: pm.card.exp_month || 0, anio: pm.card.exp_year || 0 };
  await env.DB.prepare("UPDATE users SET tarjeta = ? WHERE id = ?").bind(JSON.stringify(t), userId).run();
  return true;
}

/** Abona una sesión de Checkout ya pagada (venga del webhook o de la vuelta
 *  a la página). Devuelve si esta llamada fue la que abonó. */
export async function acreditarCheckout(env: Env, s: SesionCheckout, userIdEsperado?: string): Promise<{ ok: boolean; acreditado: boolean; userId?: string; cents?: number }> {
  const userId = s.metadata?.user_id;
  if (!userId || s.metadata?.kind !== "recarga") return { ok: false, acreditado: false };
  if (userIdEsperado && userId !== userIdEsperado) return { ok: false, acreditado: false };
  if (s.payment_status !== "paid" || s.currency !== "mxn") return { ok: false, acreditado: false, userId };
  // Lo que de verdad se cobró, no lo que decía la etiqueta.
  const cents = Number(s.amount_total ?? 0);
  if (!Number.isSafeInteger(cents) || cents <= 0) return { ok: false, acreditado: false, userId };
  const acreditado = await creditLedger(env.DB, userId, cents, "recarga", s.id, `recarga:${s.id}`, "balance_cents");
  // La tarjeta solo la guarda quien abonó: repetir un Checkout viejo no pisa
  // la tarjeta que la persona guardó después.
  const pi = s.payment_intent && typeof s.payment_intent === "object" ? s.payment_intent : null;
  // Si de ese pago ya había un reembolso o una disputa, se descuenta en seguida.
  await reconciliarAbono(env, typeof s.payment_intent === "string" ? s.payment_intent : pi?.id, userId, s.id, cents);
  if (pi && acreditado) await guardarTarjeta(env, userId, pi.payment_method);
  if (acreditado) await despuesDeRecarga(env, userId, cents, s.id);
  return { ok: true, acreditado, userId, cents };
}

/** Recibo por correo y aviso al webhook del creador, una sola vez por pago. */
export async function despuesDeRecarga(env: Env, userId: string, cents: number, referencia: string): Promise<void> {
  const user = await env.DB.prepare("SELECT email, name, avatar_url, balance_cents FROM users WHERE id = ?")
    .bind(userId)
    .first<{ email: string; name: string; avatar_url: string | null; balance_cents: number }>();
  await emitEvent(env, userId, "wallet.recharged", { amount_cents: cents, balance_cents: user?.balance_cents ?? null, referencia }).catch(() => {});
  if (!user) return;
  try {
    const ok = await sendEmail(env.RESEND_API_KEY, {
      to: user.email,
      ...walletRechargeEmail({
        appUrl: env.APP_URL,
        name: user.name,
        avatarUrl: user.avatar_url,
        amountCents: cents,
        newBalanceCents: user.balance_cents,
        at: Math.floor(Date.now() / 1000),
        reference: referencia,
      }),
    });
    if (!ok) throw new Error("sendEmail devolvió false (Resend rechazó el envío)");
  } catch (err) {
    // El dinero ya está abonado: el correo nunca tumba el pago, pero se avisa.
    // Con freno: si Resend está caído fallan todos, y uno por hora basta.
    await avisarError(env, "recibo de recarga", {
      subject: "🔴 Falló el correo de recarga de saldo",
      html: `<pre style="white-space:pre-wrap; font-family:monospace;">user_id: ${userId}\nref: ${referencia}\namount_cents: ${cents}\n\n${String((err as Error)?.stack || err)}</pre>`,
      text: `user_id: ${userId} ref: ${referencia} amount_cents: ${cents}\n${String((err as Error)?.stack || err)}`,
    });
  }
}

/** Cuánto se ha cobrado con un toque en las últimas 24 horas. */
export async function unToqueHoy(env: Env, userId: string): Promise<number> {
  const r = await env.DB.prepare(
    "SELECT COALESCE(SUM(amount_cents), 0) AS t FROM ledger WHERE user_id = ? AND type = 'recarga' AND ref_id LIKE 'pi\\_%' ESCAPE '\\' AND created_at > unixepoch() - 86400"
  ).bind(userId).first<{ t: number }>();
  return r?.t ?? 0;
}

// ── El tope de un toque, sin carrera ─────────────────────────────────────
// Antes de llamar a Stripe se aparta el importe en una sola sentencia: lo ya
// cobrado hoy, más lo que se está cobrando en este momento, más este cobro,
// tiene que caber en el tope. Dos cobros a la vez no lo pasan: el segundo ya
// ve la reserva del primero. La reserva se borra al terminar (abonado o
// rechazado). Si no se supo qué pasó con el cobro, sigue contando hasta que
// se concilie con Stripe (el webhook o el vigilante la sueltan por la llave
// del intento, que viaja en el pago) y, a más tardar, las 24 horas del tope.

/** Cuánto cuenta una reserva sin resolver: lo mismo que protege el tope. */
export const UN_TOQUE_RESERVA_SEG = 86400;

export type ReservaUnToque = { ok: true; id: string } | { ok: false; motivo: "tope_del_dia" | "un_toque_apagado" | "llave_usada" };

/** El id de la reserva de un intento (también es su llave de idempotencia en Stripe). */
export const idReservaUnToque = (userId: string, llave: string) => `untoque:${userId}:${llave}`;

export async function reservarUnToque(env: Env, userId: string, llave: string, cents: number): Promise<ReservaUnToque> {
  const id = idReservaUnToque(userId, llave);
  const [, ins] = await env.DB.batch([
    // Lo viejo de esta persona ya no cuenta ni ocupa lugar.
    env.DB.prepare("DELETE FROM un_toque_reservas WHERE user_id = ? AND creado <= unixepoch() - ?").bind(userId, UN_TOQUE_RESERVA_SEG),
    env.DB.prepare(
      `INSERT INTO un_toque_reservas (id, user_id, cents)
       SELECT ?1, ?2, ?3
        WHERE NOT EXISTS (SELECT 1 FROM un_toque_apagado WHERE user_id = ?2)
          AND (SELECT COALESCE(SUM(amount_cents), 0) FROM ledger WHERE user_id = ?2 AND type = 'recarga' AND ref_id LIKE 'pi\\_%' ESCAPE '\\' AND created_at > unixepoch() - 86400)
            + (SELECT COALESCE(SUM(cents), 0) FROM un_toque_reservas WHERE user_id = ?2 AND id != ?1)
            + ?3 <= ?4
       ON CONFLICT(id) DO NOTHING`
    ).bind(id, userId, cents, UN_TOQUE_TOPE_DIA_CENTS),
  ]);
  if (ins.meta.changes === 1) return { ok: true, id };
  // ¿Es el mismo intento repetido (doble toque)? Solo si es EL MISMO: misma
  // persona y mismo importe (el que ya está contado para el tope). Una llave
  // repetida con otro importe se rechaza, y una cuenta apagada no pasa
  // aunque tenga una reserva de antes.
  const ya = await env.DB.prepare("SELECT user_id, cents FROM un_toque_reservas WHERE id = ?").bind(id).first<{ user_id: string; cents: number }>();
  if (await unToqueApagado(env, userId)) return { ok: false, motivo: "un_toque_apagado" };
  if (!ya) return { ok: false, motivo: "tope_del_dia" };
  if (ya.user_id !== userId || ya.cents !== cents) return { ok: false, motivo: "llave_usada" };
  return { ok: true, id };
}

/** Stripe dijo que no cobró: el importe deja de contar para el tope. */
export async function soltarUnToque(env: Env, reservaId: string): Promise<void> {
  await env.DB.prepare("DELETE FROM un_toque_reservas WHERE id = ?").bind(reservaId).run();
}

/** Abona un cobro de un toque (llave `recarga:<pi_…>`, la misma del webhook y
 *  del vigilante) y suelta su reserva en la misma transacción: el importe
 *  nunca cuenta dos veces para el tope. Si de ese pago ya había un reembolso
 *  o una disputa registrados, se descuenta en seguida. Devuelve si esta
 *  llamada abonó. */
export async function abonarUnToque(env: Env, userId: string, pagoId: string, cents: number, reservaId?: string | null): Promise<boolean> {
  if (!Number.isSafeInteger(cents) || cents <= 0) return false;
  const res = await env.DB.batch([
    ...asientosAbono(env.DB, { userId, cents, type: "recarga", refId: pagoId, idemKey: `recarga:${pagoId}`, field: "balance_cents" }),
    ...(reservaId ? [env.DB.prepare("DELETE FROM un_toque_reservas WHERE id = ? AND user_id = ?").bind(reservaId, userId)] : []),
  ]);
  await reconciliarAbono(env, pagoId, userId, pagoId, cents);
  return res[1].meta.changes === 1;
}

export async function unToqueApagado(env: Env, userId: string): Promise<boolean> {
  return !!(await env.DB.prepare("SELECT 1 FROM un_toque_apagado WHERE user_id = ?").bind(userId).first());
}

// ── Contracargos y reembolsos ────────────────────────────────────────────
// Cuando Stripe regresa a la tarjeta un pago que aquí ya se abonó (porque la
// persona lo disputó con su banco o porque la casa lo reembolsó), ese saldo
// ya no tiene dinero detrás. Se descuenta SOLO de lo recargado por esa
// persona y solo lo que haya: el saldo nunca queda negativo y lo ganado como
// creador no se toca. Lo que ya no estaba se apunta en `falta_cents` y se
// avisa. Si la disputa se gana, o el reembolso falla, lo descontado regresa.
//
// Lo que debe estar descontado de un pago («objetivo») es lo reembolsado
// vigente más todas sus disputas abiertas o perdidas (una fila por disputa),
// sin pasar de lo que aquí se abonó. Idempotente: el renglón guarda el
// objetivo ya atendido; el mismo aviso repetido lo deja igual y no mueve
// nada, y cualquier cambio mueve solo la diferencia.

/** Lo último que se sabe de un pago. */
export interface HechosDelPago {
  pago: string;
  userId: string;
  /** cs_… o pi_… con que se abonó (null si nunca se abonó aquí). */
  recargaRef: string | null;
  /** Lo que se abonó aquí por ese pago (0 si nunca se abonó). */
  cobradoCents: number;
  /** Acumulado reembolsado VIGENTE según el cargo en Stripe (puede bajar si un
   *  reembolso falla). undefined = no se le preguntó a Stripe; se conserva. */
  reembolsadoCents?: number;
  /** Cuándo se le preguntó a Stripe (Date.now() antes de la llamada): una
   *  lectura más vieja que la guardada no la pisa. */
  leidoMs?: number;
  /** La disputa de la que se trata, si hay (undefined = sin novedad). */
  disputa?: { id: string; estado: "abierta" | "ganada" | "perdida"; cents: number };
}

export interface ResultadoContracargo {
  /** Lo que se movió en ESTA llamada: negativo = descontado, positivo = regresado. */
  movidoCents: number;
  /** Lo que debería haberse descontado y ya no estaba en el saldo. */
  faltaCents: number;
  /** Esta llamada registró la disputa por primera vez. */
  disputaNueva: boolean;
  cambio: boolean;
}

type FilaContracargo = {
  pago: string; user_id: string; recarga_ref: string | null; cobrado_cents: number; reembolsado_cents: number;
  objetivo_cents: number; descontado_cents: number; falta_cents: number; version: number; leido_ms: number;
};

export async function aplicarContracargo(env: Env, h: HechosDelPago): Promise<ResultadoContracargo> {
  const db = env.DB;
  const entero = (n: unknown) => (Number.isSafeInteger(n) && (n as number) > 0 ? (n as number) : 0);
  await db.prepare("INSERT OR IGNORE INTO contracargos (pago, user_id, recarga_ref, cobrado_cents) VALUES (?, ?, ?, ?)").bind(h.pago, h.userId, h.recargaRef, entero(h.cobradoCents)).run();

  // La disputa tiene su propia fila. Una ya cerrada (ganada o perdida) no
  // cambia más: un aviso viejo de «abierta» que llega tarde no la reabre.
  let disputaNueva = false;
  let disputaCambio = false;
  if (h.disputa) {
    const antes = await db.prepare("SELECT pago FROM disputas WHERE id = ?").bind(h.disputa.id).first<{ pago: string }>();
    if (antes && antes.pago !== h.pago) throw new Error(`disputa ${h.disputa.id}: ya está apuntada en otro pago`);
    const r = await db.prepare(
      `INSERT INTO disputas (id, pago, user_id, estado, cents) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET estado = excluded.estado, cents = excluded.cents, actualizado = unixepoch()
        WHERE disputas.estado = 'abierta' AND (excluded.estado != disputas.estado OR excluded.cents != disputas.cents)`
    ).bind(h.disputa.id, h.pago, h.userId, h.disputa.estado, entero(h.disputa.cents)).run();
    disputaCambio = r.meta.changes === 1;
    disputaNueva = !antes && disputaCambio;
  }

  for (let intento = 0; intento < 4; intento++) {
    const [f, d] = await Promise.all([
      db.prepare("SELECT * FROM contracargos WHERE pago = ?").bind(h.pago).first<FilaContracargo>(),
      db.prepare("SELECT COALESCE(SUM(cents), 0) AS t FROM disputas WHERE pago = ? AND estado IN ('abierta', 'perdida')").bind(h.pago).first<{ t: number }>(),
    ]);
    if (!f) throw new Error(`contracargo sin renglón ${h.pago}`);
    // El renglón es de quien recibió el abono: un aviso con otro dueño no mueve nada.
    if (f.user_id !== h.userId) throw new Error(`contracargo ${h.pago}: el pago es de otra cuenta`);

    const cobrado = Math.max(f.cobrado_cents, entero(h.cobradoCents));
    // Lo reembolsado es lo que diga Stripe AHORA (puede bajar), salvo que lo
    // guardado venga de una lectura más reciente que esta.
    const lecturaVale = h.reembolsadoCents !== undefined && (h.leidoMs ?? 0) >= f.leido_ms;
    const reembolsado = lecturaVale ? entero(h.reembolsadoCents) : f.reembolsado_cents;
    const leido = lecturaVale ? Math.max(f.leido_ms, h.leidoMs ?? 0) : f.leido_ms;
    const ref = h.recargaRef ?? f.recarga_ref;
    const enDisputa = d?.t ?? 0;
    const objetivo = Math.min(cobrado, reembolsado + enDisputa);
    const delta = objetivo - f.objetivo_cents;

    // El renglón se actualiza solo si nadie más lo movió desde que se leyó
    // (su versión): dos avisos a la vez nunca descuentan dos veces.
    const guardar = (masSets = "", masBinds: unknown[] = [], guarda = "", guardaBinds: unknown[] = []) =>
      db.prepare(
        `UPDATE contracargos SET recarga_ref = ?, cobrado_cents = ?, reembolsado_cents = ?, leido_ms = ?,
                objetivo_cents = ?, version = version + 1, actualizado = unixepoch()${masSets}
          WHERE pago = ? AND version = ?${guarda}`
      ).bind(ref, cobrado, reembolsado, leido, objetivo, ...masBinds, h.pago, f.version, ...guardaBinds);
    const siApunte = " AND EXISTS (SELECT 1 FROM ledger WHERE id = ?)";

    if (delta === 0) {
      // Una disputa que cambió de estado también es novedad (se avisa), aunque no mueva dinero.
      const igual = cobrado === f.cobrado_cents && reembolsado === f.reembolsado_cents && ref === f.recarga_ref && !disputaCambio;
      if (igual) {
        // Nada cambió, pero queda dicho que esta lectura es la más nueva.
        if (leido > f.leido_ms) await db.prepare("UPDATE contracargos SET leido_ms = MAX(leido_ms, ?) WHERE pago = ?").bind(leido, h.pago).run();
        return { movidoCents: 0, faltaCents: f.falta_cents, disputaNueva, cambio: false };
      }
      if ((await guardar().run()).meta.changes === 1) return { movidoCents: 0, faltaCents: f.falta_cents, disputaNueva, cambio: true };
      continue;
    }

    const llave = `contracargo:${h.pago}:v${f.version + 1}`;
    if (delta > 0) {
      // Hay que descontar: solo de lo recargado y solo lo que haya.
      const u = await db.prepare("SELECT balance_cents FROM users WHERE id = ?").bind(h.userId).first<{ balance_cents: number }>();
      if (!u) throw new Error(`contracargo ${h.pago}: la cuenta no existe`);
      const tomar = Math.min(delta, Math.max(0, u.balance_cents));
      const falta = delta - tomar;
      if (tomar === 0) {
        // Nada que tomar: se apunta lo que falta, si el saldo sigue como se leyó.
        const r = await guardar(", falta_cents = falta_cents + ?", [falta], " AND EXISTS (SELECT 1 FROM users WHERE id = ? AND balance_cents = ?)", [h.userId, u.balance_cents]).run();
        if (r.meta.changes === 1) return { movidoCents: 0, faltaCents: f.falta_cents + falta, disputaNueva, cambio: true };
        continue;
      }
      const ledgerId = newId("ldg");
      // «reembolso_recarga»: la casa regresó el pago a la tarjeta.
      // «contracargo»: la persona lo disputó con su banco.
      const tipo = reembolsado > f.reembolsado_cents || enDisputa === 0 ? "reembolso_recarga" : "contracargo";
      const res = await db.batch([
        db.prepare(
          `INSERT INTO ledger (id, user_id, amount_cents, type, ref_id, idem_key)
           SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM ledger WHERE idem_key = ?)
             AND EXISTS (SELECT 1 FROM users WHERE id = ? AND balance_cents = ?)
             AND EXISTS (SELECT 1 FROM contracargos WHERE pago = ? AND version = ?)`
        ).bind(ledgerId, h.userId, -tomar, tipo, h.pago, llave, llave, h.userId, u.balance_cents, h.pago, f.version),
        db.prepare("UPDATE users SET balance_cents = balance_cents - ? WHERE id = ? AND balance_cents = ? AND EXISTS (SELECT 1 FROM ledger WHERE id = ?)").bind(tomar, h.userId, u.balance_cents, ledgerId),
        guardar(", descontado_cents = descontado_cents + ?, falta_cents = falta_cents + ?", [tomar, falta], siApunte, [ledgerId]),
      ]);
      if (res[2].meta.changes === 1) return { movidoCents: -tomar, faltaCents: f.falta_cents + falta, disputaNueva, cambio: true };
      continue; // el saldo o el renglón cambiaron en medio: se vuelve a leer
    }

    // delta < 0: una disputa se ganó o un reembolso falló: primero se perdona
    // lo que faltaba y después regresa lo que sí se había descontado.
    const baja = -delta;
    const perdon = Math.min(f.falta_cents, baja);
    const regresar = Math.min(f.descontado_cents, baja - perdon);
    if (regresar === 0) {
      if ((await guardar(", falta_cents = falta_cents - ?", [perdon]).run()).meta.changes === 1) return { movidoCents: 0, faltaCents: f.falta_cents - perdon, disputaNueva, cambio: true };
      continue;
    }
    const ledgerId = newId("ldg");
    const res = await db.batch([
      db.prepare(
        `INSERT INTO ledger (id, user_id, amount_cents, type, ref_id, idem_key)
         SELECT ?, ?, ?, 'contracargo_devuelto', ?, ? WHERE NOT EXISTS (SELECT 1 FROM ledger WHERE idem_key = ?)
           AND EXISTS (SELECT 1 FROM contracargos WHERE pago = ? AND version = ?)`
      ).bind(ledgerId, h.userId, regresar, h.pago, llave, llave, h.pago, f.version),
      db.prepare("UPDATE users SET balance_cents = balance_cents + ? WHERE id = ? AND EXISTS (SELECT 1 FROM ledger WHERE id = ?)").bind(regresar, h.userId, ledgerId),
      guardar(", descontado_cents = descontado_cents - ?, falta_cents = falta_cents - ?", [regresar, perdon], siApunte, [ledgerId]),
    ]);
    if (res[2].meta.changes === 1) return { movidoCents: regresar, faltaCents: f.falta_cents - perdon, disputaNueva, cambio: true };
  }
  throw new Error(`contracargo ${h.pago}: no se pudo aplicar (el saldo cambió varias veces en medio)`);
}

/**
 * Justo después de abonar un pago: si de ese pago ya había un reembolso o una
 * disputa registrados (llegaron ANTES que el abono, cuando todavía no había
 * nada que descontar), se descuenta ahora. Sin esto la persona se quedaría
 * con el dinero en la tarjeta y con el saldo. Si falla aquí, el vigilante lo
 * vuelve a intentar (revisa los renglones que no tienen su abono apuntado).
 */
export async function reconciliarAbono(env: Env, pago: string | null | undefined, userId: string, recargaRef: string, cents: number): Promise<void> {
  if (!pago) return;
  try {
    const hay = await env.DB.prepare("SELECT 1 FROM contracargos WHERE pago = ? AND (recarga_ref IS NULL OR cobrado_cents < ?)").bind(pago, cents).first();
    if (hay) await aplicarContracargo(env, { pago, userId, recargaRef, cobradoCents: cents });
  } catch (err) {
    console.error("reconciliar abono", pago, err instanceof Error ? err.message : String(err));
  }
}

/** Una disputa apaga el cobro de un toque de esa cuenta (paga por Checkout,
 *  donde el banco verifica). No se prende solo. */
export async function apagarUnToque(env: Env, userId: string, motivo: string): Promise<void> {
  await env.DB.prepare("INSERT OR IGNORE INTO un_toque_apagado (user_id, motivo) VALUES (?, ?)").bind(userId, motivo.slice(0, 120)).run();
}

// ── Retiros con estado propio ────────────────────────────────────────────
// Cada retiro tiene su renglón en `retiros`: nace «pendiente» en la misma
// transacción que aparta el dinero y solo puede terminar de una forma:
// «enviado» (la transferencia salió) o «devuelto» (Stripe dijo que no y el
// dinero regresó). Los dos pasos exigen que siga pendiente, así que aunque la
// petición y el vigilante lleguen juntos, nunca sale y además se regresa.

export interface Retiro {
  id: string; user_id: string; monto_cents: number; cuenta: string | null; ledger_id: string | null;
  estado: "pendiente" | "enviado" | "devuelto"; transfer_id: string | null; motivo: string | null;
  creado: number; revisado: number; resuelto: number | null;
}
export type MotivoDevuelto = "fondos_en_camino" | "cuenta_restringida" | "rechazo" | "no_salio";

const retiroEn = (estado: string) => `EXISTS (SELECT 1 FROM retiros WHERE id = ? AND estado = '${estado}')`;

/** Lo retirado de verdad (transferencias confirmadas) y, aparte, lo que está
 *  apartado sin confirmar. El apunte de un retiro lleva el id del retiro
 *  mientras está pendiente y el de la transferencia cuando salió: lo
 *  pendiente no cuenta como retirado. */
export async function totalRetirado(env: Env, userId: string): Promise<{ total: number; n: number; enRevision: number }> {
  const r = await env.DB.prepare(
    `SELECT COALESCE(SUM(CASE WHEN ref_id LIKE 'retiro\\_%' ESCAPE '\\' THEN 0 ELSE -amount_cents END), 0) AS total,
            COALESCE(SUM(CASE WHEN ref_id LIKE 'retiro\\_%' ESCAPE '\\' THEN 0 ELSE 1 END), 0) AS n,
            COALESCE(SUM(CASE WHEN ref_id LIKE 'retiro\\_%' ESCAPE '\\' THEN -amount_cents ELSE 0 END), 0) AS revision
       FROM ledger WHERE user_id = ? AND type = 'retiro'`
  ).bind(userId).first<{ total: number; n: number; revision: number }>();
  return { total: r?.total ?? 0, n: r?.n ?? 0, enRevision: r?.revision ?? 0 };
}

/** La transferencia salió: el retiro queda enviado y su apunte lleva el id de
 *  la transferencia. Devuelve si esta llamada fue la que lo cerró. */
export async function retiroEnviado(env: Env, r: Pick<Retiro, "id" | "ledger_id">, transferId: string): Promise<boolean> {
  const res = await env.DB.batch([
    env.DB.prepare("UPDATE retiros SET estado = 'enviado', transfer_id = ?, resuelto = unixepoch(), revisado = unixepoch() WHERE id = ? AND estado = 'pendiente'").bind(transferId, r.id),
    env.DB.prepare(`UPDATE ledger SET ref_id = ? WHERE id = ? AND type = 'retiro' AND ${retiroEn("enviado")}`).bind(transferId, r.ledger_id ?? "", r.id),
  ]);
  return res[0].meta.changes === 1;
}

/** Es seguro que no salió: el dinero regresa a lo ganado. La reserva queda
 *  como «retiro_fallido» y su devolución la cancela (llave
 *  `retiro_reembolso:<id>`: nunca regresa dos veces). */
export async function retiroDevuelto(env: Env, r: Pick<Retiro, "id" | "ledger_id" | "user_id" | "monto_cents">, motivo: MotivoDevuelto): Promise<boolean> {
  const res = await env.DB.batch([
    env.DB.prepare("UPDATE retiros SET estado = 'devuelto', motivo = ?, resuelto = unixepoch(), revisado = unixepoch() WHERE id = ? AND estado = 'pendiente'").bind(motivo, r.id),
    env.DB.prepare(`UPDATE ledger SET type = 'retiro_fallido' WHERE id = ? AND type = 'retiro' AND ${retiroEn("devuelto")}`).bind(r.ledger_id ?? "", r.id),
    ...asientosAbono(env.DB, {
      userId: r.user_id, cents: r.monto_cents, type: "retiro_fallido_reembolso", refId: r.id, idemKey: `retiro_reembolso:${r.id}`, field: "creator_balance_cents",
      si: { sql: retiroEn("devuelto"), binds: [r.id] },
    }),
  ]);
  return res[0].meta.changes === 1;
}

/** Por qué Stripe dijo que no, con el nombre que entienden las pantallas. Si
 *  la cuenta conectada quedó restringida, se le pregunta a Stripe y se baja
 *  `stripe_connect_payouts_enabled` para que el monedero vuelva a ofrecer
 *  «Conectar». */
export async function motivoDelRechazo(env: Env, err: { faltanFondos: boolean; cuentaRestringida: boolean }, userId: string, cuenta: string | null): Promise<MotivoDevuelto> {
  if (err.faltanFondos) return "fondos_en_camino";
  if (!err.cuentaRestringida || !cuenta) return "rechazo";
  let puede = false;
  try {
    const a = await stripeGetAccount(env.STRIPE_SECRET_KEY, cuenta);
    puede = !!a.payouts_enabled && (a.capabilities?.transfers ?? "active") === "active";
  } catch (e) {
    // Si Stripe no deja ni leer la cuenta, no puede recibir.
    console.error("cuenta conectada", userId, e instanceof Error ? e.message : String(e));
  }
  if (puede) return "rechazo";
  await env.DB.prepare("UPDATE users SET stripe_connect_payouts_enabled = 0 WHERE id = ? AND stripe_connect_account_id = ?").bind(userId, cuenta).run();
  return "cuenta_restringida";
}
