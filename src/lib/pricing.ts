// RLR
// Todo el dinero del producto pasa por aquí: qué precios existen y cómo se
// reparte cada peso entre creador y plataforma. Una sola fuente, para que la
// sala, el monedero, las estadísticas y la API digan exactamente lo mismo.
//
// La tarifa de veme.la (19-dic-2026), pensada para no cambiarse: es un
// servicio, como la luz o el agua — lo que se usa, se paga, y nada más.
//  1. La puerta (entrada por hora y membresía): la casa se queda 1 de cada 5
//     pesos. Solo puede BAJAR, por tramos de personas activas a la semana
//     (TRAMOS): 1 de cada 6 desde 10 mil, 1 de cada 7 desde 100 mil, 1 de cada
//     8 desde un millón (el piso). Ya publicado: nunca sube.
//  2. El gesto (dinero que la gente manda adentro): llega completo. 0 %.
//  3. La salida (retiro al banco): sin comisión nuestra; mínimo $10 (Stripe).
//  4. El link (compraventa entre personas): la casa se queda 1 de cada 10
//     pesos de la venta, del lado de quien vende. Quien compra paga el precio.
// Lo que no hacemos nunca: mensualidad por tener sala, anuncios, vender datos,
// cobrar por retirar.

/** Los tramos de la puerta: desde cuántas personas activas a la semana
 *  (usaron veme.la al menos una vez en 7 días) aplica «1 de cada N pesos». */
export const TRAMOS = [
  { desde: 0, cada: 5 },
  { desde: 10_000, cada: 6 },
  { desde: 100_000, cada: 7 },
  { desde: 1_000_000, cada: 8 },
] as const;

export function tramoPara(activos: number): number {
  let t = 0;
  TRAMOS.forEach((x, i) => { if (activos >= x.desde) t = i; });
  return t;
}

/** La casa en la compraventa de un link: 1 de cada 10 pesos, a quien vende. */
export const LINK_SALE_SHARE = 0.1;
export const LINK_PRECIO_MIN_CENTS = 10_000; // $100
export const LINK_PRECIO_MAX_CENTS = 100_000_000; // $1,000,000

export function ventaSplit(priceCents: number): { platform: number; seller: number } {
  const platform = Math.round(priceCents * LINK_SALE_SHARE);
  return { platform, seller: priceCents - platform };
}

/** Precio por hora que puede elegir el creador (centavos MXN). */
export const PRICE_OPTIONS_CENTS = [2000, 5000, 10000, 20000, 50000] as const;
/** Membresía mensual (30 días de acceso ilimitado) — null = no ofrecerla. */
export const MEMBERSHIP_OPTIONS_CENTS = [9900, 19900, 29900, 49900, 99900] as const;
/** Montos rápidos para mandar dinero adentro; también se acepta «otro». */
export const TIP_OPTIONS_CENTS = [2000, 5000, 10000, 20000] as const;
export const TIP_MIN_CENTS = 1000;
export const TIP_MAX_CENTS = 500000;
/** Recargas de saldo (Stripe Checkout). */
export const RECHARGE_OPTIONS_CENTS = [5000, 10000, 20000, 50000, 100000] as const;
/** Un mensaje que acompaña a un envío de dinero queda fijado arriba del chat este tiempo, gratis. */
export const TIP_PIN_SECONDS = 60;
/** Propina de despedida: hasta 10 minutos después de terminar la transmisión. */
export const FAREWELL_TIP_WINDOW_SECONDS = 600;
export const MEMBERSHIP_DAYS = 30;

/** La casa en la puerta, según el tramo: 1 de cada 5 pesos hoy. */
export function cadaCuantos(tramo = 0): number {
  return TRAMOS[Math.max(0, Math.min(TRAMOS.length - 1, tramo))].cada;
}
/** Compatibilidad: la parte de la casa en el tramo de hoy (0). */
export const PLATFORM_DOOR_SHARE = 1 / TRAMOS[0].cada;

export function entrySplit(priceCents: number, tramo = 0): { platform: number; creator: number } {
  const platform = Math.round(priceCents / cadaCuantos(tramo));
  return { platform, creator: priceCents - platform };
}

export function membershipSplit(priceCents: number, tramo = 0): { platform: number; creator: number } {
  const platform = Math.round(priceCents / cadaCuantos(tramo));
  return { platform, creator: priceCents - platform };
}

/** Lo que la gente manda adentro llega completo. */
export function tipSplit(amountCents: number): { platform: number; creator: number } {
  return { platform: 0, creator: amountCents };
}

export function isPriceOption(c: unknown): c is (typeof PRICE_OPTIONS_CENTS)[number] {
  return (PRICE_OPTIONS_CENTS as readonly number[]).includes(c as number);
}
export function isMembershipOption(c: unknown): c is (typeof MEMBERSHIP_OPTIONS_CENTS)[number] {
  return (MEMBERSHIP_OPTIONS_CENTS as readonly number[]).includes(c as number);
}
export function isRechargeOption(c: unknown): c is (typeof RECHARGE_OPTIONS_CENTS)[number] {
  return (RECHARGE_OPTIONS_CENTS as readonly number[]).includes(c as number);
}
export function isTipAmount(c: unknown): c is number {
  return Number.isInteger(c) && (c as number) >= TIP_MIN_CENTS && (c as number) <= TIP_MAX_CENTS && (c as number) % 100 === 0;
}
