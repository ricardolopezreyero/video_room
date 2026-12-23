// RLR · Pagar: Checkout que regresa a la sala, tarjeta guardada, un toque,
// webhook y retiro. Stripe va simulado (nunca sale nada a internet).
import { describe, it, expect, vi, afterEach } from "vitest";
import { env } from "cloudflare:test";
import { app } from "../src/index";
import { cookieFor, createUser, connectUser } from "./helpers";

const J = { "Content-Type": "application/json" };
async function post(path: string, uid: string, body: unknown = {}) {
  return app.request(path, { method: "POST", headers: { ...J, Cookie: await cookieFor(uid) }, body: JSON.stringify(body) }, env);
}
async function fila(uid: string) {
  return (await env.DB.prepare("SELECT balance_cents, creator_balance_cents, tarjeta, stripe_customer_id FROM users WHERE id = ?").bind(uid).first<{ balance_cents: number; creator_balance_cents: number; tarjeta: string | null; stripe_customer_id: string | null }>())!;
}
const resp = (cuerpo: unknown, status = 200) => new Response(JSON.stringify(cuerpo), { status, headers: { "Content-Type": "application/json" } });
type Llamada = { metodo: string; ruta: string; cuerpo: URLSearchParams; llave: string | null };

/** Stripe de mentiras: cada prueba dice qué contesta. */
function stripeFalso(responder: (l: Llamada) => Response | Promise<Response>) {
  const llamadas: Llamada[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== "api.stripe.com") return new Response("", { status: 204 });
    const h = new Headers(init?.headers);
    const l = { metodo: init?.method || "GET", ruta: url.pathname.replace("/v1", "") + url.search, cuerpo: new URLSearchParams(String(init?.body || "")), llave: h.get("Idempotency-Key") };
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
    expect((await post("/api/wallet/retiro", creador)).status).toBe(502);
    expect((await fila(creador)).creator_balance_cents).toBe(30000);
  });
});
