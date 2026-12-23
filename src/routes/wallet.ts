import { Hono } from "hono";
import { currentUser, sessionUid } from "../lib/current-user";
import { creditLedger, newId, gastable } from "../lib/db";
import { RECHARGE_OPTIONS_CENTS } from "../lib/pricing";
import { CLAVES, estadoPara, guardarPreferencia } from "../lib/correos";
import { calcularCorte } from "../lib/corte-semanal";
import { corteSemanalEmail } from "../lib/email";
import type { Room } from "../lib/db";
import {
  stripeCreateCheckoutSession,
  verifyStripeSignature,
  stripeCreateConnectAccount,
  stripeCreateAccountLink,
  stripeGetAccount,
  stripeCreateTransfer,
  stripeTransferDelGrupo,
  stripeGetCheckoutSession,
  stripeCobrarUnToque,
  stripeDetachPaymentMethod,
  StripeApiError,
} from "../lib/stripe";
import { asientosAbono, acreditarCheckout, asegurarCliente, despuesDeRecarga, leerTarjeta, montoValido, tarjetaPublica, unToqueHoy, UN_TOQUE_TOPE_DIA_CENTS, PAGO_MIN_CENTS, PAGO_MAX_CENTS } from "../lib/pagos";
import { sendEmail, payoutSentEmail, payoutFailedEmail, bankConnectedEmail, ADMIN_EMAIL } from "../lib/email";
import { emitEvent } from "../lib/webhooks";
import { evaluateRelics } from "../lib/status";
import { leerTema } from "../lib/tema";
import { afterResponse } from "../lib/segundo-plano";
import type { Env } from "../env";
import { marcadorDe } from "../lib/monedero-vivo";

export const wallet = new Hono<{ Bindings: Env }>();

// Centavos, en múltiplos de $20 (el costo de una hora de sala): $20,$60,$120,$240,$480,$960,$1920
const AMOUNTS: readonly number[] = RECHARGE_OPTIONS_CENTS;
// $10 MXN es el piso real de Stripe para pesos mexicanos — el mismo número
// que exige tanto un Transfer como un payout a banco ("el importe más bajo
// que podemos soportar con nuestros socios bancarios" en México). Bajar de
// ahí no truena la llamada, pero el dinero se quedaría atorado en el balance
// de Stripe sin llegar nunca al banco — así que este sí es el mínimo real,
// no uno inventado. Se deja bajo a propósito: todos van a querer probar que
// el retiro de verdad funciona antes de confiarle un monto grande.
const MIN_RETIRO_CENTS = 1000;

// La foto de Google de la propia persona, servida desde aquí: así el
// generador de QR puede dibujarla en un canvas (una imagen de otro dominio
// «ensucia» el canvas y no deja exportar PNG). Se pide un tamaño mayor que
// el del chip (s400) para que impresa se vea bien.
wallet.get("/api/wallet/avatar", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.text("", 401);
  const url = user.avatar_url || "";
  // Ya es nuestra copia (lib/fotos.ts): se sirve de R2.
  const propia = url.match(/\/foto-perfil\/([a-z0-9_]+)\/([0-9a-f]+)\.jpg$/);
  if (propia && c.env.MEDIOS) {
    const obj = await c.env.MEDIOS.get(`avatares/${propia[1]}/${propia[2]}.jpg`);
    if (obj) return new Response(obj.body, { headers: { "Content-Type": obj.httpMetadata?.contentType || "image/jpeg", "Cache-Control": "private, max-age=3600" } });
  }
  if (!/^https:\/\/[a-z0-9.-]+\.(googleusercontent|ggpht)\.com\//i.test(url)) return c.text("", 404);
  const r = await fetch(url.replace(/=s\d+(-c)?$/, "=s400-c"), { cf: { cacheTtl: 86400, cacheEverything: true } }).catch(() => null);
  if (!r || !r.ok) return c.text("", 404);
  return new Response(r.body, { headers: { "Content-Type": r.headers.get("Content-Type") || "image/jpeg", "Cache-Control": "private, max-age=3600" } });
});

// ── La foto para los diseños: la que la persona adjunta y acomoda ────────
// El recorte ya viene hecho del navegador (JPEG cuadrado). Se guarda en la
// bodega con el id de la persona para que le salga en cualquier aparato. Solo
// ella la ve y solo ella la cambia. Sin bodega (pruebas viejas) responde 404.
const FOTO_MAX = 700 * 1024;
wallet.get("/api/wallet/foto", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.text("", 401);
  const obj = c.env.MEDIOS ? await c.env.MEDIOS.get(`fotos/${user.id}.jpg`) : null;
  if (!obj) return c.body(null, 204); // sin foto guardada: no es un error, así no ensucia la consola
  return new Response(obj.body, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, no-store" } });
});
wallet.put("/api/wallet/foto", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  if (!c.env.MEDIOS) return c.json({ error: "sin_bodega" }, 503);
  // Si el encabezado ya dice que es demasiado grande, ni se lee.
  if (Number(c.req.header("content-length") || 0) > FOTO_MAX) return c.json({ error: "tamano" }, 413);
  const datos = new Uint8Array(await c.req.arrayBuffer());
  if (datos.length < 200 || datos.length > FOTO_MAX) return c.json({ error: "tamano" }, 413);
  if (!(datos[0] === 0xff && datos[1] === 0xd8 && datos[2] === 0xff)) return c.json({ error: "solo_jpg" }, 415); // un JPEG de verdad, no lo que diga el encabezado
  await c.env.MEDIOS.put(`fotos/${user.id}.jpg`, datos, { httpMetadata: { contentType: "image/jpeg" } });
  return c.json({ ok: true, bytes: datos.length });
});
wallet.delete("/api/wallet/foto", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  if (c.env.MEDIOS) await c.env.MEDIOS.delete(`fotos/${user.id}.jpg`);
  return c.json({ ok: true });
});

// ── Correos: qué quiere recibir cada quien (ver lib/correos.ts) ──────────
wallet.get("/api/wallet/correos", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  return c.json({ correos: estadoPara(user.correos) });
});

wallet.post("/api/wallet/correos", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const { clave, prendido } = ((await c.req.json<{ clave: string; prendido: boolean } | null>().catch(() => null)) ?? { clave: "", prendido: true });
  if (!CLAVES.has(clave)) return c.json({ error: "clave_desconocida" }, 400);
  if (typeof prendido !== "boolean") return c.json({ error: "prendido_invalido" }, 400);
  await guardarPreferencia(c.env, user.id, clave, prendido);
  const u = await c.env.DB.prepare("SELECT correos FROM users WHERE id = ?").bind(user.id).first<{ correos: string | null }>();
  return c.json({ ok: true, correos: estadoPara(u?.correos) });
});

// Vista previa del corte semanal de la propia persona (los últimos 7 días,
// como saldría el viernes). ?html=1 lo pinta; sin eso, los números.
wallet.get("/api/wallet/corte", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE owner_id = ?").bind(user.id).first<Room>();
  if (!room) return c.json({ error: "sin_sala" }, 404);
  const corte = await calcularCorte(c.env, user, room, Math.floor(Date.now() / 1000));
  if (c.req.query("html")) {
    const mail = corteSemanalEmail({ appUrl: c.env.APP_URL, name: user.name, avatarUrl: user.avatar_url, roomTitle: room.title, corte, ajustesUrl: `${c.env.APP_URL}/app/monedero#correos` });
    return c.html(mail.html);
  }
  return c.json({ corte });
});

// El monedero en vivo: el WebSocket se queda abierto y el servidor avisa cada
// peso que entra (src/durable/monedero.ts). El marcador da los tres cortes.
wallet.get("/api/wallet/vivo", async (c) => {
  const uid = await sessionUid(c);
  if (!uid) return c.json({ error: "no_session" }, 401);
  if (c.req.header("Upgrade") !== "websocket") return c.json({ error: "solo_websocket" }, 426);
  if (!c.env.MONEDERO_DO) return c.json({ error: "sin_monedero_vivo" }, 503);
  const stub = c.env.MONEDERO_DO.get(c.env.MONEDERO_DO.idFromName(uid));
  return stub.fetch("https://do/ws", c.req.raw);
});
wallet.get("/api/wallet/marcador", async (c) => {
  const uid = await sessionUid(c);
  if (!uid) return c.json({ error: "no_session" }, 401);
  return c.json(await marcadorDe(c.env, uid));
});

wallet.get("/api/wallet/me", async (c) => {
  // El usuario y su total retirado salen en paralelo (el id ya viene en la
  // cookie firmada): un viaje a la base en vez de dos.
  const uid = await sessionUid(c);
  if (!uid) return c.json({ error: "no_session" }, 401);
  // Total retirado de por vida: los montos de retiro se guardan negativos en
  // el ledger, y como esa fila solo se inserta cuando el transfer de verdad
  // tuvo éxito (ver /api/wallet/retiro), este número nunca cuenta un retiro
  // que falló y se reembolsó — es la cifra que solo crece, a propósito, para
  // que el creador la vea subir cada vez que retira.
  const [user, totalRetirado] = await Promise.all([
    currentUser(c),
    c.env.DB.prepare("SELECT COALESCE(SUM(-amount_cents), 0) as total FROM ledger WHERE user_id = ? AND type = 'retiro'").bind(uid).first<{ total: number }>(),
  ]);
  if (!user) return c.json({ error: "no_session" }, 401);
  // Abrir el monedero también cuenta como haber entrado (para la herencia):
  // se apunta a lo más una vez al día.
  if (!user.last_login || user.last_login < Date.now() / 1000 - 86400) {
    afterResponse(c, c.env.DB.prepare("UPDATE users SET last_login = unixepoch() WHERE id = ?").bind(user.id).run());
  }
  return c.json({
    id: user.id,
    balance_cents: user.balance_cents,
    creator_balance_cents: user.creator_balance_cents,
    name: user.name,
    avatar_url: user.avatar_url,
    tema: leerTema(user.tema),
    // Lo que puede gastar adentro: lo recargado + lo ganado (lo ganado también se retira).
    gastable_cents: gastable(user),
    recarga_options_cents: RECHARGE_OPTIONS_CENTS,
    stripe_connect_payouts_enabled: !!user.stripe_connect_payouts_enabled,
    // La tarjeta guardada (marca, últimos 4, vence) para pagar con un toque.
    tarjeta: tarjetaPublica(user.tarjeta),
    pago_min_cents: PAGO_MIN_CENTS,
    pago_max_cents: PAGO_MAX_CENTS,
    total_retirado_cents: totalRetirado?.total ?? 0,
    min_retiro_cents: MIN_RETIRO_CENTS,
  });
});

// Crea (si hace falta) la cuenta Express de Stripe Connect del creador y
// devuelve el link de onboarding alojado por Stripe — ahí es donde suben su
// identidad y datos bancarios, nunca los vemos nosotros.
wallet.post("/api/wallet/connect/start", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);

  try {
    let accountId = user.stripe_connect_account_id;
    if (!accountId) {
      const account = await stripeCreateConnectAccount(c.env.STRIPE_SECRET_KEY, user.email, user.id);
      // Solo si sigue vacía: si otra solicitud ya guardó una, se usa esa.
      await c.env.DB.prepare("UPDATE users SET stripe_connect_account_id = ? WHERE id = ? AND stripe_connect_account_id IS NULL").bind(account.id, user.id).run();
      const u = await c.env.DB.prepare("SELECT stripe_connect_account_id FROM users WHERE id = ?").bind(user.id).first<{ stripe_connect_account_id: string | null }>();
      accountId = u?.stripe_connect_account_id || account.id;
    }
    const link = await stripeCreateAccountLink(c.env.STRIPE_SECRET_KEY, {
      accountId,
      refreshUrl: `${c.env.APP_URL}/app/monedero?connect=refresh`,
      returnUrl: `${c.env.APP_URL}/api/wallet/connect/return`,
    });
    return c.json({ url: link.url });
  } catch (err) {
    if (err instanceof StripeApiError && err.isConnectNotEnabled) {
      return c.json({ error: "connect_no_disponible" }, 502);
    }
    return c.json({ error: "stripe_no_disponible" }, 502);
  }
});

// A donde Stripe manda de vuelta al creador tras el onboarding alojado.
wallet.get("/api/wallet/connect/return", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.redirect(`${c.env.APP_URL}/login`);
  if (!user.stripe_connect_account_id) return c.redirect(`${c.env.APP_URL}/app/monedero?connect=error`);

  try {
    const account = await stripeGetAccount(c.env.STRIPE_SECRET_KEY, user.stripe_connect_account_id);
    // El cambio a habilitado es condicional: si dos regresos llegan juntos,
    // solo uno lo cambia y solo ese manda el correo.
    const cambio = await c.env.DB.prepare("UPDATE users SET stripe_connect_payouts_enabled = ? WHERE id = ? AND stripe_connect_payouts_enabled != ?")
      .bind(account.payouts_enabled ? 1 : 0, user.id, account.payouts_enabled ? 1 : 0)
      .run();
    // Solo la primera vez que queda habilitado: el hito de "ya puedo cobrar".
    if (account.payouts_enabled && cambio.meta.changes === 1) {
      try {
        await sendEmail(c.env.RESEND_API_KEY, {
          to: user.email,
          ...bankConnectedEmail({ appUrl: c.env.APP_URL, name: user.name, avatarUrl: user.avatar_url, creatorBalanceCents: user.creator_balance_cents }),
        });
      } catch (err) {
        console.error("bankConnectedEmail", err);
      }
    }
    return c.redirect(`${c.env.APP_URL}/app/monedero?connect=${account.payouts_enabled ? "ok" : "pendiente"}`);
  } catch {
    return c.redirect(`${c.env.APP_URL}/app/monedero?connect=error`);
  }
});

// La primera vez (o si el banco pide verificar): Stripe Checkout. Si viene
// de una sala, Stripe la regresa directo ahí (?pagado=<sesión>) y la sala
// confirma el pago y sigue sola: entra, renueva, manda o compra.
wallet.post("/api/wallet/checkout", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const { amount_cents, volver } = ((await c.req.json<{ amount_cents: number; volver?: string } | null>().catch(() => null)) ?? { amount_cents: 0, volver: undefined });
  if (!AMOUNTS.includes(amount_cents) && !montoValido(amount_cents)) return c.json({ error: "monto_invalido" }, 400);
  // Solo rutas propias de una sala (/su-link): nunca otro dominio.
  const sala = typeof volver === "string" && /^\/[a-z0-9-]{1,64}$/i.test(volver) && !volver.startsWith("/app") && !volver.startsWith("/api") ? volver : null;
  try {
    const customerId = await asegurarCliente(c.env, user);
    const session = await stripeCreateCheckoutSession(c.env.STRIPE_SECRET_KEY, {
      amountCents: amount_cents,
      userId: user.id,
      customerId,
      successUrl: sala ? `${c.env.APP_URL}${sala}?pagado={CHECKOUT_SESSION_ID}` : `${c.env.APP_URL}/app/monedero?recarga=ok&pagado={CHECKOUT_SESSION_ID}`,
      cancelUrl: sala ? `${c.env.APP_URL}${sala}?pago=cancelado` : `${c.env.APP_URL}/app/monedero?recarga=cancelada`,
    });
    return c.json({ url: session.url });
  } catch (err) {
    console.error("checkout", err);
    return c.json({ error: "stripe_no_disponible" }, 502);
  }
});

// Al volver de Checkout: se le pregunta a Stripe por la sesión y se abona en
// ese momento (sin esperar el webhook, que puede tardar). Misma llave que el
// webhook: nunca se abona dos veces.
wallet.post("/api/wallet/confirmar", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const { session_id } = ((await c.req.json<{ session_id?: string } | null>().catch(() => null)) ?? { session_id: undefined });
  if (typeof session_id !== "string" || !/^cs_(test|live)_[A-Za-z0-9]{10,200}$/.test(session_id)) return c.json({ error: "sesion_invalida" }, 400);
  try {
    const s = await stripeGetCheckoutSession(c.env.STRIPE_SECRET_KEY, session_id);
    const r = await acreditarCheckout(c.env, s, user.id);
    if (!r.ok) return c.json({ error: s.payment_status === "paid" ? "no_es_tuya" : "sin_pagar" }, 409);
    const u = await c.env.DB.prepare("SELECT balance_cents, creator_balance_cents, tarjeta FROM users WHERE id = ?").bind(user.id).first<{ balance_cents: number; creator_balance_cents: number; tarjeta: string | null }>();
    return c.json({ ok: true, cents: r.cents, gastable_cents: u ? gastable(u) : null, tarjeta: tarjetaPublica(u?.tarjeta) });
  } catch (err) {
    console.error("confirmar", err);
    return c.json({ error: "stripe_no_disponible" }, 502);
  }
});

// Un toque: cobra la tarjeta guardada sin salir de la sala. `llave` la manda
// el navegador (una por intento): dos toques del mismo intento son un cobro.
wallet.post("/api/wallet/un-toque", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const { amount_cents, llave } = ((await c.req.json<{ amount_cents: number; llave?: string } | null>().catch(() => null)) ?? { amount_cents: 0, llave: undefined });
  if (!montoValido(amount_cents)) return c.json({ error: "monto_invalido" }, 400);
  if (typeof llave !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(llave)) return c.json({ error: "llave_invalida" }, 400);
  const tarjeta = leerTarjeta(user.tarjeta);
  if (!tarjeta || !user.stripe_customer_id) return c.json({ error: "sin_tarjeta" }, 409);
  if ((await unToqueHoy(c.env, user.id)) + amount_cents > UN_TOQUE_TOPE_DIA_CENTS) return c.json({ error: "tope_del_dia" }, 409);
  try {
    const pi = await stripeCobrarUnToque(c.env.STRIPE_SECRET_KEY, {
      customerId: user.stripe_customer_id,
      paymentMethodId: tarjeta.pm,
      amountCents: amount_cents,
      userId: user.id,
      idempotencyKey: `untoque:${user.id}:${llave}`,
    });
    // En proceso: puede terminar abonado por el webhook. No se manda a otro
    // cobro (sería pagar dos veces); se espera.
    if (pi.status === "processing") return c.json({ ok: false, error: "en_proceso", pago: pi.id }, 202);
    if (pi.status !== "succeeded") return c.json({ error: "requiere_verificacion" }, 402);
    const cents = pi.amount_received || pi.amount;
    const acreditado = await creditLedger(c.env.DB, user.id, cents, "recarga", pi.id, `recarga:${pi.id}`, "balance_cents");
    if (acreditado) afterResponse(c, despuesDeRecarga(c.env, user.id, cents, pi.id));
    const u = await c.env.DB.prepare("SELECT balance_cents, creator_balance_cents FROM users WHERE id = ?").bind(user.id).first<{ balance_cents: number; creator_balance_cents: number }>();
    return c.json({ ok: true, cents, gastable_cents: u ? gastable(u) : null });
  } catch (err) {
    if (err instanceof StripeApiError) {
      const d = err.detalle;
      // El banco quiere que la persona confirme (3-D Secure): a Checkout.
      if (d.code === "authentication_required") return c.json({ error: "requiere_verificacion" }, 402);
      // Vencida o que ya no existe: se olvida y la próxima va por Checkout.
      if (d.code === "expired_card" || d.code === "resource_missing") {
        // Solo la que se intentó cobrar: si en medio guardó otra, esa se queda.
        await c.env.DB.prepare("UPDATE users SET tarjeta = NULL WHERE id = ? AND tarjeta = ?").bind(user.id, user.tarjeta ?? "").run();
        return c.json({ error: "tarjeta_vencida" }, 402);
      }
      if (d.code === "card_declined" || d.code === "insufficient_funds" || d.code === "incorrect_cvc") return c.json({ error: "rechazada", motivo: d.decline_code || d.code }, 402);
    }
    console.error("un-toque", err);
    return c.json({ error: "stripe_no_disponible" }, 502);
  }
});

// Quitar la tarjeta guardada: se borra en Stripe y aquí.
wallet.delete("/api/wallet/tarjeta", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  const t = leerTarjeta(user.tarjeta);
  if (t) {
    try {
      await stripeDetachPaymentMethod(c.env.STRIPE_SECRET_KEY, t.pm);
    } catch (err) {
      // Si Stripe ya no la tenía, igual se olvida aquí.
      if (!(err instanceof StripeApiError && err.detalle.code === "resource_missing")) {
        console.error("quitar tarjeta", err);
        return c.json({ error: "stripe_no_disponible" }, 502);
      }
    }
  }
  // Solo la que se leyó (y se quitó en Stripe): si en medio guardó otra, esa se queda.
  await c.env.DB.prepare("UPDATE users SET tarjeta = NULL WHERE id = ? AND tarjeta IS ?").bind(user.id, user.tarjeta ?? null).run();
  return c.json({ ok: true });
});

wallet.post("/webhook/stripe", async (c) => {
  const sig = c.req.header("stripe-signature");
  const payload = await c.req.text();
  if (!sig || !(await verifyStripeSignature(payload, sig, c.env.STRIPE_WEBHOOK_SECRET))) {
    return c.text("firma inválida", 400);
  }
  let event: { type: string; data: { object: any } };
  try {
    event = JSON.parse(payload);
  } catch {
    return c.text("payload inválido", 400);
  }

  if (event.type === "checkout.session.completed") {
    const id = String(event.data.object?.id || "");
    if (event.data.object?.metadata?.kind === "recarga" && id) {
      // Se le vuelve a preguntar a Stripe (con la tarjeta usada): así se
      // guarda la tarjeta y se abona lo que de verdad se cobró. Si Stripe no
      // contesta, 500 y Stripe reintenta.
      try {
        await acreditarCheckout(c.env, await stripeGetCheckoutSession(c.env.STRIPE_SECRET_KEY, id));
      } catch (err) {
        console.error("webhook checkout", err);
        return c.text("reintentar", 500);
      }
    }
  } else if (event.type === "payment_intent.succeeded") {
    // Red de seguridad del cobro de un toque: si la respuesta se perdió en el
    // camino, el webhook abona con la misma llave.
    const pi = event.data.object;
    const userId = pi?.metadata?.user_id;
    if (pi?.metadata?.kind === "un_toque" && userId && pi.currency === "mxn" && pi.amount_received > 0) {
      const ok = await creditLedger(c.env.DB, userId, pi.amount_received, "recarga", pi.id, `recarga:${pi.id}`, "balance_cents");
      if (ok) afterResponse(c, despuesDeRecarga(c.env, userId, pi.amount_received, pi.id));
    }
  }
  return c.json({ received: true });
});

// De qué balance sale/entra cada tipo de movimiento — todo lo que toca el
// saldo de un usuario pasa por creditLedger() o un insert directo (retiro),
// así que sumar amount_cents en orden cronológico reconstruye el saldo real.
const BALANCE_FIELD_BY_TYPE: Record<string, "balance_cents" | "creator_balance_cents"> = {
  recarga: "balance_cents",
  entrada: "balance_cents",
  renovacion: "balance_cents",
  propina_enviada: "balance_cents",
  membresia: "balance_cents",
  destacado_enviado: "balance_cents",
  ganancia_entrada: "creator_balance_cents",
  propina_recibida: "creator_balance_cents",
  ganancia_membresia: "creator_balance_cents",
  destacado_recibido: "creator_balance_cents",
  retiro: "creator_balance_cents",
  retiro_fallido: "creator_balance_cents",
  retiro_fallido_reembolso: "creator_balance_cents",
  compra_link: "balance_cents",
  compra_link_reembolso: "balance_cents",
  compra_link_reembolso_ganado: "creator_balance_cents",
  venta_link: "creator_balance_cents",
};

wallet.get("/api/wallet/transactions", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);

  const { results } = await c.env.DB.prepare(
    "SELECT id, type, amount_cents, created_at, ref_id FROM ledger WHERE user_id = ? ORDER BY created_at ASC, rowid ASC"
  ).bind(user.id).all<{ id: string; type: string; amount_cents: number; created_at: number; ref_id: string | null }>();

  const running = { balance_cents: 0, creator_balance_cents: 0 };
  const transactions = results.map((row) => {
    const balanceField = BALANCE_FIELD_BY_TYPE[row.type] ?? "balance_cents";
    running[balanceField] += row.amount_cents;
    return { ...row, balance_field: balanceField, running_balance_cents: running[balanceField] };
  });
  transactions.reverse(); // más reciente primero

  return c.json({ transactions });
});

wallet.post("/api/wallet/retiro", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "no_session" }, 401);
  if (!user.stripe_connect_account_id || !user.stripe_connect_payouts_enabled) {
    return c.json({ error: "cuenta_no_conectada" }, 400);
  }
  if (user.creator_balance_cents < MIN_RETIRO_CENTS) {
    return c.json({ error: "bajo_minimo", minimo_cents: MIN_RETIRO_CENTS }, 400);
  }
  const amount = user.creator_balance_cents;

  // La reserva: el apunte del retiro (con su id) y el saldo en cero, en una
  // sola transacción y solo si el saldo sigue siendo el leído. Si otra
  // solicitud ya retiró (o el balance cambió), no pasa nada y no se duplica.
  // Desde este momento el retiro tiene rastro en la base, pase lo que pase.
  const retiroId = newId("retiro");
  const reservaId = newId("ldg");
  const [, result] = await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO ledger (id, user_id, amount_cents, type, ref_id, idem_key)
       SELECT ?, ?, ?, 'retiro', ?, ? WHERE EXISTS (SELECT 1 FROM users WHERE id = ? AND creator_balance_cents = ?)`
    ).bind(reservaId, user.id, -amount, retiroId, retiroId, user.id, amount),
    c.env.DB.prepare(
      "UPDATE users SET creator_balance_cents = 0 WHERE id = ? AND creator_balance_cents = ? AND EXISTS (SELECT 1 FROM ledger WHERE id = ?)"
    ).bind(user.id, amount, reservaId),
  ]);

  if (result.meta.changes === 0) {
    return c.json({ error: "no_procesado" }, 409);
  }

  // Tres resultados posibles: salió, no salió (Stripe lo dijo), o no se sabe.
  // Solo se regresa el dinero cuando es seguro que no salió.
  const crear = () => stripeCreateTransfer(c.env.STRIPE_SECRET_KEY, {
    amountCents: amount,
    destinationAccountId: user.stripe_connect_account_id!,
    idempotencyKey: retiroId,
  });
  const rechazo = (err: unknown) => err instanceof StripeApiError && err.rechazoDefinitivo;
  let transfer: { id: string } | null = null;
  let noSalio = false;
  try {
    transfer = await crear();
  } catch (err) {
    if (rechazo(err)) noSalio = true;
    else {
      // La respuesta pudo perderse con la transferencia ya hecha. Repetirla
      // con la misma llave es seguro (Stripe devuelve la misma); si tampoco
      // contesta, se busca por su grupo. Solo un «no» claro regresa el dinero.
      try {
        transfer = await crear();
      } catch (err2) {
        if (rechazo(err2)) noSalio = true;
        else {
          // Si la encuentra, salió. Si la lista viene vacía NO prueba que no
          // salió: Stripe pudo recibirla y seguir haciéndola. Se queda apartado.
          transfer = await stripeTransferDelGrupo(c.env.STRIPE_SECRET_KEY, retiroId).catch(() => null);
        }
      }
    }
  }
  if (!transfer && !noSalio) {
    // No se sabe si salió: el dinero se queda apartado (el apunte del retiro
    // lleva el id del retiro, no el de una transferencia) y se avisa para
    // conciliarlo a mano con la misma llave. Nunca se regresa a ciegas.
    await sendEmail(c.env.RESEND_API_KEY, {
      to: ADMIN_EMAIL,
      subject: `🟠 Retiro sin confirmar ${retiroId}`,
      text: `user_id: ${user.id}\nretiro: ${retiroId}\namount_cents: ${amount}\nStripe no contestó: revisar transfers con transfer_group=${retiroId} antes de reembolsar.`,
      html: `<pre>user_id: ${user.id}\nretiro: ${retiroId}\namount_cents: ${amount}\nStripe no contestó: revisar transfers con transfer_group=${retiroId} antes de reembolsar.</pre>`,
    }).catch(() => {});
    return c.json({ ok: false, error: "retiro_en_revision", monto_cents: amount }, 202);
  }
  if (transfer) {
    await c.env.DB.prepare("UPDATE ledger SET ref_id = ? WHERE id = ?").bind(transfer.id, reservaId).run()
      .catch((err) => console.error("retiro ref_id", retiroId, err));

    // Recibo del retiro: el correo que más confianza construye de todo el
    // producto. El dinero ya salió; esto no puede afectar la transferencia.
    try {
      const total = await c.env.DB.prepare(
        "SELECT COALESCE(SUM(-amount_cents), 0) as total, COUNT(*) as n FROM ledger WHERE user_id = ? AND type = 'retiro'"
      ).bind(user.id).first<{ total: number; n: number }>();
      await sendEmail(c.env.RESEND_API_KEY, {
        to: user.email,
        ...payoutSentEmail({
          appUrl: c.env.APP_URL,
          name: user.name,
          avatarUrl: user.avatar_url,
          amountCents: amount,
          totalWithdrawnCents: total?.total ?? amount,
          transferId: transfer.id,
          isFirst: (total?.n ?? 1) === 1,
          at: Math.floor(Date.now() / 1000),
        }),
      });
    } catch (err) {
      console.error("payoutSentEmail", err);
    }
    // Lo de después no puede regresar dinero que ya salió.
    await emitEvent(c.env, user.id, "payout.sent", { amount_cents: amount, transfer_id: transfer.id }).catch(() => {});
    const newRelics = await evaluateRelics(c.env, user.id).catch(() => []);
    return c.json({ ok: true, monto_cents: amount, new_relics: newRelics.map(({ code, name, icon, how }) => ({ code, name, icon, how })) });
  } else {
    // La transferencia real falló después de reservar el balance — se
    // regresa el dinero para que nunca se pierda el rastro, y el creador
    // puede volver a intentar el retiro cuando quiera. La reserva queda como
    // «retiro_fallido» (no cuenta como retirado) y su devolución la cancela:
    // la suma del historial cuadra con el saldo.
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE ledger SET type = 'retiro_fallido' WHERE id = ? AND type = 'retiro'").bind(reservaId),
      ...asientosAbono(c.env.DB, { userId: user.id, cents: amount, type: "retiro_fallido_reembolso", refId: retiroId, idemKey: `retiro_reembolso:${retiroId}`, field: "creator_balance_cents" }),
    ]);
    try {
      await sendEmail(c.env.RESEND_API_KEY, {
        to: user.email,
        ...payoutFailedEmail({ appUrl: c.env.APP_URL, name: user.name, avatarUrl: user.avatar_url, amountCents: amount }),
      });
    } catch (err) {
      console.error("payoutFailedEmail", err);
    }
    return c.json({ error: "transferencia_fallida" }, 502);
  }
});
