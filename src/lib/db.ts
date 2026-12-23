export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;
}

export interface User {
  id: string;
  google_id: string;
  email: string;
  name: string;
  avatar_url: string | null;
  /** Liga de Google de la que salió la copia de avatar_url (lib/fotos.ts). */
  avatar_google?: string | null;
  last_login?: number | null;
  /** Última visita con sesión (a lo más una vez por hora): personas activas. */
  last_seen?: number | null;
  /** JSON {letra, fondo} — los colores que la persona escogió; NULL = blanco y negro. */
  tema?: string | null;
  balance_cents: number;
  creator_balance_cents: number;
  stripe_connect_account_id: string | null;
  stripe_connect_payouts_enabled: number;
  stripe_customer_id?: string | null;
  /** JSON {pm, marca, ultimos4, mes, anio} — la tarjeta guardada en Stripe; NULL = ninguna. */
  tarjeta?: string | null;
  created_at: number;
  signup_utm_source: string | null;
  signup_utm_medium: string | null;
  signup_utm_campaign: string | null;
  /** JSON {clave:false} con los correos apagados; NULL = todos prendidos (ver lib/correos.ts). */
  correos?: string | null;
}

export interface Room {
  id: string;
  owner_id: string;
  slug: string;
  title: string;
  blur_preview: number;
  created_at: number;
  slug_assigned_at: number;
  /** Precio por hora elegido por el creador (centavos). */
  price_cents: number;
  /** Membresía mensual opcional (centavos) — null si no la ofrece. */
  membership_cents: number | null;
  /** Meta de propinas por transmisión (centavos) — null si no hay. */
  tip_goal_cents: number | null;
  /** Buscadores e IA a los que se abrió (JSON); NULL = privada. */
  abierta_a?: string | null;
  /** Compraventa del link (lib/compraventa.ts). */
  venta_abierta?: number;
  venta_precio_cents?: number | null;
  /** «libre» o «espera» (ver lib/puerta.ts). */
  puerta?: "libre" | "espera";
}

export interface Session {
  id: string;
  room_id: string;
  started_at: number;
  ended_at: number | null;
  status: "live" | "ended";
}

export async function isBlocked(db: D1Database, roomId: string, userId: string): Promise<boolean> {
  // El bloqueo es del creador: vale en todas sus salas (ver lib/puerta.ts).
  const row = await db.prepare(
    "SELECT 1 FROM bloqueos b JOIN rooms r ON r.owner_id = b.owner_id WHERE r.id = ? AND b.user_id = ? AND b.quitado_at IS NULL LIMIT 1"
  ).bind(roomId, userId).first();
  return !!row;
}

export async function isMuted(db: D1Database, roomId: string, userId: string): Promise<boolean> {
  const row = await db.prepare("SELECT 1 FROM muted_viewers WHERE room_id = ? AND user_id = ?").bind(roomId, userId).first();
  return !!row;
}

/** Lo que una persona puede gastar adentro: lo que recargó más lo que ganó.
 *  Lo ganado se puede gastar o retirar; lo recargado solo se gasta. */
export function gastable(u: { balance_cents: number; creator_balance_cents: number }): number {
  return (u.balance_cents || 0) + (u.creator_balance_cents || 0);
}

/**
 * Cobra `amountCents` del dinero gastable de la persona: primero de lo
 * recargado, el resto de lo ganado. Atómico contra el estado leído: si otro
 * cobro se metió en medio, vuelve a leer y reintenta una vez. Devuelve false
 * si no alcanza o si la llave de idempotencia ya existía.
 */
export async function debitarGastable(
  db: D1Database,
  userId: string,
  amountCents: number,
  type: string,
  refId: string | null,
  idemKey: string
): Promise<boolean> {
  // Centavos enteros y positivos: un monto con fracción o negativo es un error de quien llama.
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) return false;
  for (let intento = 0; intento < 2; intento++) {
    const u = await db.prepare("SELECT balance_cents, creator_balance_cents FROM users WHERE id = ?").bind(userId).first<{ balance_cents: number; creator_balance_cents: number }>();
    if (!u || gastable(u) < amountCents) return false;
    const deRecarga = Math.min(u.balance_cents, amountCents);
    const deGanado = amountCents - deRecarga;
    // Una sola transacción: el apunte (con su llave) y el descuento pasan
    // juntos o no pasa ninguno. Dos toques al mismo tiempo con la misma
    // llave nunca cobran dos veces.
    const ledgerId = newId("ldg");
    const [, upd] = await db.batch([
      db.prepare(
        `INSERT INTO ledger (id, user_id, amount_cents, type, ref_id, idem_key)
         SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM ledger WHERE idem_key = ?)
           AND EXISTS (SELECT 1 FROM users WHERE id = ? AND balance_cents = ? AND creator_balance_cents = ?)`
      ).bind(ledgerId, userId, -amountCents, type, refId, idemKey, idemKey, userId, u.balance_cents, u.creator_balance_cents),
      db.prepare(
        `UPDATE users SET balance_cents = balance_cents - ?, creator_balance_cents = creator_balance_cents - ?
          WHERE id = ? AND balance_cents = ? AND creator_balance_cents = ? AND EXISTS (SELECT 1 FROM ledger WHERE id = ?)`
      ).bind(deRecarga, deGanado, userId, u.balance_cents, u.creator_balance_cents, ledgerId),
    ]);
    if (upd.meta.changes === 1) return true;
    // ¿Ya estaba cobrado con esta llave? Entonces no se vuelve a intentar.
    if (await db.prepare("SELECT 1 FROM ledger WHERE idem_key = ?").bind(idemKey).first()) return false;
  }
  return false;
}

export async function creditLedger(
  db: D1Database,
  userId: string,
  amountCents: number,
  type: string,
  refId: string | null,
  idemKey: string,
  balanceField: "balance_cents" | "creator_balance_cents" = "balance_cents"
): Promise<boolean> {
  // Centavos enteros y nunca negativos: para quitar dinero está debitarGastable.
  if (!Number.isSafeInteger(amountCents) || amountCents < 0) return false;
  // Una sola transacción, y la llave decide: si dos avisos del mismo pago
  // llegan al mismo tiempo (el webhook y la confirmación al volver de
  // Stripe), uno abona y el otro no hace nada. Nunca dos veces.
  const ledgerId = newId("ldg");
  const [, upd] = await db.batch([
    db.prepare(
      "INSERT OR IGNORE INTO ledger (id, user_id, amount_cents, type, ref_id, idem_key) VALUES (?, ?, ?, ?, ?, ?)"
    ).bind(ledgerId, userId, amountCents, type, refId, idemKey),
    db.prepare(`UPDATE users SET ${balanceField} = ${balanceField} + ? WHERE id = ? AND EXISTS (SELECT 1 FROM ledger WHERE id = ?)`).bind(amountCents, userId, ledgerId),
  ]);
  return upd.meta.changes === 1;
}
