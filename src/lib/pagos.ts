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
import { creditLedger } from "./db";
import { stripeCreateCustomer, type SesionCheckout, type TarjetaStripe } from "./stripe";
import { sendEmail, walletRechargeEmail, ADMIN_EMAIL } from "./email";
import { emitEvent } from "./webhooks";

/** Lo mínimo que Stripe cobra en pesos ($10) y lo más que se carga de una vez. */
export const PAGO_MIN_CENTS = 1000;
export const PAGO_MAX_CENTS = 500_000;
/** Lo más que se cobra con un toque en 24 horas; más que eso pasa por Checkout
 *  (si alguien se roba la sesión, no puede vaciar la tarjeta). */
export const UN_TOQUE_TOPE_DIA_CENTS = 500_000;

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
  if (s.payment_status !== "paid" || (s.currency || "mxn") !== "mxn") return { ok: false, acreditado: false, userId };
  // Lo que de verdad se cobró, no lo que decía la etiqueta.
  const cents = Number(s.amount_total ?? 0);
  if (!(cents > 0)) return { ok: false, acreditado: false, userId };
  const acreditado = await creditLedger(env.DB, userId, cents, "recarga", s.id, `recarga:${s.id}`, "balance_cents");
  const pi = s.payment_intent && typeof s.payment_intent === "object" ? s.payment_intent : null;
  if (pi) await guardarTarjeta(env, userId, pi.payment_method);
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
