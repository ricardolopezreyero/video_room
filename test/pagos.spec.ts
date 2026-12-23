// RLR · Pagar: Checkout que regresa a la sala, tarjeta guardada, un toque,
// webhook y retiro. Stripe va simulado (nunca sale nada a internet).
import { describe, it, expect, vi, afterEach } from "vitest";
import { env } from "cloudflare:test";
import { app } from "../src/index";
import { cookieFor, createUser, connectUser } from "./helpers";
import { acreditarCheckout, aplicarContracargo } from "../src/lib/pagos";
import type { Env } from "../src/env";
import type { SesionCheckout } from "../src/lib/stripe";

const J = { "Content-Type": "application/json" };
async function post(path: string, uid: string, body: unknown = {}) {
  return app.request(path, { method: "POST", headers: { ...J, Cookie: await cookieFor(uid) }, body: JSON.stringify(body) }, env);
}
async function fila(uid: string) {
  return (await env.DB.prepare("SELECT balance_cents, creator_balance_cents, tarjeta, stripe_customer_id FROM users WHERE id = ?").bind(uid).first<{ balance_cents: number; creator_balance_cents: number; tarjeta: string | null; stripe_customer_id: string | null }>())!;
}
const resp = (cuerpo: unknown, status = 200) => new Response(JSON.stringify(cuerpo), { status, headers: { "Content-Type": "application/json" } });
type Llamada = { metodo: string; ruta: string; cuerpo: URLSearchParams; llave: string | null; version: string | null };

/** Stripe de mentiras: cada prueba dice qué contesta. */
function stripeFalso(responder: (l: Llamada) => Response | Promise<Response>) {
  const llamadas: Llamada[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== "api.stripe.com") return new Response("", { status: 204 });
    const h = new Headers(init?.headers);
    const l = { metodo: init?.method || "GET", ruta: url.pathname.replace("/v1", "") + url.search, cuerpo: new URLSearchParams(String(init?.body || "")), llave: h.get("Idempotency-Key"), version: h.get("Stripe-Version") };
    llamadas.push(l);
    return responder(l);
  });
  return llamadas;
}
afterEach(() => vi.restoreAllMocks());

const pmVisa = { id: "pm_visa", card: { brand: "visa", last4: "4242", exp_month: 8, exp_year: 2029 } };
function sesionPagada(id: string, uid: string, cents: number) {
  return { id, payment_status: "paid", amount_total: cents, currency: "mxn", customer: "cus_1", metadata: { user_id: uid, kind: "recarga", amount_cents: String(cents) }, payment_intent: { id: "pi_cs", payment_method: pmVisa } };
}

const retirosDe = async (uid: string) =>
  (await env.DB.prepare("SELECT estado, motivo, transfer_id FROM retiros WHERE user_id = ? ORDER BY creado, rowid").bind(uid).all<{ estado: string; motivo: string | null; transfer_id: string | null }>()).results;

async function firmar(payload: string) {
  const t = Math.floor(Date.now() / 1000);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("whsec_pruebas"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${payload}`));
  return `t=${t},v1=deadbeef,v1=${[...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

describe("pagar", () => {
  it("Checkout desde la sala: crea el cliente, guarda la tarjeta para la próxima y regresa a la sala", async () => {
    const fan = await createUser();
    const ll = stripeFalso((l) => {
      if (l.ruta === "/customers") return resp({ id: "cus_fan" });
      if (l.ruta === "/checkout/sessions") return resp({ id: "cs_test_abc", url: "https://checkout.stripe.com/c/pay/cs_test_abc" });
      return resp({}, 404);
    });
    const r = await post("/api/wallet/checkout", fan, { amount_cents: 7000, volver: "/la-sala" });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { url: string }).url).toContain("checkout.stripe.com");
    const cs = ll.find((l) => l.ruta === "/checkout/sessions")!;
    expect(cs.cuerpo.get("customer")).toBe("cus_fan");
    expect(cs.cuerpo.get("payment_intent_data[setup_future_usage]")).toBe("off_session");
    expect(cs.cuerpo.get("success_url")).toBe(`${env.APP_URL}/la-sala?pagado={CHECKOUT_SESSION_ID}`);
    expect(ll.find((l) => l.ruta === "/customers")!.llave).toBe(`cliente:${fan}`);
    expect((await fila(fan)).stripe_customer_id).toBe("cus_fan");
    // Un «volver» que no es una sala nunca sale de veme.la.
    await post("/api/wallet/checkout", fan, { amount_cents: 7000, volver: "//malo.com" });
    expect(ll.filter((l) => l.ruta === "/checkout/sessions")[1].cuerpo.get("success_url")).toContain("/app/monedero?recarga=ok");
    // Montos fuera de lo permitido
    expect((await post("/api/wallet/checkout", fan, { amount_cents: 999 })).status).toBe(400);
    expect((await post("/api/wallet/checkout", fan, { amount_cents: 5050 })).status).toBe(400);
  });

  it("al volver de Checkout se abona en ese momento, una sola vez aunque el webhook llegue a la vez", async () => {
    const fan = await createUser();
    const otro = await createUser();
    stripeFalso((l) => (l.ruta.startsWith("/checkout/sessions/cs_test_a1B2c3D4e5vuelta") ? resp(sesionPagada("cs_test_a1B2c3D4e5vuelta", fan, 10000)) : resp({}, 404)));
    const payload = JSON.stringify({ type: "checkout.session.completed", data: { object: { id: "cs_test_a1B2c3D4e5vuelta", metadata: { kind: "recarga", user_id: fan } } } });
    const [a, b, w] = await Promise.all([
      post("/api/wallet/confirmar", fan, { session_id: "cs_test_a1B2c3D4e5vuelta" }),
      post("/api/wallet/confirmar", fan, { session_id: "cs_test_a1B2c3D4e5vuelta" }),
      app.request("/webhook/stripe", { method: "POST", headers: { "stripe-signature": await firmar(payload) }, body: payload }, env),
    ]);
    expect([a.status, b.status, w.status]).toEqual([200, 200, 200]);
    const f = await fila(fan);
    expect(f.balance_cents).toBe(10000);
    expect(JSON.parse(f.tarjeta!)).toMatchObject({ pm: "pm_visa", ultimos4: "4242" });
    // La sesión de otra persona no abona aquí.
    expect((await post("/api/wallet/confirmar", otro, { session_id: "cs_test_a1B2c3D4e5vuelta" })).status).toBe(409);
    expect((await fila(otro)).balance_cents).toBe(0);
    // /me enseña la tarjeta, nunca el id del método
    const me = (await (await app.request("/api/wallet/me", { headers: { Cookie: await cookieFor(fan) } }, env)).json()) as { tarjeta: unknown };
    expect(me.tarjeta).toEqual({ marca: "Visa", ultimos4: "4242", vence: "08/29" });
  });

  it("sin pagar o con firma falsa no se abona nada", async () => {
    const fan = await createUser();
    stripeFalso(() => resp({ ...sesionPagada("cs_test_a1B2c3D4e5nopagada", fan, 5000), payment_status: "unpaid" }));
    expect((await post("/api/wallet/confirmar", fan, { session_id: "cs_test_a1B2c3D4e5nopagada" })).status).toBe(409);
    const payload = JSON.stringify({ type: "checkout.session.completed", data: { object: { id: "cs_test_x", metadata: { kind: "recarga", user_id: fan } } } });
    expect((await app.request("/webhook/stripe", { method: "POST", headers: { "stripe-signature": `t=${Math.floor(Date.now() / 1000)},v1=00` }, body: payload }, env)).status).toBe(400);
    expect((await fila(fan)).balance_cents).toBe(0);
  });

  it("un toque: cobra la tarjeta guardada, dos toques del mismo intento son un cobro", async () => {
    const fan = await createUser();
    await env.DB.prepare("UPDATE users SET stripe_customer_id = 'cus_1', tarjeta = ? WHERE id = ?").bind(JSON.stringify({ pm: "pm_visa", marca: "visa", ultimos4: "4242", mes: 8, anio: 2029 }), fan).run();
    const ll = stripeFalso((l) => resp({ id: `pi_${l.llave!.slice(-6)}`, status: "succeeded", amount: 5000, amount_received: 5000, currency: "mxn" }));
    const [r1, r2] = await Promise.all([
      post("/api/wallet/un-toque", fan, { amount_cents: 5000, llave: "intento-000001" }),
      post("/api/wallet/un-toque", fan, { amount_cents: 5000, llave: "intento-000001" }),
    ]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    expect((await fila(fan)).balance_cents).toBe(5000);
    const pi = ll[0];
    expect(pi.ruta).toBe("/payment_intents");
    expect(pi.cuerpo.get("off_session")).toBe("true");
    expect(pi.cuerpo.get("payment_method")).toBe("pm_visa");
    expect(pi.llave).toBe(`untoque:${fan}:intento-000001`);
    // Sin tarjeta guardada: a Checkout
    const sin = await createUser();
    expect(((await (await post("/api/wallet/un-toque", sin, { amount_cents: 5000, llave: "intento-000002" })).json()) as { error: string }).error).toBe("sin_tarjeta");
  });

  it("un toque: si el banco pide verificar o la tarjeta venció, no se abona y se manda a Checkout", async () => {
    const fan = await createUser();
    await env.DB.prepare("UPDATE users SET stripe_customer_id = 'cus_1', tarjeta = ? WHERE id = ?").bind(JSON.stringify({ pm: "pm_visa", marca: "visa", ultimos4: "4242", mes: 8, anio: 2029 }), fan).run();
    let respuesta = resp({ error: { code: "authentication_required", payment_intent: { id: "pi_x" } } }, 402);
    stripeFalso(() => respuesta.clone());
    const r = await post("/api/wallet/un-toque", fan, { amount_cents: 5000, llave: "intento-3ds-01" });
    expect(r.status).toBe(402);
    expect(((await r.json()) as { error: string }).error).toBe("requiere_verificacion");
    respuesta = resp({ error: { code: "card_declined", decline_code: "insufficient_funds" } }, 402);
    expect(await (await post("/api/wallet/un-toque", fan, { amount_cents: 5000, llave: "intento-rech-01" })).json()).toEqual({ error: "rechazada", motivo: "insufficient_funds" });
    expect((await fila(fan)).tarjeta).not.toBeNull();
    respuesta = resp({ error: { code: "expired_card" } }, 402);
    expect(((await (await post("/api/wallet/un-toque", fan, { amount_cents: 5000, llave: "intento-venc-01" })).json()) as { error: string }).error).toBe("tarjeta_vencida");
    expect((await fila(fan)).tarjeta).toBeNull();
    expect((await fila(fan)).balance_cents).toBe(0);
  });

  it("un toque tiene tope de $5,000 al día; más que eso va por Checkout", async () => {
    const fan = await createUser();
    await env.DB.prepare("UPDATE users SET stripe_customer_id = 'cus_1', tarjeta = ? WHERE id = ?").bind(JSON.stringify({ pm: "pm_visa", marca: "visa", ultimos4: "4242", mes: 8, anio: 2029 }), fan).run();
    let n = 0;
    stripeFalso(() => resp({ id: `pi_tope${++n}`, status: "succeeded", amount: 400000, amount_received: 400000, currency: "mxn" }));
    expect((await post("/api/wallet/un-toque", fan, { amount_cents: 400000, llave: "tope-000001" })).status).toBe(200);
    const r = await post("/api/wallet/un-toque", fan, { amount_cents: 200000, llave: "tope-000002" });
    expect(((await r.json()) as { error: string }).error).toBe("tope_del_dia");
    expect(n).toBe(1);
  });

  it("el webhook abona un cobro de un toque cuya respuesta se perdió, sin duplicar", async () => {
    const fan = await createUser();
    stripeFalso(() => resp({}, 404));
    const evento = { type: "payment_intent.succeeded", data: { object: { id: "pi_perdido", currency: "mxn", amount_received: 5000, metadata: { kind: "un_toque", user_id: fan } } } };
    const payload = JSON.stringify(evento);
    for (let i = 0; i < 2; i++) expect((await app.request("/webhook/stripe", { method: "POST", headers: { "stripe-signature": await firmar(payload) }, body: payload }, env)).status).toBe(200);
    // El cobro que pasó por Checkout no se abona por aquí (ya lo abona su sesión).
    const deCheckout = JSON.stringify({ type: "payment_intent.succeeded", data: { object: { id: "pi_cs2", currency: "mxn", amount_received: 9000, metadata: { kind: "recarga_checkout", user_id: fan } } } });
    await app.request("/webhook/stripe", { method: "POST", headers: { "stripe-signature": await firmar(deCheckout) }, body: deCheckout }, env);
    expect((await fila(fan)).balance_cents).toBe(5000);
  });

  it("quitar la tarjeta la borra en Stripe y aquí", async () => {
    const fan = await createUser();
    await env.DB.prepare("UPDATE users SET tarjeta = ? WHERE id = ?").bind(JSON.stringify({ pm: "pm_visa", marca: "visa", ultimos4: "4242", mes: 8, anio: 2029 }), fan).run();
    const ll = stripeFalso(() => resp({ id: "pm_visa" }));
    const r = await app.request("/api/wallet/tarjeta", { method: "DELETE", headers: { Cookie: await cookieFor(fan) } }, env);
    expect(r.status).toBe(200);
    expect(ll[0].ruta).toBe("/payment_methods/pm_visa/detach");
    expect((await fila(fan)).tarjeta).toBeNull();
  });

  it("retiro: si la respuesta de Stripe se pierde pero la transferencia salió, no se regresa el dinero", async () => {
    const creador = await createUser({ creatorBalanceCents: 30000 });
    await connectUser(creador);
    stripeFalso((l) => (l.ruta === "/transfers" ? Promise.reject(new Error("se cortó la red")) : resp({ data: [{ id: "tr_si_salio" }] })));
    const r = await post("/api/wallet/retiro", creador);
    expect(r.status).toBe(200);
    expect((await fila(creador)).creator_balance_cents).toBe(0);
    const apunte = await env.DB.prepare("SELECT ref_id FROM ledger WHERE user_id = ? AND type = 'retiro'").bind(creador).first<{ ref_id: string }>();
    expect(apunte?.ref_id).toBe("tr_si_salio");
  });

  it("retiro: si Stripe no contesta y tampoco aparece, el dinero se queda apartado (nunca sale dos veces)", async () => {
    const creador = await createUser({ creatorBalanceCents: 30000 });
    await connectUser(creador);
    const ll = stripeFalso((l) => (l.ruta === "/transfers" ? Promise.reject(new Error("se cortó la red")) : resp({ data: [] })));
    const r = await post("/api/wallet/retiro", creador);
    expect(r.status).toBe(202);
    expect(((await r.json()) as { error: string }).error).toBe("retiro_en_revision");
    expect((await fila(creador)).creator_balance_cents).toBe(0);
    // Los dos intentos llevaron la misma llave: para Stripe es una sola transferencia.
    expect(new Set(ll.filter((l) => l.ruta === "/transfers").map((l) => l.llave)).size).toBe(1);
    const apunte = await env.DB.prepare("SELECT amount_cents, ref_id FROM ledger WHERE user_id = ? AND type = 'retiro'").bind(creador).first<{ amount_cents: number; ref_id: string }>();
    expect(apunte?.amount_cents).toBe(-30000);
    expect(apunte?.ref_id).toMatch(/^retiro_/);
  });

  it("retiro: si de verdad no salió, el dinero regresa", async () => {
    const creador = await createUser({ creatorBalanceCents: 30000 });
    await connectUser(creador);
    stripeFalso((l) => (l.ruta === "/transfers" ? resp({ error: { code: "balance_insufficient" } }, 400) : resp({ data: [] })));
    const r = await post("/api/wallet/retiro", creador);
    expect(r.status).toBe(502);
    // …y dice por qué: el saldo de la plataforma en Stripe todavía no se libera.
    expect(await r.json()).toEqual({ error: "fondos_en_camino" });
    expect((await fila(creador)).creator_balance_cents).toBe(30000);
    expect(await retirosDe(creador)).toEqual([{ estado: "devuelto", motivo: "fondos_en_camino", transfer_id: null }]);
  });

  it("retiro: cada resultado deja su estado (enviado, pendiente) y nunca dos", async () => {
    const creador = await createUser({ creatorBalanceCents: 30000 });
    await connectUser(creador);
    stripeFalso((l) => (l.ruta === "/transfers" ? resp({ id: "tr_estado_ok" }) : resp({ data: [] })));
    expect((await post("/api/wallet/retiro", creador)).status).toBe(200);
    expect(await retirosDe(creador)).toEqual([{ estado: "enviado", motivo: null, transfer_id: "tr_estado_ok" }]);
    vi.restoreAllMocks();
    // Sin respuesta de Stripe: pendiente, con el dinero apartado.
    const otro = await createUser({ creatorBalanceCents: 20000 });
    await connectUser(otro);
    stripeFalso((l) => (l.ruta === "/transfers" ? Promise.reject(new Error("se cortó la red")) : resp({ data: [] })));
    expect((await post("/api/wallet/retiro", otro)).status).toBe(202);
    expect(await retirosDe(otro)).toEqual([{ estado: "pendiente", motivo: null, transfer_id: null }]);
    expect((await fila(otro)).creator_balance_cents).toBe(0);
  });

  it("retiro: un error de idempotencia de Stripe no prueba que no salió (no se regresa el dinero)", async () => {
    const creador = await createUser({ creatorBalanceCents: 30000 });
    await connectUser(creador);
    stripeFalso((l) => (l.ruta === "/transfers" ? resp({ error: { type: "idempotency_error", message: "Keys for idempotent requests can only be used with the same parameters" } }, 400) : resp({ data: [] })));
    expect((await post("/api/wallet/retiro", creador)).status).toBe(202);
    expect((await fila(creador)).creator_balance_cents).toBe(0);
    expect((await retirosDe(creador))[0].estado).toBe("pendiente");
  });

  it("retiro: si Stripe restringió la cuenta del creador, se dice y el monedero vuelve a ofrecer «Conectar»", async () => {
    const creador = await createUser({ creatorBalanceCents: 30000 });
    await connectUser(creador);
    const ll = stripeFalso((l) => {
      if (l.ruta === "/transfers") return resp({ error: { code: "insufficient_capabilities_for_transfer", message: "Your destination account needs to have at least one of the following capabilities enabled: transfers" } }, 400);
      if (l.ruta.startsWith("/accounts/")) return resp({ payouts_enabled: false, capabilities: { transfers: "inactive" } });
      return resp({ data: [] });
    });
    const r = await post("/api/wallet/retiro", creador);
    expect(r.status).toBe(502);
    expect(await r.json()).toEqual({ error: "cuenta_restringida" });
    expect(ll.some((l) => l.ruta.startsWith("/accounts/acct_fake_"))).toBe(true);
    expect((await fila(creador)).creator_balance_cents).toBe(30000);
    const u = await env.DB.prepare("SELECT stripe_connect_payouts_enabled AS p FROM users WHERE id = ?").bind(creador).first<{ p: number }>();
    expect(u?.p).toBe(0);
    // Con la cuenta abajo ya no se intenta otra transferencia.
    expect(await (await post("/api/wallet/retiro", creador)).json()).toEqual({ error: "cuenta_no_conectada" });
  });

  it("la versión de la API de Stripe solo se manda si está configurada", async () => {
    const fan = await createUser();
    const ll = stripeFalso((l) => (l.ruta === "/customers" ? resp({ id: "cus_v" }) : resp({ id: "cs_test_v", url: "https://checkout.stripe.com/c/pay/cs_test_v" })));
    await post("/api/wallet/checkout", fan, { amount_cents: 5000 });
    expect(ll.length).toBeGreaterThan(0);
    expect(ll.every((l) => l.version === null)).toBe(true);
    const conVersion = { ...env, STRIPE_VERSION: "2024-06-20" };
    await app.request("/api/wallet/checkout", { method: "POST", headers: { ...J, Cookie: await cookieFor(fan) }, body: JSON.stringify({ amount_cents: 5000 }) }, conVersion);
    expect(ll[ll.length - 1].version).toBe("2024-06-20");
    // Un valor que no es una versión no se manda.
    await app.request("/api/wallet/checkout", { method: "POST", headers: { ...J, Cookie: await cookieFor(fan) }, body: JSON.stringify({ amount_cents: 5000 }) }, { ...env, STRIPE_VERSION: "la de siempre" });
    expect(ll[ll.length - 1].version).toBeNull();
  });
});

const tarjetaGuardada = (uid: string) =>
  env.DB.prepare("UPDATE users SET stripe_customer_id = 'cus_1', tarjeta = ? WHERE id = ?").bind(JSON.stringify({ pm: "pm_visa", marca: "visa", ultimos4: "4242", mes: 8, anio: 2029 }), uid).run();
const reservas = async (uid: string) => (await env.DB.prepare("SELECT COUNT(*) AS n FROM un_toque_reservas WHERE user_id = ?").bind(uid).first<{ n: number }>())!.n;

describe("un toque: el tope del día sin carrera (A044)", () => {
  it("dos cobros a la vez con llaves distintas no pasan juntos el tope: Stripe solo cobra uno", async () => {
    const fan = await createUser();
    await tarjetaGuardada(fan);
    const ll = stripeFalso((l) => resp({ id: `pi_${l.llave!.slice(-8)}`, status: "succeeded", amount: Number(l.cuerpo.get("amount")), amount_received: Number(l.cuerpo.get("amount")), currency: "mxn" }));
    const rs = await Promise.all([
      post("/api/wallet/un-toque", fan, { amount_cents: 300000, llave: "carrera-0001" }),
      post("/api/wallet/un-toque", fan, { amount_cents: 300000, llave: "carrera-0002" }),
      post("/api/wallet/un-toque", fan, { amount_cents: 300000, llave: "carrera-0003" }),
    ]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    for (const r of rs.filter((x) => x.status === 409)) expect(await r.json()).toEqual({ error: "tope_del_dia" });
    expect(ll.length).toBe(1);
    expect((await fila(fan)).balance_cents).toBe(300000);
    // Al terminar no queda nada apartado, y lo que sí cabe, pasa.
    expect(await reservas(fan)).toBe(0);
    expect((await post("/api/wallet/un-toque", fan, { amount_cents: 200000, llave: "carrera-0004" })).status).toBe(200);
    expect((await post("/api/wallet/un-toque", fan, { amount_cents: 1000, llave: "carrera-0005" })).status).toBe(409);
  });

  it("si el banco rechaza, la reserva se suelta; si Stripe no contesta, cuenta las 24 horas del tope (B06)", async () => {
    const fan = await createUser();
    await tarjetaGuardada(fan);
    let modo: "rechaza" | "se_cae" | "cobra" = "rechaza";
    stripeFalso((l) => {
      if (modo === "rechaza") return resp({ error: { code: "card_declined", decline_code: "do_not_honor" } }, 402);
      if (modo === "se_cae") return Promise.reject(new Error("se cortó la red"));
      return resp({ id: `pi_${l.llave!.slice(-8)}`, status: "succeeded", amount: 500000, amount_received: 500000, currency: "mxn" });
    });
    expect((await post("/api/wallet/un-toque", fan, { amount_cents: 500000, llave: "suelta-00001" })).status).toBe(402);
    expect(await reservas(fan)).toBe(0);
    // Sin respuesta: el cobro pudo pasar, así que su importe sigue contando…
    modo = "se_cae";
    expect((await post("/api/wallet/un-toque", fan, { amount_cents: 500000, llave: "suelta-00002" })).status).toBe(502);
    expect(await reservas(fan)).toBe(1);
    modo = "cobra";
    expect(await (await post("/api/wallet/un-toque", fan, { amount_cents: 500000, llave: "suelta-00003" })).json()).toEqual({ error: "tope_del_dia" });
    // …y sigue contando pasada una hora: el tope protege 24 y nadie ha
    // conciliado ese cobro todavía.
    await env.DB.prepare("UPDATE un_toque_reservas SET creado = unixepoch() - 3601 WHERE user_id = ?").bind(fan).run();
    expect(await (await post("/api/wallet/un-toque", fan, { amount_cents: 500000, llave: "suelta-00003" })).json()).toEqual({ error: "tope_del_dia" });
    // No queda trabado para siempre: pasadas las 24 horas ya no cuenta.
    await env.DB.prepare("UPDATE un_toque_reservas SET creado = unixepoch() - 86401 WHERE user_id = ?").bind(fan).run();
    expect((await post("/api/wallet/un-toque", fan, { amount_cents: 500000, llave: "suelta-00003" })).status).toBe(200);
    expect(await reservas(fan)).toBe(0);
    expect((await fila(fan)).balance_cents).toBe(500000);
  });

  it("el mismo intento repetido después de cobrado no abona dos veces ni deja reserva", async () => {
    const fan = await createUser();
    await tarjetaGuardada(fan);
    stripeFalso(() => resp({ id: "pi_repetido1", status: "succeeded", amount: 5000, amount_received: 5000, currency: "mxn" }));
    for (let i = 0; i < 3; i++) expect((await post("/api/wallet/un-toque", fan, { amount_cents: 5000, llave: "repetido-001" })).status).toBe(200);
    expect((await fila(fan)).balance_cents).toBe(5000);
    expect(await reservas(fan)).toBe(0);
  });
});

describe("un toque: la llave del intento (B05, B11)", () => {
  it("B05: la misma llave con otro importe se rechaza sin llamar a Stripe; con la cuenta apagada tampoco pasa", async () => {
    const fan = await createUser();
    await tarjetaGuardada(fan);
    let modo: "se_cae" | "cobra" = "se_cae";
    const ll = stripeFalso((l) => (modo === "se_cae" ? Promise.reject(new Error("se cortó la red")) : resp({ id: "pi_b05", status: "succeeded", amount: Number(l.cuerpo.get("amount")), amount_received: Number(l.cuerpo.get("amount")), currency: "mxn" })));
    // Queda una reserva de $10 sin resolver…
    expect((await post("/api/wallet/un-toque", fan, { amount_cents: 1000, llave: "misma-llave-1" })).status).toBe(502);
    modo = "cobra";
    const antes = ll.length;
    // …y la misma llave con $5,000 no hereda su lugar.
    const r = await post("/api/wallet/un-toque", fan, { amount_cents: 500000, llave: "misma-llave-1" });
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: "llave_usada" });
    expect(ll.length).toBe(antes);
    expect((await fila(fan)).balance_cents).toBe(0);
    // Apagada después de reservar: el mismo intento, con el mismo importe, ya no cobra.
    await env.DB.prepare("INSERT INTO un_toque_apagado (user_id, motivo) VALUES (?, 'prueba')").bind(fan).run();
    const r2 = await post("/api/wallet/un-toque", fan, { amount_cents: 1000, llave: "misma-llave-1" });
    expect(await r2.json()).toEqual({ error: "un_toque_apagado" });
    expect(ll.length).toBe(antes);
    // Sin apagar, el mismo intento con el mismo importe sí se repite (un solo cobro en Stripe por su llave).
    await env.DB.prepare("DELETE FROM un_toque_apagado WHERE user_id = ?").bind(fan).run();
    expect((await post("/api/wallet/un-toque", fan, { amount_cents: 1000, llave: "misma-llave-1" })).status).toBe(200);
    expect((await fila(fan)).balance_cents).toBe(1000);
  });

  it("B11: si la respuesta se pierde, el webhook abona y suelta la reserva (el importe no cuenta dos veces para el tope)", async () => {
    const fan = await createUser();
    await tarjetaGuardada(fan);
    let modo: "se_cae" | "cobra" = "se_cae";
    const ll = stripeFalso((l) => (modo === "se_cae" ? Promise.reject(new Error("se cortó la red")) : resp({ id: "pi_b11_otro", status: "succeeded", amount: Number(l.cuerpo.get("amount")), amount_received: Number(l.cuerpo.get("amount")), currency: "mxn" })));
    expect((await post("/api/wallet/un-toque", fan, { amount_cents: 300000, llave: "perdida-00001" })).status).toBe(502);
    // El pago lleva la llave del intento: es la misma de su reserva.
    const intento = ll[0].cuerpo.get("metadata[intento]");
    expect(intento).toBe(`untoque:${fan}:perdida-00001`);
    expect(await reservas(fan)).toBe(1);
    const evento = { type: "payment_intent.succeeded", data: { object: { id: "pi_b11", status: "succeeded", currency: "mxn", amount: 300000, amount_received: 300000, metadata: { kind: "un_toque", user_id: fan, intento } } } };
    expect((await webhook(evento)).status).toBe(200);
    expect((await fila(fan)).balance_cents).toBe(300000);
    expect(await reservas(fan)).toBe(0);
    // Quedaban $2,000 del tope: caben (con la reserva viva habrían sido $6,000 contados).
    modo = "cobra";
    expect((await post("/api/wallet/un-toque", fan, { amount_cents: 200000, llave: "perdida-00002" })).status).toBe(200);
  });
});

async function webhook(evento: unknown) {
  const payload = JSON.stringify(evento);
  return app.request("/webhook/stripe", { method: "POST", headers: { "stripe-signature": await firmar(payload) }, body: payload }, env);
}
const libro = async (uid: string) => (await env.DB.prepare("SELECT type, amount_cents FROM ledger WHERE user_id = ? ORDER BY rowid").bind(uid).all<{ type: string; amount_cents: number }>()).results;
/** Una persona con una recarga de un toque ya abonada (pi) y lo que le queda. */
async function conRecarga(pi: string, cents: number, queda: number, ganado = 0) {
  const uid = await createUser({ balanceCents: queda, creatorBalanceCents: ganado });
  await env.DB.prepare("INSERT INTO ledger (id, user_id, amount_cents, type, ref_id, idem_key) VALUES (?, ?, ?, 'recarga', ?, ?)").bind(`ldg_${pi}`, uid, cents, pi, `recarga:${pi}`).run();
  return uid;
}

describe("contracargos y reembolsos (webhook)", () => {
  it("reembolsos parciales acumulados: se descuenta solo la diferencia, una vez por aviso", async () => {
    const fan = await conRecarga("pi_reemb1", 10000, 10000);
    let reembolsado = 3000;
    stripeFalso((l) => (l.ruta.startsWith("/payment_intents/pi_reemb1") ? resp({ id: "pi_reemb1", metadata: { kind: "un_toque", user_id: fan }, latest_charge: { id: "ch_r1", amount: 10000, amount_refunded: reembolsado } }) : resp({ data: [] })));
    const evento = () => ({ type: "charge.refunded", data: { object: { id: "ch_r1", payment_intent: "pi_reemb1", amount_refunded: reembolsado } } });
    // El mismo aviso tres veces (dos de ellas juntas): un solo descuento.
    const rs = await Promise.all([webhook(evento()), webhook(evento())]);
    expect(rs.map((r) => r.status)).toEqual([200, 200]);
    expect((await webhook(evento())).status).toBe(200);
    expect((await fila(fan)).balance_cents).toBe(7000);
    // Otro parcial: el acumulado sube a 5,000 y se descuentan solo 2,000 más.
    reembolsado = 5000;
    expect((await webhook(evento())).status).toBe(200);
    expect((await webhook(evento())).status).toBe(200);
    expect((await fila(fan)).balance_cents).toBe(5000);
    expect((await libro(fan)).filter((x) => x.type === "reembolso_recarga").map((x) => x.amount_cents)).toEqual([-3000, -2000]);
    // Un aviso viejo (acumulado menor) que llega tarde no regresa nada.
    const viejo = { type: "charge.refunded", data: { object: { id: "ch_r1", payment_intent: "pi_reemb1", amount_refunded: 3000 } } };
    await webhook(viejo);
    expect((await fila(fan)).balance_cents).toBe(5000);
  });

  it("disputa: descuenta solo lo recargado que quede, nunca negativo ni lo ganado; apaga un toque; si se gana, regresa", async () => {
    // Recargó $100, ya gastó $80 y además ganó $50 como creador.
    const fan = await conRecarga("pi_disp1", 10000, 2000, 5000);
    await tarjetaGuardada(fan);
    const ll = stripeFalso((l) => (l.ruta.startsWith("/payment_intents/pi_disp1") ? resp({ id: "pi_disp1", metadata: { kind: "un_toque", user_id: fan }, latest_charge: { id: "ch_d1", amount: 10000, amount_refunded: 0 } }) : resp({ data: [] })));
    const creada = { type: "charge.dispute.created", data: { object: { id: "dp_1", charge: "ch_d1", payment_intent: "pi_disp1", amount: 10000, status: "needs_response" } } };
    const rs = await Promise.all([webhook(creada), webhook(creada)]);
    expect(rs.map((r) => r.status)).toEqual([200, 200]);
    await webhook(creada);
    const f = await fila(fan);
    expect(f.balance_cents).toBe(0);
    expect(f.creator_balance_cents).toBe(5000);
    const c = await env.DB.prepare("SELECT descontado_cents AS d, falta_cents AS f, (SELECT estado FROM disputas WHERE id = 'dp_1') AS e FROM contracargos WHERE pago = 'pi_disp1'").first();
    expect(c).toEqual({ d: 2000, f: 8000, e: "abierta" });
    expect((await libro(fan)).filter((x) => x.type === "contracargo").map((x) => x.amount_cents)).toEqual([-2000]);
    // El cobro de un toque queda apagado para esa cuenta (paga por Checkout).
    const antes = ll.length;
    const r = await post("/api/wallet/un-toque", fan, { amount_cents: 5000, llave: "apagado-0001" });
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: "un_toque_apagado" });
    expect(ll.length).toBe(antes);
    const me = (await (await app.request("/api/wallet/me", { headers: { Cookie: await cookieFor(fan) } }, env)).json()) as { tarjeta: unknown; un_toque_apagado: boolean };
    expect(me).toMatchObject({ tarjeta: null, un_toque_apagado: true });
    // Recarga después de la disputa: lo nuevo no se toca por el aviso repetido.
    await env.DB.prepare("UPDATE users SET balance_cents = balance_cents + 4000 WHERE id = ?").bind(fan).run();
    await webhook(creada);
    expect((await fila(fan)).balance_cents).toBe(4000);
    // La disputa se gana: regresa lo descontado (y nada más), una sola vez.
    const ganada = { type: "charge.dispute.closed", data: { object: { id: "dp_1", charge: "ch_d1", payment_intent: "pi_disp1", amount: 10000, status: "won" } } };
    await Promise.all([webhook(ganada), webhook(ganada)]);
    await webhook(ganada);
    expect((await fila(fan)).balance_cents).toBe(6000);
    expect((await fila(fan)).creator_balance_cents).toBe(5000);
    expect(await env.DB.prepare("SELECT descontado_cents AS d, falta_cents AS f, (SELECT estado FROM disputas WHERE id = 'dp_1') AS e FROM contracargos WHERE pago = 'pi_disp1'").first()).toEqual({ d: 0, f: 0, e: "ganada" });
    expect((await libro(fan)).filter((x) => x.type === "contracargo_devuelto").map((x) => x.amount_cents)).toEqual([2000]);
    // Un «creada» que llega después del cierre no vuelve a descontar.
    await webhook(creada);
    expect((await fila(fan)).balance_cents).toBe(6000);
  });

  it("disputa perdida de un pago de Checkout: se queda descontado; la llave del abono es la sesión", async () => {
    const fan = await createUser({ balanceCents: 7000 });
    await env.DB.prepare("INSERT INTO ledger (id, user_id, amount_cents, type, ref_id, idem_key) VALUES ('ldg_cs_disp', ?, 7000, 'recarga', 'cs_test_disp', 'recarga:cs_test_disp')").bind(fan).run();
    stripeFalso((l) => {
      if (l.ruta.startsWith("/payment_intents/pi_csdisp")) return resp({ id: "pi_csdisp", metadata: { kind: "recarga_checkout", user_id: fan }, latest_charge: { id: "ch_cs", amount: 7000, amount_refunded: 0 } });
      if (l.ruta.startsWith("/checkout/sessions?") && l.ruta.includes("payment_intent=pi_csdisp")) return resp({ data: [{ id: "cs_test_disp" }] });
      if (l.ruta === "/charges/ch_cs") return resp({ id: "ch_cs", payment_intent: "pi_csdisp", amount: 7000, amount_refunded: 0 });
      return resp({ data: [] });
    });
    // Sin payment_intent en el aviso: se saca del cargo.
    await webhook({ type: "charge.dispute.created", data: { object: { id: "dp_cs", charge: "ch_cs", payment_intent: null, amount: 7000, status: "needs_response" } } });
    expect((await fila(fan)).balance_cents).toBe(0);
    await webhook({ type: "charge.dispute.closed", data: { object: { id: "dp_cs", charge: "ch_cs", payment_intent: "pi_csdisp", amount: 7000, status: "lost" } } });
    expect((await fila(fan)).balance_cents).toBe(0);
    expect(await env.DB.prepare("SELECT recarga_ref AS r, descontado_cents AS d, (SELECT estado FROM disputas WHERE id = 'dp_cs') AS e FROM contracargos WHERE pago = 'pi_csdisp'").first()).toEqual({ r: "cs_test_disp", d: 7000, e: "perdida" });
  });

  it("un pago que no es de veme.la se ignora; si Stripe no contesta, 500 para que reintente (y no se mueve nada)", async () => {
    const fan = await conRecarga("pi_caido1", 5000, 5000);
    let caido = false;
    stripeFalso((l) => {
      if (caido) return resp({ error: { message: "boom" } }, 500);
      if (l.ruta.startsWith("/payment_intents/pi_ajeno")) return resp({ id: "pi_ajeno", metadata: { kind: "otra_cosa" }, latest_charge: { id: "ch_a", amount: 9900, amount_refunded: 9900 } });
      return resp({ data: [] });
    });
    expect((await webhook({ type: "charge.refunded", data: { object: { id: "ch_a", payment_intent: "pi_ajeno", amount_refunded: 9900 } } })).status).toBe(200);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM contracargos WHERE pago = 'pi_ajeno'").first<{ n: number }>())!.n).toBe(0);
    caido = true;
    expect((await webhook({ type: "charge.refunded", data: { object: { id: "ch_c", payment_intent: "pi_caido1", amount_refunded: 5000 } } })).status).toBe(500);
    expect((await fila(fan)).balance_cents).toBe(5000);
  });
});

describe("contracargos y reembolsos: lo que cerró la segunda revisión", () => {
  const E = env as unknown as Env;

  it("B01 (un toque): el reembolso llega ANTES que el abono; al abonar se descuenta en seguida", async () => {
    const fan = await createUser();
    stripeFalso((l) => (l.ruta.startsWith("/payment_intents/pi_antes1") ? resp({ id: "pi_antes1", metadata: { kind: "un_toque", user_id: fan }, latest_charge: { id: "ch_antes1", amount: 5000, amount_refunded: 5000 } }) : resp({ data: [] })));
    expect((await webhook({ type: "charge.refunded", data: { object: { id: "ch_antes1", payment_intent: "pi_antes1", amount_refunded: 5000 } } })).status).toBe(200);
    expect((await fila(fan)).balance_cents).toBe(0); // todavía no hay nada que descontar
    // Ahora llega el abono (webhook del pago): entra y se descuenta en el mismo momento.
    const pagado = { type: "payment_intent.succeeded", data: { object: { id: "pi_antes1", status: "succeeded", currency: "mxn", amount: 5000, amount_received: 5000, metadata: { kind: "un_toque", user_id: fan } } } };
    expect((await webhook(pagado)).status).toBe(200);
    expect((await fila(fan)).balance_cents).toBe(0);
    expect((await libro(fan)).map((x) => [x.type, x.amount_cents])).toEqual([["recarga", 5000], ["reembolso_recarga", -5000]]);
    // Repetir el abono no mueve nada.
    await webhook(pagado);
    expect((await fila(fan)).balance_cents).toBe(0);
  });

  it("B01 (Checkout): con una disputa ya registrada de ese pago, el abono de la sesión se descuenta en seguida", async () => {
    const fan = await createUser();
    await env.DB.prepare("INSERT INTO contracargos (pago, user_id) VALUES ('pi_cs_antes', ?)").bind(fan).run();
    await env.DB.prepare("INSERT INTO disputas (id, pago, user_id, estado, cents) VALUES ('dp_cs_antes', 'pi_cs_antes', ?, 'abierta', 7000)").bind(fan).run();
    stripeFalso(() => resp({ data: [] }));
    const sesion = { ...sesionPagada("cs_test_antes", fan, 7000), payment_intent: { id: "pi_cs_antes", payment_method: null } } as unknown as SesionCheckout;
    expect((await acreditarCheckout(E, sesion)).acreditado).toBe(true);
    expect((await fila(fan)).balance_cents).toBe(0);
    expect(await env.DB.prepare("SELECT recarga_ref AS r, descontado_cents AS d FROM contracargos WHERE pago = 'pi_cs_antes'").first()).toEqual({ r: "cs_test_antes", d: 7000 });
  });

  it("B04: un reembolso que falla regresa lo descontado; un aviso viejo que llega tarde no gana sobre lo leído de Stripe", async () => {
    const fan = await conRecarga("pi_falla1", 10000, 10000);
    let reembolsado = 5000;
    stripeFalso((l) => (l.ruta.startsWith("/payment_intents/pi_falla1") ? resp({ id: "pi_falla1", metadata: { kind: "un_toque", user_id: fan }, latest_charge: { id: "ch_f1", amount: 10000, amount_refunded: reembolsado } }) : resp({ data: [] })));
    await webhook({ type: "charge.refunded", data: { object: { id: "ch_f1", payment_intent: "pi_falla1", amount_refunded: 5000 } } });
    expect((await fila(fan)).balance_cents).toBe(5000);
    // El reembolso falla: Stripe ya dice 0 en el cargo.
    reembolsado = 0;
    const fallo = { type: "refund.failed", data: { object: { id: "re_f1", payment_intent: "pi_falla1", status: "failed", amount: 5000 } } };
    await Promise.all([webhook(fallo), webhook(fallo)]);
    expect((await fila(fan)).balance_cents).toBe(10000);
    expect((await libro(fan)).filter((x) => x.type === "contracargo_devuelto").map((x) => x.amount_cents)).toEqual([5000]);
    // El «charge.refunded» viejo (dice 5,000) llega tarde: manda lo que Stripe dice hoy.
    await webhook({ type: "charge.refunded", data: { object: { id: "ch_f1", payment_intent: "pi_falla1", amount_refunded: 5000 } } });
    expect((await fila(fan)).balance_cents).toBe(10000);
    // Y una lectura de Stripe más vieja que la guardada tampoco la pisa.
    await aplicarContracargo(E, { pago: "pi_falla1", userId: fan, recargaRef: "pi_falla1", cobradoCents: 10000, reembolsadoCents: 5000, leidoMs: Date.now() - 60_000 });
    expect((await fila(fan)).balance_cents).toBe(10000);
    // Una lectura nueva sí manda.
    await aplicarContracargo(E, { pago: "pi_falla1", userId: fan, recargaRef: "pi_falla1", cobradoCents: 10000, reembolsadoCents: 2000, leidoMs: Date.now() + 1000 });
    expect((await fila(fan)).balance_cents).toBe(8000);
  });

  it("B08: dos disputas sobre el mismo pago se suman; ganar una no regresa lo de la otra", async () => {
    const fan = await conRecarga("pi_dos1", 10000, 10000);
    stripeFalso((l) => (l.ruta.startsWith("/payment_intents/pi_dos1") ? resp({ id: "pi_dos1", metadata: { kind: "un_toque", user_id: fan }, latest_charge: { id: "ch_dos", amount: 10000, amount_refunded: 0 } }) : resp({ data: [] })));
    const d = (id: string, cents: number, status: string) => ({ type: status === "needs_response" ? "charge.dispute.created" : "charge.dispute.closed", data: { object: { id, charge: "ch_dos", payment_intent: "pi_dos1", amount: cents, status } } });
    await webhook(d("dp_a", 3000, "needs_response"));
    await webhook(d("dp_a", 3000, "lost"));
    expect((await fila(fan)).balance_cents).toBe(7000);
    // Otra disputa, distinta, sobre el mismo cargo: se suma (antes pisaba a la primera).
    await webhook(d("dp_b", 2000, "needs_response"));
    expect((await fila(fan)).balance_cents).toBe(5000);
    // Se gana la segunda: regresan solo sus $20; lo perdido en la primera se queda.
    await webhook(d("dp_b", 2000, "won"));
    await webhook(d("dp_b", 2000, "won"));
    expect((await fila(fan)).balance_cents).toBe(7000);
    // Un aviso viejo de la primera («abierta») que llega tarde no la reabre ni cambia nada.
    await webhook(d("dp_a", 3000, "needs_response"));
    expect((await fila(fan)).balance_cents).toBe(7000);
    expect((await env.DB.prepare("SELECT id, estado FROM disputas WHERE pago = 'pi_dos1' ORDER BY id").all()).results).toEqual([{ id: "dp_a", estado: "perdida" }, { id: "dp_b", estado: "ganada" }]);
  });
});

describe("retiro: lo que cerró la segunda revisión", () => {
  async function creador(cents: number) {
    const uid = await createUser({ creatorBalanceCents: cents });
    await connectUser(uid);
    return uid;
  }

  it("B02: tras un intento sin respuesta, un 401 en la repetición no regresa el dinero: queda en revisión", async () => {
    const uid = await creador(40000);
    let n = 0;
    stripeFalso((l) => {
      if (l.ruta === "/transfers" && l.metodo === "POST") return ++n === 1 ? Promise.reject(new Error("se cortó la red")) : resp({ error: { type: "invalid_request_error", message: "Invalid API Key" } }, 401);
      return resp({ data: [] }); // la lista por grupo, vacía: tampoco prueba nada
    });
    const r = await post("/api/wallet/retiro", uid);
    expect(r.status).toBe(202);
    expect(await r.json()).toMatchObject({ error: "retiro_en_revision" });
    expect((await fila(uid)).creator_balance_cents).toBe(0);
    expect(await retirosDe(uid)).toMatchObject([{ estado: "pendiente" }]);
    // B13: lo pendiente no cuenta como retirado; va aparte.
    const me = (await (await app.request("/api/wallet/me", { headers: { Cookie: await cookieFor(uid) } }, env)).json()) as { total_retirado_cents: number; retiro_en_revision_cents: number };
    expect(me.total_retirado_cents).toBe(0);
    expect(me.retiro_en_revision_cents).toBe(40000);
  });

  it("B02: tras un intento sin respuesta, un rechazo evaluado (400) más la lista vacía sí lo regresa; si la transferencia aparece, salió", async () => {
    const uid = await creador(40000);
    let n = 0, hay = false;
    stripeFalso((l) => {
      if (l.ruta === "/transfers" && l.metodo === "POST") return ++n % 2 === 1 ? Promise.reject(new Error("se cortó la red")) : resp({ error: { code: "balance_insufficient" } }, 400);
      if (l.ruta.startsWith("/transfers?")) return resp({ data: hay ? [{ id: "tr_si_salio" }] : [] });
      return resp({ data: [] });
    });
    const r = await post("/api/wallet/retiro", uid);
    expect(r.status).toBe(502);
    expect(await r.json()).toEqual({ error: "fondos_en_camino" });
    expect((await fila(uid)).creator_balance_cents).toBe(40000);
    // Mismo caso, pero la transferencia del primer intento sí existe: no se regresa nada.
    hay = true;
    const r2 = await post("/api/wallet/retiro", uid);
    expect(r2.status).toBe(200);
    expect((await fila(uid)).creator_balance_cents).toBe(0);
    expect((await retirosDe(uid)).map((x) => x.estado)).toEqual(["devuelto", "enviado"]);
    const me = (await (await app.request("/api/wallet/me", { headers: { Cookie: await cookieFor(uid) } }, env)).json()) as { total_retirado_cents: number; retiro_en_revision_cents: number };
    expect(me).toMatchObject({ total_retirado_cents: 40000, retiro_en_revision_cents: 0 });
  });

  it("un «no» al PRIMER intento (aunque sea 401) sí regresa el dinero, como siempre", async () => {
    const uid = await creador(40000);
    stripeFalso((l) => (l.ruta === "/transfers" && l.metodo === "POST" ? resp({ error: { type: "invalid_request_error" } }, 401) : resp({ data: [] })));
    expect((await post("/api/wallet/retiro", uid)).status).toBe(502);
    expect((await fila(uid)).creator_balance_cents).toBe(40000);
    expect(await retirosDe(uid)).toMatchObject([{ estado: "devuelto" }]);
  });
});
