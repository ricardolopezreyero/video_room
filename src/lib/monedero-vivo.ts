// RLR · Lo que necesita el monedero en vivo: avisar cada peso que entra y
// contestar «cuánto llevo» con los tres cortes del marcador (esta
// transmisión, hoy, desde siempre) y los últimos movimientos con nombre.
import type { Env } from "../env";
import type { EventoMonedero } from "../durable/monedero";

/** Lo que cuenta como ganado: la puerta, lo que mandan adentro (también los
 *  mensajes destacados de antes) y la membresía. Igual que en gtm.ts. */
export const TIPOS_GANANCIA = ["ganancia_entrada", "propina_recibida", "destacado_recibido", "ganancia_membresia"] as const;
const EN = TIPOS_GANANCIA.map((t) => `'${t}'`).join(",");
const TIPO_EVENTO: Record<string, EventoMonedero["tipo"]> = {
  ganancia_entrada: "entrada",
  propina_recibida: "propina",
  destacado_recibido: "propina",
  ganancia_membresia: "membresia",
};
/** Medianoche de Ciudad de México (UTC−6 todo el año) en segundos Unix. */
export function inicioDelDiaCDMX(ahora: number): number {
  const local = ahora - 6 * 3600;
  return local - (((local % 86400) + 86400) % 86400) + 6 * 3600;
}
/** La propina de despedida llega hasta 10 min después: cuenta para esa transmisión. */
const DESPEDIDA = 600;

export async function avisarMonedero(env: Env, ownerId: string, ev: Omit<EventoMonedero, "ganado_cents" | "at">): Promise<void> {
  if (!env.MONEDERO_DO || ev.cents <= 0) return;
  try {
    const u = await env.DB.prepare("SELECT creator_balance_cents FROM users WHERE id = ?").bind(ownerId).first<{ creator_balance_cents: number }>();
    const stub = env.MONEDERO_DO.get(env.MONEDERO_DO.idFromName(ownerId));
    const cuerpo: EventoMonedero = { ...ev, nombre: (ev.nombre || "").slice(0, 60), mensaje: (ev.mensaje || "").slice(0, 140), ganado_cents: u?.creator_balance_cents ?? 0, at: Math.floor(Date.now() / 1000) };
    await stub.fetch("https://do/evento", { method: "POST", body: JSON.stringify(cuerpo) });
  } catch (err) {
    // El aviso nunca estorba al cobro: el dinero ya quedó guardado.
    console.error("monedero en vivo", err);
  }
}

/** La bitácora en vivo: entradas, minutos, bloqueos y quién toca la puerta.
 *  Va por el mismo WebSocket del monedero; solo lo oye el dueño. */
export async function avisarBitacora(env: Env, ownerId: string, aviso: Record<string, unknown> & { type: string }): Promise<void> {
  if (!env.MONEDERO_DO) return;
  try {
    const stub = env.MONEDERO_DO.get(env.MONEDERO_DO.idFromName(ownerId));
    await stub.fetch("https://do/aviso", { method: "POST", body: JSON.stringify(aviso) });
  } catch (err) {
    console.error("bitácora en vivo", err);
  }
}

export interface Marcador {
  ganado_cents: number;
  transmision_cents: number;
  hoy_cents: number;
  siempre_cents: number;
  en_vivo: boolean;
  transmision_desde: number | null;
  hay_transmision: boolean;
  hoy_desde: number;
  recientes: (Omit<EventoMonedero, "ganado_cents">)[];
}

export async function marcadorDe(env: Env, userId: string, ahora = Math.floor(Date.now() / 1000)): Promise<Marcador> {
  const hoyDesde = inicioDelDiaCDMX(ahora);
  const [u, ses] = await Promise.all([
    env.DB.prepare("SELECT creator_balance_cents FROM users WHERE id = ?").bind(userId).first<{ creator_balance_cents: number }>(),
    env.DB.prepare(
      `SELECT s.started_at, s.ended_at, s.status FROM sessions s JOIN rooms r ON r.id = s.room_id
        WHERE r.owner_id = ? ORDER BY s.started_at DESC LIMIT 1`
    ).bind(userId).first<{ started_at: number; ended_at: number | null; status: string }>(),
  ]);
  const enVivo = ses?.status === "live";
  const desde = ses?.started_at ?? ahora + 1;
  // Los 10 minutos de despedida valen solo para lo que se manda adentro; la
  // puerta y la membresía cuentan hasta que cerró.
  const fin = enVivo || !ses?.ended_at ? ahora + 1 : ses.ended_at;
  const hasta = enVivo || !ses?.ended_at ? ahora + 1 : ses.ended_at + DESPEDIDA;
  const [sumas, recientes] = await Promise.all([
    env.DB.prepare(
      `SELECT COALESCE(SUM(amount_cents), 0) AS siempre,
              COALESCE(SUM(CASE WHEN created_at >= ? THEN amount_cents END), 0) AS hoy,
              COALESCE(SUM(CASE WHEN created_at >= ? AND (created_at <= ? OR (type IN ('propina_recibida', 'destacado_recibido') AND created_at <= ?)) THEN amount_cents END), 0) AS transmision
         FROM ledger WHERE user_id = ? AND type IN (${EN})`
    ).bind(hoyDesde, desde, fin, hasta, userId).first<{ siempre: number; hoy: number; transmision: number }>(),
    env.DB.prepare(
      `SELECT l.type, l.amount_cents, l.created_at,
              COALESCE(up.name, ut.name, um.name, '') AS nombre,
              COALESCE(up.avatar_url, ut.avatar_url, um.avatar_url) AS avatar_url,
              COALESCE(t.message, '') AS mensaje,
              COALESCE(p.amount_cents, t.amount_cents, m.price_cents, l.amount_cents) AS monto
         FROM ledger l
         LEFT JOIN passes p ON l.type = 'ganancia_entrada' AND p.id = l.ref_id LEFT JOIN users up ON up.id = p.user_id
         LEFT JOIN tips t ON l.type IN ('propina_recibida', 'destacado_recibido') AND t.id = l.ref_id LEFT JOIN users ut ON ut.id = t.from_user
         LEFT JOIN memberships m ON l.type = 'ganancia_membresia' AND m.id = l.ref_id LEFT JOIN users um ON um.id = m.user_id
        WHERE l.user_id = ? AND l.type IN (${EN})
        ORDER BY l.created_at DESC, l.rowid DESC LIMIT 15`
    ).bind(userId).all<{ type: string; amount_cents: number; created_at: number; nombre: string; avatar_url: string | null; mensaje: string; monto: number }>(),
  ]);
  return {
    ganado_cents: u?.creator_balance_cents ?? 0,
    transmision_cents: ses ? sumas?.transmision ?? 0 : 0,
    hoy_cents: sumas?.hoy ?? 0,
    siempre_cents: sumas?.siempre ?? 0,
    en_vivo: enVivo,
    transmision_desde: ses?.started_at ?? null,
    hay_transmision: !!ses,
    hoy_desde: hoyDesde,
    recientes: recientes.results.map((r) => ({
      tipo: TIPO_EVENTO[r.type] ?? "entrada",
      cents: r.amount_cents,
      monto_cents: r.monto,
      nombre: r.nombre,
      avatar_url: r.avatar_url,
      mensaje: r.mensaje,
      at: r.created_at,
    })),
  };
}
