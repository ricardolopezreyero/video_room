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
   *  ocurrió. Un 409, 429, 5xx o un error de red no dicen nada seguro. */
  get rechazoDefinitivo(): boolean {
    return [400, 401, 402, 403, 404].includes(this.status);
  }
  /** El código de Stripe (card_declined, authentication_required, …) y,
   *  si el banco lo dio, el motivo del rechazo. */
  get detalle(): { code: string; decline_code: string; payment_intent: string | null } {
    try {
      const e = JSON.parse(this.raw)?.error || {};
      return { code: String(e.code || ""), decline_code: String(e.decline_code || ""), payment_intent: e.payment_intent?.id || null };
    } catch {
      return { code: "", decline_code: "", payment_intent: null };
    }
  }
  get isConnectNotEnabled(): boolean {
    return /not.*enabled.*connect|connect.*not.*enabled|signed up for Connect/i.test(this.raw);
  }
}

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
  const res = await fetch(`${STRIPE_API}${path}`, { method, headers, body });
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
  params: { customerId: string; paymentMethodId: string; amountCents: number; userId: string; idempotencyKey: string }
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

export async function stripeGetAccount(secretKey: string, accountId: string): Promise<{ payouts_enabled: boolean }> {
  return stripeRequest(secretKey, "GET", `/accounts/${accountId}`);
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

/** ¿Salió alguna transferencia de este retiro? (por su grupo) */
export async function stripeTransferDelGrupo(secretKey: string, grupo: string): Promise<{ id: string } | null> {
  const r = await stripeRequest(secretKey, "GET", `/transfers?limit=1&transfer_group=${encodeURIComponent(grupo)}`);
  return r?.data?.[0] ?? null;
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
