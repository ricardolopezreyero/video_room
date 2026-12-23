const STRIPE_API = "https://api.stripe.com/v1";

// Envuelve errores de la API de Stripe para que quien llame pueda distinguir
// "Connect no está habilitado en la cuenta de la plataforma" (algo que solo
// Ricardo puede resolver en su Dashboard de Stripe) de cualquier otro error.
export class StripeApiError extends Error {
  raw: string;
  /** El código HTTP con el que contestó Stripe (0 si no se sabe). */
  status: number;
  constructor(raw: string, status = 0) {
    super(`Stripe error: ${raw}`);
    this.raw = raw;
    this.status = status;
  }
  /** Stripe contestó y dijo que no (400/401/402/403/404): la operación no
   *  ocurrió. Un 409, 429, 5xx o un error de red no dicen nada seguro. Tampoco
   *  un error de idempotencia: ese solo dice que la llave ya se usó con otros
   *  datos, no que la operación original no haya pasado. */
  get rechazoDefinitivo(): boolean {
    if (this.detalle.type === "idempotency_error") return false;
    return [400, 401, 402, 403, 404].includes(this.status);
  }
  /** Stripe SÍ evaluó la petición y la rechazó (400/402/404). Un 401 o 403
   *  solo dice que la llave no sirvió en ESTA llamada: después de un intento
   *  sin respuesta no prueba que el intento anterior no haya pasado. */
  get rechazoEvaluado(): boolean {
    return this.rechazoDefinitivo && this.status !== 401 && this.status !== 403;
  }
  /** El código de Stripe (card_declined, authentication_required, …) y,
   *  si el banco lo dio, el motivo del rechazo. */
  get detalle(): { code: string; decline_code: string; payment_intent: string | null; type: string } {
    try {
      const e = JSON.parse(this.raw)?.error || {};
      return { code: String(e.code || ""), decline_code: String(e.decline_code || ""), payment_intent: e.payment_intent?.id || null, type: String(e.type || "") };
    } catch {
      return { code: "", decline_code: "", payment_intent: null, type: "" };
    }
  }
  /** El saldo disponible de la plataforma no alcanza para la transferencia
   *  (el dinero de las recargas todavía no se libera). */
  get faltanFondos(): boolean {
    return this.detalle.code === "balance_insufficient";
  }
  /** La cuenta conectada no puede recibir transferencias (restringida,
   *  cerrada o sin la capacidad activa). */
  get cuentaRestringida(): boolean {
    const c = this.detalle.code;
    if (["account_invalid", "account_closed", "transfers_not_allowed", "payouts_not_allowed", "insufficient_capabilities_for_transfer"].includes(c)) return true;
    return /capabilit|cannot (currently )?(receive|make) (transfers|payouts)|account.*(restricted|rejected|disabled)/i.test(this.mensaje);
  }
  /** El texto del error tal como lo dio Stripe (sin datos de la persona). */
  get mensaje(): string {
    try {
      return String(JSON.parse(this.raw)?.error?.message || "");
    } catch {
      return "";
    }
  }
  get isConnectNotEnabled(): boolean {
    return /not.*enabled.*connect|connect.*not.*enabled|signed up for Connect/i.test(this.raw);
  }
}

// La versión de la API de Stripe con la que se habla. No se inventa: sale de
// la variable STRIPE_VERSION (la fecha que diga el panel de Stripe, escrita
// tal cual). Si no está, no se manda el encabezado y Stripe usa la
// versión por omisión de la cuenta, igual que hasta hoy.
let STRIPE_VERSION: string | null = null;
/** Se llama al empezar cada petición o vuelta del cron (el valor es el mismo
 *  en todas: viene de la configuración del worker). */
export function usarVersionStripe(env: unknown): void {
  const v = (env as { STRIPE_VERSION?: unknown } | null)?.STRIPE_VERSION;
  STRIPE_VERSION = typeof v === "string" && /^\d{4}-\d{2}-\d{2}(\.[a-z0-9_]+)?$/.test(v.trim()) ? v.trim() : null;
}

/** Lo más que se espera a Stripe. Pasado eso no se sabe qué pasó: quien llama
 *  lo trata como «sin respuesta», nunca como un «no». */
const STRIPE_ESPERA_MS = 25_000;

async function stripeRequest(
  secretKey: string,
  method: "GET" | "POST",
  path: string,
  body?: URLSearchParams,
  idempotencyKey?: string
): Promise<any> {
  const headers: Record<string, string> = { Authorization: `Bearer ${secretKey}` };
  if (body) headers["Content-Type"] = "application/x-www-form-urlencoded";
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  if (STRIPE_VERSION) headers["Stripe-Version"] = STRIPE_VERSION;
  const res = await fetch(`${STRIPE_API}${path}`, { method, headers, body, signal: AbortSignal.timeout(STRIPE_ESPERA_MS) });
  if (!res.ok) throw new StripeApiError(await res.text(), res.status);
  return res.json();
}

export async function stripeCreateCheckoutSession(
  secretKey: string,
  params: { amountCents: number; userId: string; customerId: string; successUrl: string; cancelUrl: string }
): Promise<{ url: string; id: string }> {
  const body = new URLSearchParams({
    mode: "payment",
    // "card" ya incluye Apple Pay / Google Pay como wallets automáticos en Checkout
    // (se muestran solos si el navegador/dispositivo los soporta, sin config extra).
    // Se deja fijo a "card" a propósito para NO habilitar por accidente métodos
    // asíncronos (OXXO, SPEI, etc.) que necesitarían manejar
    // checkout.session.async_payment_succeeded aparte — hoy solo escuchamos
    // checkout.session.completed, que para "card" siempre es pago inmediato.
    "payment_method_types[0]": "card",
    customer: params.customerId,
    // La tarjeta se queda guardada en Stripe para la próxima: un toque y
    // listo, sin volver a escribirla. Stripe se lo dice a la persona en la
    // misma página de pago; la quita cuando quiera desde su monedero.
    "payment_intent_data[setup_future_usage]": "off_session",
    "payment_intent_data[description]": "Recarga de saldo veme.la",
    "payment_intent_data[metadata][user_id]": params.userId,
    "payment_intent_data[metadata][kind]": "recarga_checkout",
    "line_items[0][price_data][currency]": "mxn",
    "line_items[0][price_data][product_data][name]": "Recarga de saldo veme.la",
    "line_items[0][price_data][unit_amount]": String(params.amountCents),
    "line_items[0][quantity]": "1",
    success_url: params.successUrl,
    cancel_url: params.cancelUrl,
    "metadata[user_id]": params.userId,
    "metadata[amount_cents]": String(params.amountCents),
    "metadata[kind]": "recarga",
  });
  return stripeRequest(secretKey, "POST", "/checkout/sessions", body);
}

/** El cliente de Stripe de la persona (uno por cuenta). La llave de
 *  idempotencia evita dos clientes si se toca dos veces. */
export async function stripeCreateCustomer(
  secretKey: string,
  params: { userId: string; email: string; name: string }
): Promise<{ id: string }> {
  return stripeRequest(
    secretKey,
    "POST",
    "/customers",
    new URLSearchParams({ email: params.email, name: params.name, "metadata[user_id]": params.userId }),
    `cliente:${params.userId}`
  );
}

export interface TarjetaStripe {
  id: string;
  card?: { brand?: string; last4?: string; exp_month?: number; exp_year?: number };
}
export interface SesionCheckout {
  id: string;
  payment_status: string;
  amount_total: number | null;
  currency: string | null;
  customer: string | null;
  metadata: Record<string, string> | null;
  payment_intent: { id: string; payment_method: TarjetaStripe | string | null } | string | null;
}

/** La sesión de Checkout tal como la tiene Stripe, con la tarjeta usada. */
export async function stripeGetCheckoutSession(secretKey: string, sessionId: string): Promise<SesionCheckout> {
  return stripeRequest(secretKey, "GET", `/checkout/sessions/${encodeURIComponent(sessionId)}?expand[]=payment_intent.payment_method`);
}

export interface CobroStripe {
  id: string;
  status: string;
  amount: number;
  amount_received: number;
  currency: string;
  metadata: Record<string, string> | null;
}

/** Cobra la tarjeta guardada sin que la persona salga de donde está. Si el
 *  banco pide verificar (3-D Secure) o rechaza, Stripe responde con error y
 *  quien llama la manda a Checkout. */
export async function stripeCobrarUnToque(
  secretKey: string,
  params: { customerId: string; paymentMethodId: string; amountCents: number; userId: string; idempotencyKey: string; intento?: string }
): Promise<CobroStripe> {
  return stripeRequest(
    secretKey,
    "POST",
    "/payment_intents",
    new URLSearchParams({
      amount: String(params.amountCents),
      currency: "mxn",
      customer: params.customerId,
      payment_method: params.paymentMethodId,
      off_session: "true",
      confirm: "true",
      description: "Recarga de saldo veme.la",
      "metadata[user_id]": params.userId,
      "metadata[kind]": "un_toque",
      // La llave del intento: con ella el webhook y el vigilante sueltan la
      // reserva del tope del día al abonar (lib/pagos.ts).
      ...(params.intento ? { "metadata[intento]": params.intento } : {}),
    }),
    params.idempotencyKey
  );
}

export async function stripeDetachPaymentMethod(secretKey: string, paymentMethodId: string): Promise<void> {
  await stripeRequest(secretKey, "POST", `/payment_methods/${encodeURIComponent(paymentMethodId)}/detach`, new URLSearchParams());
}

// Cuenta Express de Stripe Connect: Stripe se encarga del formulario de alta
// (identidad + datos bancarios) y de mandar los payouts al banco del creador
// según su propio calendario — nosotros solo guardamos el id de la cuenta.
// La llave de idempotencia (una por persona) evita dos cuentas si se toca dos
// veces o si la respuesta se pierde y se reintenta.
export async function stripeCreateConnectAccount(secretKey: string, email: string, userId: string): Promise<{ id: string }> {
  return stripeRequest(
    secretKey,
    "POST",
    "/accounts",
    new URLSearchParams({
      type: "express",
      email,
      "capabilities[transfers][requested]": "true",
      country: "MX",
      "metadata[user_id]": userId,
    }),
    `connect:${userId}`
  );
}

export async function stripeCreateAccountLink(
  secretKey: string,
  params: { accountId: string; refreshUrl: string; returnUrl: string }
): Promise<{ url: string }> {
  return stripeRequest(
    secretKey,
    "POST",
    "/account_links",
    new URLSearchParams({
      account: params.accountId,
      refresh_url: params.refreshUrl,
      return_url: params.returnUrl,
      type: "account_onboarding",
    })
  );
}

export async function stripeGetAccount(secretKey: string, accountId: string): Promise<{ payouts_enabled: boolean; capabilities?: { transfers?: string } }> {
  return stripeRequest(secretKey, "GET", `/accounts/${encodeURIComponent(accountId)}`);
}

// Mueve dinero real del balance de la plataforma a la cuenta conectada del
// creador. idempotencyKey evita una transferencia doble si la petición se
// reintenta después de que Stripe ya la procesó pero la respuesta se perdió.
export async function stripeCreateTransfer(
  secretKey: string,
  params: { amountCents: number; destinationAccountId: string; idempotencyKey: string }
): Promise<{ id: string }> {
  return stripeRequest(
    secretKey,
    "POST",
    "/transfers",
    new URLSearchParams({
      amount: String(params.amountCents),
      currency: "mxn",
      destination: params.destinationAccountId,
      // El mismo id del retiro: si la respuesta se pierde, se puede preguntar
      // a Stripe si la transferencia sí salió antes de regresar el dinero.
      transfer_group: params.idempotencyKey,
    }),
    params.idempotencyKey
  );
}

/** ¿Salió alguna transferencia de este retiro? (por su grupo). null = Stripe
 *  contestó y no hay ninguna; si Stripe no contesta, lanza el error. */
export async function stripeTransferDelGrupo(secretKey: string, grupo: string): Promise<{ id: string } | null> {
  const r = await stripeRequest(secretKey, "GET", `/transfers?limit=1&transfer_group=${encodeURIComponent(grupo)}`);
  if (!r || !Array.isArray(r.data)) throw new StripeApiError("lista de transferencias ilegible", 0);
  return r.data[0] ?? null;
}

// ── Lo que el vigilante le pregunta a Stripe (solo lectura) ──────────────

/** Una lista de Stripe, página por página, hasta `maxPaginas`. `completa` dice
 *  si se llegó al final (si no, hay más de lo que se revisó). */
export async function stripeListar<T extends { id: string }>(
  secretKey: string,
  ruta: string,
  filtros: Record<string, string>,
  maxPaginas: number
): Promise<{ datos: T[]; completa: boolean }> {
  const datos: T[] = [];
  let despuesDe: string | null = null;
  for (let pagina = 0; pagina < maxPaginas; pagina++) {
    const q = new URLSearchParams({ limit: "100", ...filtros });
    if (despuesDe) q.set("starting_after", despuesDe);
    const r = await stripeRequest(secretKey, "GET", `${ruta}?${q.toString()}`);
    const lote: T[] = Array.isArray(r?.data) ? r.data : [];
    datos.push(...lote);
    if (!r?.has_more || !lote.length) return { datos, completa: true };
    despuesDe = lote[lote.length - 1].id;
  }
  return { datos, completa: false };
}

export interface CargoStripe {
  id: string;
  amount: number;
  amount_refunded: number;
  disputed?: boolean;
  payment_intent?: string | null;
  metadata?: Record<string, string> | null;
}
export interface PagoStripe extends CobroStripe {
  created: number;
  latest_charge: CargoStripe | string | null;
}
/** Un pago con su cargo (lo reembolsado acumulado vive en el cargo). */
export async function stripeGetPago(secretKey: string, pagoId: string): Promise<PagoStripe> {
  return stripeRequest(secretKey, "GET", `/payment_intents/${encodeURIComponent(pagoId)}?expand[]=latest_charge`);
}

/** La sesión de Checkout que originó un pago (su id es la llave del abono). */
export async function stripeSesionDelPago(secretKey: string, pagoId: string): Promise<{ id: string } | null> {
  const r = await stripeRequest(secretKey, "GET", `/checkout/sessions?limit=1&payment_intent=${encodeURIComponent(pagoId)}`);
  return r?.data?.[0] ?? null;
}

export interface DisputaStripe {
  id: string;
  amount: number;
  status: string;
  charge: string | { id: string } | null;
  payment_intent: string | { id: string } | null;
  created?: number;
}
export async function stripeGetDisputa(secretKey: string, disputaId: string): Promise<DisputaStripe> {
  return stripeRequest(secretKey, "GET", `/disputes/${encodeURIComponent(disputaId)}`);
}

/** El cargo, para saber de qué pago es (los cargos viejos pueden no traerlo en el aviso). */
export async function stripeGetCargo(secretKey: string, cargoId: string): Promise<CargoStripe> {
  return stripeRequest(secretKey, "GET", `/charges/${encodeURIComponent(cargoId)}`);
}

/** El dinero de la plataforma en Stripe, en centavos de peso: lo disponible y
 *  lo que viene en camino. */
export async function stripeSaldoMXN(secretKey: string): Promise<{ disponible: number; en_camino: number }> {
  const r = await stripeRequest(secretKey, "GET", "/balance");
  const suma = (lista: unknown) =>
    (Array.isArray(lista) ? lista : []).reduce((t: number, x: { currency?: string; amount?: number }) => t + (x?.currency === "mxn" ? Number(x.amount) || 0 : 0), 0);
  if (!r || !Array.isArray(r.available)) throw new StripeApiError("saldo ilegible", 0);
  return { disponible: suma(r.available), en_camino: suma(r.pending) };
}

async function hmacSha256Hex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const STRIPE_SIGNATURE_TOLERANCE_SECONDS = 300;

export async function verifyStripeSignature(
  payload: string,
  sigHeader: string,
  secret: string
): Promise<boolean> {
  // Puede traer varias firmas v1 (mientras Stripe rota el secreto): basta una.
  const pares = sigHeader.split(",").map((kv) => { const k = kv.indexOf("="); return [kv.slice(0, k).trim(), kv.slice(k + 1).trim()] as const; });
  const timestamp = pares.find(([k]) => k === "t")?.[1];
  const firmas = pares.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!timestamp || !firmas.length) return false;
  // Rechaza payloads viejos reenviados (ataque de repetición) aunque la firma sea válida.
  const age = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));
  if (!Number.isFinite(age) || age > STRIPE_SIGNATURE_TOLERANCE_SECONDS) return false;
  const expected = await hmacSha256Hex(secret, `${timestamp}.${payload}`);
  return firmas.some((v1) => igualesSinPrisa(expected, v1));
}

// Comparación de tiempo constante: no deja adivinar la firma byte por byte.
function igualesSinPrisa(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
