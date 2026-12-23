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
import { stripeCreateCustomer, type SesionCheckout, type TarjetaStripe } from "./stripe";
import { sendEmail, walletRechargeEmail, ADMIN_EMAIL } from "./email";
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
 * FROM ledger WHERE id = ?)`), así solo se escribe si el cobro pasó.
 * «duplicado»: la llave ya estaba cobrada. «rechazado»: no alcanzó o la
 * condición no se cumplió.
 */
export async function cobrarConAsientos(
  db: D1Database,
  p: { userId: string; amountCents: number; type: string; refId: string | null; idemKey: string; condicion?: Condicion; despues?: (ledgerId: string) => D1PreparedStatement[] }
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
      ...(p.despues?.(ledgerId) ?? []),
    ]);
    if (res[1].meta.changes === 1) return { ok: true, ledgerId, deRecarga, deGanado };
    if (await db.prepare("SELECT 1 FROM ledger WHERE idem_key = ?").bind(p.idemKey).first()) return { ok: false, motivo: "duplicado" };
  }
  return { ok: false, motivo: "rechazado" };
}

/** Los dos pasos de un abono (apunte + saldo) para meterlos en un batch. Con
 *  `siLedger`, solo abona si existe ese apunte (el cobro que lo paga). La
 *  llave decide: nunca abona dos veces. */
export function asientosAbono(
  db: D1Database,
  a: { userId: string; cents: number; type: string; refId: string | null; idemKey: string; field: "balance_cents" | "creator_balance_cents"; siLedger?: string }
): D1PreparedStatement[] {
  const id = newId("ldg");
  const guarda = a.siLedger ? " WHERE EXISTS (SELECT 1 FROM ledger WHERE id = ?)" : "";
  return [
    db.prepare(`INSERT OR IGNORE INTO ledger (id, user_id, amount_cents, type, ref_id, idem_key) SELECT ?, ?, ?, ?, ?, ?${guarda}`)
      .bind(id, a.userId, a.cents, a.type, a.refId, a.idemKey, ...(a.siLedger ? [a.siLedger] : [])),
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
    await sendEmail(env.RESEND_API_KEY, {
      to: ADMIN_EMAIL,
      subject: "🔴 Falló el correo de recarga de saldo",
      html: `<pre style="white-space:pre-wrap; font-family:monospace;">user_id: ${userId}\nref: ${referencia}\namount_cents: ${cents}\n\n${String((err as Error)?.stack || err)}</pre>`,
      text: `user_id: ${userId} ref: ${referencia} amount_cents: ${cents}\n${String((err as Error)?.stack || err)}`,
    }).catch(() => {});
  }
}

/** Cuánto se ha cobrado con un toque en las últimas 24 horas. */
export async function unToqueHoy(env: Env, userId: string): Promise<number> {
  const r = await env.DB.prepare(
    "SELECT COALESCE(SUM(amount_cents), 0) AS t FROM ledger WHERE user_id = ? AND type = 'recarga' AND ref_id LIKE 'pi\\_%' ESCAPE '\\' AND created_at > unixepoch() - 86400"
  ).bind(userId).first<{ t: number }>();
  return r?.t ?? 0;
}
