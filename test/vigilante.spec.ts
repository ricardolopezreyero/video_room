// RLR · El vigilante del dinero: qué repara solo, qué avisa y qué nunca hace
// (abonar dos veces, regresar dinero que sí salió, repetir un aviso). Stripe
// y el login van simulados: nunca sale nada a internet.
import { describe, it, expect, vi, afterEach } from "vitest";
import { env } from "cloudflare:test";
import { app } from "../src/index";
import { vigilar, resolverRetiroPendiente, pendientesDelVigilante } from "../src/lib/vigilante";
import { cobrarConAsientos, type Retiro } from "../src/lib/pagos";
import { crearOferta, salaPorSlug, resolverOfertaAtorada } from "../src/lib/compraventa";
import { newId } from "../src/lib/db";
import { cookieFor, createUser, createRoom, createLiveSession, connectUser } from "./helpers";
import type { Env } from "../src/env";

const E = env as unknown as Env;
const resp = (cuerpo: unknown, status = 200) => new Response(JSON.stringify(cuerpo), { status, headers: { "Content-Type": "application/json" } });
type Llamada = { metodo: string; ruta: string; cuerpo: URLSearchParams; llave: string | null };
type Responder = (l: Llamada) => Response | Promise<Response> | undefined;

/** Stripe y el login de mentiras. Por omisión todo está en orden y vacío;
 *  cada prueba contesta solo lo suyo (devolver undefined = lo de omisión). */
function mundo(responder: Responder = () => undefined, opciones: { jwks?: () => Response | Promise<Response> } = {}) {
  const llamadas: Llamada[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname === "login.capitaltorreon.com") return opciones.jwks ? opciones.jwks() : resp({ keys: [{ kid: "k1", kty: "EC" }] });
    if (url.hostname !== "api.stripe.com") return new Response("", { status: 204 });
    const h = new Headers(init?.headers);
    const l = { metodo: init?.method || "GET", ruta: url.pathname.replace("/v1", "") + decodeURIComponent(url.search), cuerpo: new URLSearchParams(String(init?.body || "")), llave: h.get("Idempotency-Key") };
    llamadas.push(l);
    const r = await responder(l);
    if (r) return r;
    if (l.ruta.startsWith("/balance")) return resp({ available: [{ currency: "mxn", amount: 900_000_000 }], pending: [{ currency: "mxn", amount: 0 }] });
    return resp({ data: [], has_more: false });
  });
  return llamadas;
}
afterEach(() => vi.restoreAllMocks());

const saldos = (uid: string) => E.DB.prepare("SELECT balance_cents AS b, creator_balance_cents AS g FROM users WHERE id = ?").bind(uid).first<{ b: number; g: number }>();
const apuntes = async (uid: string, tipo: string) => (await E.DB.prepare("SELECT amount_cents FROM ledger WHERE user_id = ? AND type = ? ORDER BY rowid").bind(uid, tipo).all<{ amount_cents: number }>()).results.map((r) => r.amount_cents);
const retiroDe = (uid: string) => E.DB.prepare("SELECT * FROM retiros WHERE user_id = ? ORDER BY creado DESC, rowid DESC LIMIT 1").bind(uid).first<Retiro>();
const con = (lista: string[], trozo: string) => lista.filter((a) => a.includes(trozo));
/** Un saldo que entra por el libro, como en la vida real (así el libro cuadra). */
async function persona(recargado = 0, ganado = 0): Promise<string> {
  const uid = await createUser({ balanceCents: recargado, creatorBalanceCents: ganado });
  if (recargado) await E.DB.prepare("INSERT INTO ledger (id, user_id, amount_cents, type, idem_key) VALUES (?, ?, ?, 'recarga', ?)").bind(newId("ldg"), uid, recargado, newId("k")).run();
  if (ganado) await E.DB.prepare("INSERT INTO ledger (id, user_id, amount_cents, type, idem_key) VALUES (?, ?, ?, 'propina_recibida', ?)").bind(newId("ldg"), uid, ganado, newId("k")).run();
  return uid;
}
/** Un retiro que quedó pendiente: Stripe no contestó a la petición. `haceSeg` lo envejece. */
async function retiroPendiente(cents: number, haceSeg: number): Promise<{ uid: string; r: Retiro }> {
  const uid = await persona(0, cents);
  await connectUser(uid);
  mundo((l) => (l.ruta === "/transfers" && l.metodo === "POST" ? Promise.reject(new Error("se cortó la red")) : undefined));
  const res = await app.request("/api/wallet/retiro", { method: "POST", headers: { Cookie: await cookieFor(uid) } }, env);
  expect(res.status).toBe(202);
  vi.restoreAllMocks();
  await E.DB.prepare("UPDATE retiros SET creado = unixepoch() - ?, revisado = unixepoch() - ? WHERE user_id = ?").bind(haceSeg, Math.min(haceSeg, 700), uid).run();
  return { uid, r: (await retiroDe(uid))! };
}

describe("vigilar: una vuelta", () => {
  it("con todo en orden no avisa ni repara nada", async () => {
    await persona(5000, 3000);
    mundo();
    expect(await vigilar(E)).toEqual({ ok: true, avisos: [], reparado: [] });
  });

  it("cada comprobación va aislada: si una truena se vuelve un aviso y las demás siguen", async () => {
    const fan = await persona();
    mundo((l) => {
      if (l.ruta.startsWith("/balance")) return resp({ error: { message: "boom" } }, 500);
      if (l.ruta.startsWith("/disputes")) return Promise.reject(new Error("se cortó la red"));
      if (l.ruta.startsWith("/payment_intents?")) return resp({ data: [{ id: "pi_aislado1", status: "succeeded", currency: "mxn", amount: 5000, amount_received: 5000, created: Math.floor(Date.now() / 1000) - 60, metadata: { kind: "un_toque", user_id: fan }, latest_charge: "ch_x" }], has_more: false });
      return undefined;
    }, { jwks: () => resp({ nada: true }, 503) });
    const v = await vigilar(E);
    expect(v.ok).toBe(false);
    expect(con(v.avisos, "Stripe contra lo que se debe: no se pudo revisar").length).toBe(1);
    expect(con(v.avisos, "Contracargos y reembolsos: no se pudo revisar").length).toBe(1);
    expect(con(v.avisos, "El login de la casa no entrega sus llaves").length).toBe(1);
    // Lo demás sí corrió: la recarga perdida quedó abonada.
    expect(con(v.reparado, "pi_aislado1").length).toBe(1);
    expect((await saldos(fan))!.b).toBe(5000);
    // Ningún aviso lleva correos ni nombres, solo ids.
    expect(v.avisos.join(" ")).not.toMatch(/@/);
  });
});

describe("vigilar: el libro contra los saldos", () => {
  it("avisa de la cuenta que no cuadra, no la corrige y no repite el aviso todos los días", async () => {
    const bien = await persona(4000, 0);
    const mal = await persona(4000, 0);
    await E.DB.prepare("UPDATE users SET balance_cents = balance_cents + 1500 WHERE id = ?").bind(mal).run();
    mundo();
    const v = await vigilar(E);
    const avisos = con(v.avisos, "El libro no cuadra");
    expect(avisos.length).toBe(1);
    expect(avisos[0]).toContain(mal);
    expect(avisos[0]).toContain("$15.00");
    expect(avisos[0]).not.toContain(bien);
    expect((await saldos(mal))!.b).toBe(5500); // no se corrigió
    // Otra vuelta con la misma diferencia: ya se avisó.
    expect(con((await vigilar(E)).avisos, mal)).toEqual([]);
    // Si la diferencia cambia, se vuelve a avisar.
    await E.DB.prepare("UPDATE users SET balance_cents = balance_cents + 500 WHERE id = ?").bind(mal).run();
    await E.DB.prepare("INSERT INTO ledger (id, user_id, amount_cents, type, idem_key) VALUES (?, ?, 0, 'recarga', ?)").bind(newId("ldg"), mal, newId("k")).run();
    const otra = con((await vigilar(E)).avisos, mal);
    expect(otra.length).toBe(1);
    expect(otra[0]).toContain("$20.00");
  });
});

describe("vigilar: cobros sin abono o sin registro", () => {
  it("abona al creador lo que faltaba con la llave de siempre (una sola vez) y avisa del cobro sin pase", async () => {
    const owner = await persona();
    const room = await createRoom(owner);
    const sess = await createLiveSession(room.id);
    const fan = await persona(10000);
    // Una propina cobrada y registrada, sin el abono al creador.
    const tip = newId("tip");
    await cobrarConAsientos(E.DB, { userId: fan, amountCents: 3000, type: "propina_enviada", refId: tip, idemKey: `propina_env:${tip}` });
    await E.DB.prepare("INSERT INTO tips (id, session_id, from_user, to_user, amount_cents, message, kind) VALUES (?, ?, ?, ?, 3000, '', 'tip')").bind(tip, sess, fan, owner).run();
    // Una entrada cobrada con su pase, sin el abono.
    const pase = newId("pass");
    await cobrarConAsientos(E.DB, { userId: fan, amountCents: 2000, type: "entrada", refId: pase, idemKey: `entrada:${pase}` });
    await E.DB.prepare("INSERT INTO passes (id, session_id, user_id, expires_at, device_id, amount_cents, creator_cents) VALUES (?, ?, ?, unixepoch() + 3600, 'web', 2000, 1600)").bind(pase, sess, fan).run();
    // Una entrada cobrada sin pase (lo comprado no quedó).
    const fantasma = newId("pass");
    await cobrarConAsientos(E.DB, { userId: fan, amountCents: 2000, type: "entrada", refId: fantasma, idemKey: `entrada:${fantasma}` });
    mundo();
    const v = await vigilar(E);
    expect(con(v.reparado, tip).length).toBe(1);
    expect(con(v.reparado, pase).length).toBe(1);
    expect(con(v.avisos, fantasma).length).toBe(1);
    expect(await saldos(owner)).toEqual({ b: 0, g: 3000 + 1600 });
    expect(await apuntes(owner, "propina_recibida")).toEqual([3000]);
    expect(await apuntes(owner, "ganancia_entrada")).toEqual([1600]);
    // Otra vuelta: nada se abona dos veces.
    const v2 = await vigilar(E);
    expect(con(v2.reparado, tip).concat(con(v2.reparado, pase))).toEqual([]);
    expect(await saldos(owner)).toEqual({ b: 0, g: 4600 });
    // El saldo de quien pagó no se tocó.
    expect(await saldos(fan)).toEqual({ b: 3000, g: 0 });
  });

  it("si la sala cambió de dueño después del cobro, no adivina a quién abonar: avisa", async () => {
    const owner = await persona(), nuevo = await persona();
    const room = await createRoom(owner);
    const sess = await createLiveSession(room.id);
    const fan = await persona(5000);
    const pase = newId("pass");
    await cobrarConAsientos(E.DB, { userId: fan, amountCents: 2000, type: "entrada", refId: pase, idemKey: `entrada:${pase}` });
    await E.DB.prepare("INSERT INTO passes (id, session_id, user_id, expires_at, device_id, amount_cents, creator_cents) VALUES (?, ?, ?, unixepoch() + 3600, 'web', 2000, 1600)").bind(pase, sess, fan).run();
    await E.DB.prepare("INSERT INTO traspasos (id, codigo, room_id, de_user, para_email, para_user, tipo, estado, vence, resuelto) VALUES (?, ?, ?, ?, 'x@test.local', ?, 'traspaso', 'hecho', unixepoch() + 9, unixepoch() + 5)").bind(newId("trp"), newId("c"), room.id, owner, nuevo).run();
    await E.DB.prepare("UPDATE rooms SET owner_id = ? WHERE id = ?").bind(nuevo, room.id).run();
    mundo();
    const v = await vigilar(E);
    expect(con(v.avisos, pase).length).toBe(1);
    expect((await saldos(nuevo))!.g).toBe(0);
    expect((await saldos(owner))!.g).toBe(0);
  });
});

describe("vigilar: pagos de Stripe sin su recarga", () => {
  it("abona la sesión de Checkout cuyo webhook se perdió, una sola vez, y nunca también como pago", async () => {
    const fan = await persona();
    const ahora = Math.floor(Date.now() / 1000);
    const sesion = { id: "cs_test_vigilante0001", payment_status: "paid", amount_total: 12000, currency: "mxn", customer: "cus_1", created: ahora - 3600, metadata: { user_id: fan, kind: "recarga", amount_cents: "12000" }, payment_intent: "pi_de_checkout1" };
    const ll = mundo((l) => {
      if (l.ruta.startsWith("/checkout/sessions/cs_test_vigilante0001")) return resp({ ...sesion, payment_intent: { id: "pi_de_checkout1", payment_method: { id: "pm_v", card: { brand: "visa", last4: "4242", exp_month: 1, exp_year: 2030 } } } });
      if (l.ruta.startsWith("/checkout/sessions?")) return resp({ data: [sesion, { ...sesion, id: "cs_test_sinpagar00001", payment_status: "unpaid" }], has_more: false });
      // El pago que hay detrás del Checkout también sale en la lista de pagos.
      if (l.ruta.startsWith("/payment_intents?")) return resp({ data: [{ id: "pi_de_checkout1", status: "succeeded", currency: "mxn", amount: 12000, amount_received: 12000, created: ahora - 3600, metadata: { kind: "recarga_checkout", user_id: fan }, latest_charge: "ch_1" }], has_more: false });
      return undefined;
    });
    const v = await vigilar(E);
    expect(con(v.reparado, "cs_test_vigilante0001").length).toBe(1);
    expect(con(v.reparado, "pi_de_checkout1")).toEqual([]);
    expect((await saldos(fan))!.b).toBe(12000);
    // La lista pide solo las últimas 72 horas.
    const lista = ll.find((l) => l.ruta.startsWith("/checkout/sessions?"))!;
    expect(Number(new URLSearchParams(lista.ruta.split("?")[1]).get("created[gte]"))).toBeGreaterThanOrEqual(ahora - 72 * 3600 - 5);
    // Otra vuelta, y el webhook que por fin llega: sigue siendo un solo abono.
    await vigilar(E);
    expect((await saldos(fan))!.b).toBe(12000);
    expect(await apuntes(fan, "recarga")).toEqual([12000]);
    const idem = await E.DB.prepare("SELECT idem_key FROM ledger WHERE user_id = ? AND type = 'recarga'").bind(fan).first<{ idem_key: string }>();
    expect(idem?.idem_key).toBe("recarga:cs_test_vigilante0001");
  });

  it("abona el cobro de un toque cuya respuesta y webhook se perdieron, con la llave del pago", async () => {
    const fan = await persona();
    const ahora = Math.floor(Date.now() / 1000);
    mundo((l) => (l.ruta.startsWith("/payment_intents?") ? resp({ data: [
      { id: "pi_untoque_perdido", status: "succeeded", currency: "mxn", amount: 8000, amount_received: 8000, created: ahora - 600, metadata: { kind: "un_toque", user_id: fan }, latest_charge: "ch_2" },
      { id: "pi_untoque_fallido", status: "requires_payment_method", currency: "mxn", amount: 8000, amount_received: 0, created: ahora - 500, metadata: { kind: "un_toque", user_id: fan }, latest_charge: null },
      { id: "pi_de_otra_cosa", status: "succeeded", currency: "mxn", amount: 99900, amount_received: 99900, created: ahora - 400, metadata: {}, latest_charge: "ch_3" },
    ], has_more: false }) : undefined));
    const [a, b] = await Promise.all([vigilar(E), vigilar(E)]); // dos vueltas a la vez
    expect(con(a.reparado, "pi_untoque_perdido").length + con(b.reparado, "pi_untoque_perdido").length).toBe(1);
    expect((await saldos(fan))!.b).toBe(8000);
    const idem = await E.DB.prepare("SELECT idem_key FROM ledger WHERE user_id = ? AND type = 'recarga'").bind(fan).all<{ idem_key: string }>();
    expect(idem.results.map((r) => r.idem_key)).toEqual(["recarga:pi_untoque_perdido"]);
  });
});

describe("ofertas atoradas en «cobrando»", () => {
  async function ofertaCobrando(opciones: { cobrar: boolean; hace?: number }) {
    const vende = await persona(), compra = await persona(100_000, 80_000);
    const sala = await createRoom(vende, `atorada-${newId("s").slice(-10)}`);
    await E.DB.prepare("UPDATE rooms SET venta_abierta = 1, venta_precio_cents = 500000 WHERE id = ?").bind(sala.id).run();
    const o = await crearOferta(E, (await salaPorSlug(E.DB, sala.slug))!, compra, 150_000);
    // Como lo deja liquidar(): apartada y con el id de SU traspaso apuntado.
    const traspaso = newId("trp");
    await E.DB.prepare("UPDATE ofertas SET estado = 'cobrando', estado_previo = 'pendiente', cobrando_desde = unixepoch() - ?, traspaso_id = ? WHERE id = ?").bind(opciones.hace ?? 3600, traspaso, o.id).run();
    if (opciones.cobrar) {
      // El cobro como lo hace liquidar(): con el desglose apuntado en la oferta.
      const c = await cobrarConAsientos(E.DB, {
        userId: compra, amountCents: o.monto_cents, type: "compra_link", refId: o.id, idemKey: `compra_link:${o.id}`,
        despues: (ldg, parte) => [E.DB.prepare("UPDATE ofertas SET de_recarga_cents = ?, de_ganado_cents = ? WHERE id = ? AND EXISTS (SELECT 1 FROM ledger WHERE id = ?)").bind(parte.deRecarga, parte.deGanado, o.id, ldg)],
      });
      expect(c.ok).toBe(true);
    }
    const estado = async () => (await E.DB.prepare("SELECT estado FROM ofertas WHERE id = ?").bind(o.id).first<{ estado: string }>())!.estado;
    /** El traspaso de esta venta, como lo deja crearTraspaso / ejecutarTraspaso. */
    const ponerTraspaso = (est: "pendiente" | "hecho") =>
      E.DB.prepare("INSERT INTO traspasos (id, codigo, room_id, de_user, para_email, para_user, tipo, estado, vence, resuelto) VALUES (?, ?, ?, ?, 'x@test.local', ?, 'venta', ?, unixepoch() + 900, ?)")
        .bind(traspaso, newId("c"), sala.id, vende, est === "hecho" ? compra : null, est, est === "hecho" ? Math.floor(Date.now() / 1000) : null).run();
    return { vende, compra, sala, o, estado, traspaso, ponerTraspaso };
  }

  it("cobrada y la sala no pasó: el dinero regresa, cada peso a donde estaba, una sola vez", async () => {
    const { vende, compra, o, estado } = await ofertaCobrando({ cobrar: true });
    expect(await saldos(compra)).toEqual({ b: 0, g: 30_000 });
    mundo();
    const [a, b] = await Promise.all([vigilar(E), vigilar(E)]);
    expect(con(a.reparado, o.id).length + con(b.reparado, o.id).length).toBe(1);
    expect(await estado()).toBe("cancelada");
    expect(await saldos(compra)).toEqual({ b: 100_000, g: 80_000 });
    expect(await saldos(vende)).toEqual({ b: 0, g: 0 });
    await vigilar(E);
    expect(await saldos(compra)).toEqual({ b: 100_000, g: 80_000 });
  });

  it("cobrada y la sala sí pasó: se le paga a quien vendió y queda pagada, una sola vez", async () => {
    const { vende, compra, sala, o, estado, ponerTraspaso } = await ofertaCobrando({ cobrar: true });
    // La sala ya cambió de dueño por esta venta; se cayó antes de pagar.
    await ponerTraspaso("hecho");
    await E.DB.prepare("UPDATE rooms SET owner_id = ? WHERE id = ?").bind(compra, sala.id).run();
    mundo();
    const v = await vigilar(E);
    expect(con(v.reparado, o.id).length).toBe(1);
    expect(await estado()).toBe("pagada");
    expect(await saldos(vende)).toEqual({ b: 0, g: 135_000 }); // 9 de cada 10
    expect(await saldos(compra)).toEqual({ b: 0, g: 30_000 });
    await vigilar(E);
    expect(await resolverOfertaAtorada(E, o.id)).toMatchObject({ hecho: "nada" });
    expect(await saldos(vende)).toEqual({ b: 0, g: 135_000 });
  });

  it("sin cobro vuelve a como estaba; la que se está cobrando ahora mismo no se toca; sin desglose se avisa", async () => {
    const libre = await ofertaCobrando({ cobrar: false });
    const enCurso = await ofertaCobrando({ cobrar: true, hace: 5 });
    const vieja = await ofertaCobrando({ cobrar: true });
    await E.DB.prepare("UPDATE ofertas SET de_recarga_cents = NULL, de_ganado_cents = NULL WHERE id = ?").bind(vieja.o.id).run();
    mundo();
    const v = await vigilar(E);
    expect(await libre.estado()).toBe("pendiente");
    expect(await saldos(libre.compra)).toEqual({ b: 100_000, g: 80_000 });
    expect(await enCurso.estado()).toBe("cobrando");
    expect(await saldos(enCurso.compra)).toEqual({ b: 0, g: 30_000 });
    expect(await vieja.estado()).toBe("cobrando");
    expect(con(v.avisos, vieja.o.id).length).toBe(1);
    expect(con(v.avisos, enCurso.o.id)).toEqual([]);
    await E.DB.prepare("UPDATE ofertas SET estado = 'cancelada' WHERE id = ?").bind(vieja.o.id).run(); // no estorba a las demás pruebas
  });

  it("B03: la sala pasó por esta venta y quien compró ya se la dio a alguien más: se le paga a quien vendió (no se regresa)", async () => {
    const { vende, compra, sala, o, estado, ponerTraspaso } = await ofertaCobrando({ cobrar: true });
    await ponerTraspaso("hecho");
    // Antes de la vuelta del vigilante, quien compró traspasó la sala a un tercero.
    const tercero = await persona();
    await E.DB.prepare("UPDATE rooms SET owner_id = ? WHERE id = ?").bind(tercero, sala.id).run();
    mundo();
    const v = await vigilar(E);
    expect(con(v.reparado, o.id).length).toBe(1);
    expect(await estado()).toBe("pagada");
    expect(await saldos(vende)).toEqual({ b: 0, g: 135_000 });
    expect(await saldos(compra)).toEqual({ b: 0, g: 30_000 }); // nada regresó
  });

  it("B03: la sala es de quien compró pero NO por esta venta (su traspaso no se hizo): el dinero regresa y no se paga", async () => {
    const { vende, compra, sala, o, estado, ponerTraspaso, traspaso } = await ofertaCobrando({ cobrar: true });
    await ponerTraspaso("pendiente");
    await E.DB.prepare("UPDATE rooms SET owner_id = ? WHERE id = ?").bind(compra, sala.id).run(); // le llegó por otra vía
    mundo();
    await vigilar(E);
    expect(await estado()).toBe("cancelada");
    expect(await saldos(compra)).toEqual({ b: 100_000, g: 80_000 });
    expect(await saldos(vende)).toEqual({ b: 0, g: 0 });
    expect((await E.DB.prepare("SELECT estado FROM traspasos WHERE id = ?").bind(traspaso).first<{ estado: string }>())!.estado).toBe("cancelado");
  });

  it("B09: al regresar una oferta solo se cancela SU traspaso, no el de otra venta de la misma sala", async () => {
    const a = await ofertaCobrando({ cobrar: true });
    await a.ponerTraspaso("pendiente");
    // Otra venta de la misma sala va en curso con su propio traspaso pendiente.
    const deOtra = newId("trp");
    await E.DB.prepare("INSERT INTO traspasos (id, codigo, room_id, de_user, para_email, tipo, estado, vence) VALUES (?, ?, ?, ?, 'otra@test.local', 'venta', 'pendiente', unixepoch() + 900)").bind(deOtra, newId("c"), a.sala.id, a.vende).run();
    mundo();
    await vigilar(E);
    expect(await a.estado()).toBe("cancelada");
    const est = async (id: string) => (await E.DB.prepare("SELECT estado FROM traspasos WHERE id = ?").bind(id).first<{ estado: string }>())!.estado;
    expect(await est(a.traspaso)).toBe("cancelado");
    expect(await est(deOtra)).toBe("pendiente");
  });

  it("sin su traspaso apuntado (oferta de antes) no se decide sola: se avisa y no se mueve dinero", async () => {
    const { compra, o, estado } = await ofertaCobrando({ cobrar: true });
    await E.DB.prepare("UPDATE ofertas SET traspaso_id = NULL WHERE id = ?").bind(o.id).run();
    mundo();
    const v = await vigilar(E);
    expect(con(v.avisos, o.id)[0]).toContain("sin_traspaso_apuntado");
    expect(await estado()).toBe("cobrando");
    expect(await saldos(compra)).toEqual({ b: 0, g: 30_000 });
    await E.DB.prepare("UPDATE ofertas SET estado = 'cancelada' WHERE id = ?").bind(o.id).run();
  });

  it("B10: 26 ofertas viejas que no se pueden resolver solas no le quitan el turno a una posterior que sí", async () => {
    const buena = await ofertaCobrando({ cobrar: true });
    await buena.ponerTraspaso("pendiente");
    // 26 más viejas (por fecha de creación) que ya se revisaron hace poco y
    // siguen sin poder decidirse: cobradas y sin su traspaso apuntado.
    const malas: string[] = [];
    for (let i = 0; i < 26; i++) {
      const id = newId("ofr");
      malas.push(id);
      await E.DB.batch([
        E.DB.prepare("INSERT INTO ofertas (id, room_id, vendedor, comprador, monto_cents, estado, creado, vence, cobrando_desde) VALUES (?, ?, ?, ?, 100000, 'cobrando', unixepoch() - 900000, unixepoch() + 900, unixepoch() - 700)").bind(id, buena.sala.id, buena.vende, buena.compra),
        E.DB.prepare("INSERT INTO ledger (id, user_id, amount_cents, type, ref_id, idem_key) VALUES (?, ?, 0, 'compra_link', ?, ?)").bind(newId("ldg"), buena.compra, id, `compra_link:${id}`),
      ]);
    }
    mundo();
    const v = await vigilar(E);
    expect(await buena.estado()).toBe("cancelada"); // tuvo su turno: llevaba más tiempo sin revisarse
    expect(con(v.avisos, "Ofertas atoradas: hay más de 25").length).toBe(1);
    await E.DB.prepare(`UPDATE ofertas SET estado = 'cancelada' WHERE id IN (${malas.map(() => "?").join(",")})`).bind(...malas).run();
  });
});

describe("retiros pendientes", () => {
  it("respuesta perdida y la transferencia sí había salido: se repite con la MISMA llave y queda enviado, sin regresar nada", async () => {
    const { uid, r } = await retiroPendiente(30000, 1200);
    const ll = mundo((l) => (l.ruta === "/transfers" && l.metodo === "POST" ? resp({ id: "tr_ya_habia_salido" }) : undefined));
    const v = await vigilar(E);
    expect(con(v.reparado, r.id).length).toBe(1);
    const envio = ll.filter((l) => l.ruta === "/transfers" && l.metodo === "POST");
    expect(envio.length).toBe(1);
    expect(envio[0].llave).toBe(r.id);
    expect(envio[0].cuerpo.get("amount")).toBe("30000");
    expect(envio[0].cuerpo.get("transfer_group")).toBe(r.id);
    expect(await retiroDe(uid)).toMatchObject({ estado: "enviado", transfer_id: "tr_ya_habia_salido" });
    expect((await saldos(uid))!.g).toBe(0);
    expect(await apuntes(uid, "retiro")).toEqual([-30000]);
    expect(await apuntes(uid, "retiro_fallido_reembolso")).toEqual([]);
    // Otra vuelta no vuelve a tocarlo.
    const antes = ll.length;
    await vigilar(E);
    expect(ll.slice(antes).filter((l) => l.ruta.startsWith("/transfers")).length).toBe(0);
  });

  it("Stripe dice que no y confirma que no hay transferencia: el dinero regresa una sola vez", async () => {
    const { uid, r } = await retiroPendiente(30000, 1200);
    mundo((l) => (l.ruta === "/transfers" && l.metodo === "POST" ? resp({ error: { code: "balance_insufficient" } }, 400) : undefined));
    const v = await vigilar(E);
    expect(con(v.reparado, r.id).length).toBe(1);
    expect(await retiroDe(uid)).toMatchObject({ estado: "devuelto", motivo: "fondos_en_camino" });
    expect((await saldos(uid))!.g).toBe(30000);
    await vigilar(E);
    expect((await saldos(uid))!.g).toBe(30000);
    expect(await apuntes(uid, "retiro_fallido_reembolso")).toEqual([30000]);
    expect(await apuntes(uid, "retiro")).toEqual([]);
  });

  it("Stripe dice que no al reintento pero la transferencia existe: salió; no se regresa", async () => {
    const { uid } = await retiroPendiente(30000, 1200);
    mundo((l) => {
      if (l.ruta === "/transfers" && l.metodo === "POST") return resp({ error: { message: "Invalid API Key" } }, 401);
      if (l.ruta.startsWith("/transfers?")) return resp({ data: [{ id: "tr_existia" }] });
      return undefined;
    });
    await vigilar(E);
    expect(await retiroDe(uid)).toMatchObject({ estado: "enviado", transfer_id: "tr_existia" });
    expect((await saldos(uid))!.g).toBe(0);
  });

  it("B02: un 401/403 al repetir no prueba que el intento anterior no pasó: sigue pendiente, aunque la lista venga vacía", async () => {
    const { uid, r } = await retiroPendiente(30000, 1200);
    let status = 401;
    mundo((l) => (l.ruta === "/transfers" && l.metodo === "POST" ? resp({ error: { type: "invalid_request_error", message: "llave revocada" } }, status) : undefined));
    const v = await vigilar(E);
    expect(await retiroDe(uid)).toMatchObject({ estado: "pendiente" });
    expect((await saldos(uid))!.g).toBe(0);
    expect(con(v.avisos, r.id).length).toBe(1);
    status = 403;
    await E.DB.prepare("UPDATE retiros SET revisado = unixepoch() - 700 WHERE id = ?").bind(r.id).run();
    await vigilar(E);
    expect(await retiroDe(uid)).toMatchObject({ estado: "pendiente" });
    expect(await apuntes(uid, "retiro_fallido_reembolso")).toEqual([]);
    await E.DB.prepare("DELETE FROM retiros WHERE id = ?").bind(r.id).run(); // no estorba a las demás pruebas
  });

  it("B10: 26 retiros viejos que no se pueden cerrar no le quitan el turno a uno posterior que sí", async () => {
    const { uid, r } = await retiroPendiente(30000, 1200);
    const ids: string[] = [];
    for (let i = 0; i < 26; i++) {
      const id = newId("retiro");
      ids.push(id);
      // Más viejos, revisados hace menos, y sin apunte en el libro: no se pueden cerrar solos.
      await E.DB.prepare("INSERT INTO retiros (id, user_id, monto_cents, cuenta, ledger_id, estado, creado, revisado) VALUES (?, ?, 1000, 'acct_x', NULL, 'pendiente', unixepoch() - 500000, unixepoch() - 650)").bind(id, uid).run();
    }
    mundo((l) => (l.ruta === "/transfers" && l.metodo === "POST" ? resp({ id: "tr_con_turno" }) : undefined));
    await vigilar(E);
    expect(await E.DB.prepare("SELECT estado, transfer_id FROM retiros WHERE id = ?").bind(r.id).first()).toEqual({ estado: "enviado", transfer_id: "tr_con_turno" });
    await E.DB.prepare(`DELETE FROM retiros WHERE id IN (${ids.map(() => "?").join(",")})`).bind(...ids).run();
  });

  it("si Stripe no contesta, se queda apartado y se avisa (nunca se regresa a ciegas)", async () => {
    const { uid, r } = await retiroPendiente(30000, 1200);
    mundo((l) => (l.ruta.startsWith("/transfers") ? Promise.reject(new Error("se cortó la red")) : undefined));
    const v = await vigilar(E);
    expect(con(v.avisos, r.id).length).toBe(1);
    expect(await retiroDe(uid)).toMatchObject({ estado: "pendiente" });
    expect((await saldos(uid))!.g).toBe(0);
    // Un «no» sin poder confirmar que no hay transferencia tampoco regresa.
    await E.DB.prepare("UPDATE retiros SET revisado = unixepoch() - 700 WHERE id = ?").bind(r.id).run();
    mundo((l) => {
      if (l.ruta === "/transfers" && l.metodo === "POST") return resp({ error: { message: "Invalid API Key" } }, 401);
      if (l.ruta.startsWith("/transfers?")) return resp({ error: { message: "Invalid API Key" } }, 401);
      return undefined;
    });
    await vigilar(E);
    expect(await retiroDe(uid)).toMatchObject({ estado: "pendiente" });
    expect((await saldos(uid))!.g).toBe(0);
  });

  it("pasadas 23 horas ya no se repite la transferencia (la llave se olvida): solo se busca", async () => {
    const { uid, r } = await retiroPendiente(30000, 24 * 3600);
    const ll = mundo((l) => (l.ruta === "/transfers" && l.metodo === "POST" ? resp({ id: "tr_duplicada" }) : undefined));
    const v = await vigilar(E);
    expect(ll.filter((l) => l.ruta === "/transfers" && l.metodo === "POST").length).toBe(0);
    // A las 24 h una lista vacía todavía no alcanza para regresar el dinero.
    expect(await retiroDe(uid)).toMatchObject({ estado: "pendiente" });
    expect(con(v.avisos, r.id).length).toBe(1);
    expect((await saldos(uid))!.g).toBe(0);
  });

  it("pasadas 25 horas: si aparece por su grupo, salió; si Stripe contesta que no hay ninguna, regresa", async () => {
    const salio = await retiroPendiente(20000, 30 * 3600);
    const nunca = await retiroPendiente(40000, 30 * 3600);
    const ll = mundo((l) => {
      if (l.ruta.startsWith("/transfers?") && l.ruta.includes(salio.r.id)) return resp({ data: [{ id: "tr_por_grupo" }] });
      return undefined;
    });
    await vigilar(E);
    expect(ll.filter((l) => l.ruta === "/transfers" && l.metodo === "POST").length).toBe(0);
    expect(await retiroDe(salio.uid)).toMatchObject({ estado: "enviado", transfer_id: "tr_por_grupo" });
    expect((await saldos(salio.uid))!.g).toBe(0);
    expect(await retiroDe(nunca.uid)).toMatchObject({ estado: "devuelto", motivo: "no_salio" });
    expect((await saldos(nunca.uid))!.g).toBe(40000);
    await vigilar(E);
    expect((await saldos(nunca.uid))!.g).toBe(40000);
  });

  it("dos vueltas a la vez sobre el mismo retiro: solo una lo trabaja", async () => {
    const { uid, r } = await retiroPendiente(30000, 1200);
    const ll = mundo((l) => (l.ruta === "/transfers" && l.metodo === "POST" ? resp({ error: { code: "balance_insufficient" } }, 400) : undefined));
    const rs = await Promise.all([resolverRetiroPendiente(E, r), resolverRetiroPendiente(E, r), resolverRetiroPendiente(E, r)]);
    expect(rs.filter((x) => x.cierre === "devuelto").length).toBe(1);
    expect(rs.filter((x) => x.motivo === "en_reposo").length).toBe(2);
    expect(ll.filter((l) => l.ruta === "/transfers" && l.metodo === "POST").length).toBe(1);
    expect((await saldos(uid))!.g).toBe(30000);
    expect(await apuntes(uid, "retiro_fallido_reembolso")).toEqual([30000]);
  });

  it("un retiro recién pedido (menos de 10 minutos) no se toca", async () => {
    const { uid } = await retiroPendiente(30000, 60);
    await E.DB.prepare("UPDATE retiros SET revisado = unixepoch() - 60 WHERE user_id = ?").bind(uid).run();
    const ll = mundo();
    await vigilar(E);
    expect(ll.filter((l) => l.ruta.startsWith("/transfers")).length).toBe(0);
    expect(await retiroDe(uid)).toMatchObject({ estado: "pendiente" });
  });

  it("retiros de antes (en el libro, sin renglón): entran y se resuelven igual; los ya cerrados no se rompen", async () => {
    // Apartado por el código anterior y sin confirmar.
    const viejo = await persona(0, 0);
    await connectUser(viejo);
    await E.DB.prepare("INSERT INTO ledger (id, user_id, amount_cents, type, ref_id, idem_key, created_at) VALUES ('ldg_viejo1', ?, -25000, 'retiro', 'retiro_viejo1', 'retiro_viejo1', unixepoch() - 7200)").bind(viejo).run();
    // Enviado por el código anterior: su apunte ya lleva la transferencia.
    const cerrado = await persona(0, 0);
    await E.DB.prepare("INSERT INTO ledger (id, user_id, amount_cents, type, ref_id, idem_key, created_at) VALUES ('ldg_viejo2', ?, -9000, 'retiro', 'tr_de_antes', 'retiro_viejo2', unixepoch() - 7200)").bind(cerrado).run();
    // Uno que el código anterior cerró después de entrar a la tabla como pendiente.
    const medio = await persona(0, 0);
    await E.DB.prepare("INSERT INTO ledger (id, user_id, amount_cents, type, ref_id, idem_key, created_at) VALUES ('ldg_viejo3', ?, -7000, 'retiro', 'tr_cerro_despues', 'retiro_viejo3', unixepoch() - 7200)").bind(medio).run();
    await E.DB.prepare("INSERT INTO retiros (id, user_id, monto_cents, cuenta, ledger_id, estado, creado, revisado) VALUES ('retiro_viejo3', ?, 7000, 'acct_x', 'ldg_viejo3', 'pendiente', unixepoch() - 7200, unixepoch() - 7200)").bind(medio).run();
    const ll = mundo((l) => (l.ruta === "/transfers" && l.metodo === "POST" ? resp({ id: `tr_de_${l.llave}` }) : undefined));
    await vigilar(E);
    expect(await retiroDe(viejo)).toMatchObject({ id: "retiro_viejo1", estado: "enviado", transfer_id: "tr_de_retiro_viejo1", monto_cents: 25000 });
    expect(await retiroDe(cerrado)).toBeNull();
    expect(await retiroDe(medio)).toMatchObject({ estado: "enviado", transfer_id: "tr_cerro_despues" });
    expect(ll.filter((l) => l.ruta === "/transfers" && l.metodo === "POST").map((l) => l.llave)).toEqual(["retiro_viejo1"]);
    expect(await saldos(viejo)).toEqual({ b: 0, g: 0 });
  });

  it("avisa cuando hubo retiros que no salieron por falta de fondos disponibles en Stripe (una vez)", async () => {
    const creador = await persona(0, 30000);
    await connectUser(creador);
    mundo((l) => (l.ruta === "/transfers" && l.metodo === "POST" ? resp({ error: { code: "balance_insufficient" } }, 400) : undefined));
    const res = await app.request("/api/wallet/retiro", { method: "POST", headers: { Cookie: await cookieFor(creador) } }, env);
    expect(await res.json()).toEqual({ error: "fondos_en_camino" });
    // Como si la vuelta anterior hubiera sido hace un rato y el retiro, después.
    await E.DB.prepare("UPDATE retiros SET resuelto = unixepoch() - 5 WHERE user_id = ?").bind(creador).run();
    await E.DB.prepare("UPDATE vigilante_estado SET valor = CAST(unixepoch() - 60 AS TEXT) WHERE clave = 'retiros_hasta'").run();
    const v = await vigilar(E);
    expect(con(v.avisos, "saldo disponible de la plataforma en Stripe").length).toBe(1);
    expect(con((await vigilar(E)).avisos, "saldo disponible de la plataforma en Stripe")).toEqual([]);
  });
});

describe("vigilar: contracargos y reembolsos por API (sin webhook)", () => {
  it("encuentra la disputa, descuenta lo que quede, apaga un toque y avisa una sola vez; al ganarse, regresa", async () => {
    const fan = await createUser({ balanceCents: 3000, creatorBalanceCents: 6000 });
    await E.DB.prepare("INSERT INTO ledger (id, user_id, amount_cents, type, ref_id, idem_key) VALUES (?, ?, 10000, 'recarga', 'pi_vig_disp', 'recarga:pi_vig_disp')").bind(newId("ldg"), fan).run();
    await E.DB.prepare("INSERT INTO ledger (id, user_id, amount_cents, type, idem_key) VALUES (?, ?, -1000, 'entrada', ?)").bind(newId("ldg"), fan, newId("k")).run();
    let estado = "needs_response";
    const disputa = () => ({ id: "dp_vig1", charge: "ch_v1", payment_intent: "pi_vig_disp", amount: 10000, status: estado, created: Math.floor(Date.now() / 1000) - 300 });
    let enLista = true;
    mundo((l) => {
      if (l.ruta.startsWith("/disputes?")) return resp({ data: enLista ? [disputa()] : [], has_more: false });
      if (l.ruta.startsWith("/disputes/dp_vig1")) return resp(disputa());
      if (l.ruta.startsWith("/payment_intents/pi_vig_disp")) return resp({ id: "pi_vig_disp", metadata: { kind: "un_toque", user_id: fan }, latest_charge: { id: "ch_v1", amount: 10000, amount_refunded: 0 } });
      return undefined;
    });
    const v = await vigilar(E);
    expect(await saldos(fan)).toEqual({ b: 0, g: 6000 });
    const aviso = con(v.avisos, "dp_vig1");
    expect(aviso.length).toBe(1);
    expect(aviso[0]).toContain("FALTAN $70.00");
    expect(aviso[0]).toContain(fan);
    expect(await E.DB.prepare("SELECT 1 AS si FROM un_toque_apagado WHERE user_id = ?").bind(fan).first()).toEqual({ si: 1 });
    // Otra vuelta: ni descuenta de nuevo ni repite el aviso.
    await E.DB.prepare("UPDATE users SET balance_cents = 2500 WHERE id = ?").bind(fan).run();
    const v2 = await vigilar(E);
    expect(con(v2.avisos, "dp_vig1")).toEqual([]);
    expect((await saldos(fan))!.b).toBe(2500);
    // Meses después ya no sale en la lista de nuevas, pero aquí sigue abierta:
    // se le pregunta a Stripe por ella. Se ganó: regresa lo descontado.
    enLista = false;
    estado = "won";
    const v3 = await vigilar(E);
    expect((await saldos(fan))!.b).toBe(2500 + 3000);
    expect((await saldos(fan))!.g).toBe(6000);
    expect(con(v3.avisos, "dp_vig1").length).toBe(1);
    expect(await apuntes(fan, "contracargo")).toEqual([-3000]);
    expect(await apuntes(fan, "contracargo_devuelto")).toEqual([3000]);
  });

  it("reembolsos hechos desde el panel de Stripe: se descuenta el acumulado una vez; lo que falta se avisa", async () => {
    const fan = await createUser({ balanceCents: 1000 });
    await E.DB.prepare("INSERT INTO ledger (id, user_id, amount_cents, type, ref_id, idem_key) VALUES (?, ?, 6000, 'recarga', 'cs_test_vig_reemb', 'recarga:cs_test_vig_reemb')").bind(newId("ldg"), fan).run();
    await E.DB.prepare("INSERT INTO ledger (id, user_id, amount_cents, type, idem_key) VALUES (?, ?, -5000, 'entrada', ?)").bind(newId("ldg"), fan, newId("k")).run();
    const ll = mundo((l) => {
      if (l.ruta.startsWith("/refunds?")) return resp({ data: [{ id: "re_1", amount: 2000, status: "succeeded", payment_intent: "pi_vig_reemb" }, { id: "re_2", amount: 2000, status: "succeeded", payment_intent: "pi_vig_reemb" }], has_more: false });
      if (l.ruta.startsWith("/payment_intents/pi_vig_reemb")) return resp({ id: "pi_vig_reemb", metadata: { kind: "recarga_checkout", user_id: fan }, latest_charge: { id: "ch_vr", amount: 6000, amount_refunded: 4000 } });
      if (l.ruta.startsWith("/checkout/sessions?") && l.ruta.includes("payment_intent=pi_vig_reemb")) return resp({ data: [{ id: "cs_test_vig_reemb" }] });
      return undefined;
    });
    const v = await vigilar(E);
    expect((await saldos(fan))!.b).toBe(0);
    expect(await apuntes(fan, "reembolso_recarga")).toEqual([-1000]);
    const aviso = con(v.avisos, "pi_vig_reemb");
    expect(aviso.length).toBe(1);
    expect(aviso[0]).toContain("FALTAN $30.00");
    // La siguiente vuelta vuelve a consultar el cargo (siempre), pero ni
    // descuenta de nuevo ni repite el aviso.
    const antes = ll.length;
    const v2 = await vigilar(E);
    expect(ll.slice(antes).filter((l) => l.ruta.startsWith("/payment_intents/pi_vig_reemb")).length).toBe(1);
    expect(con(v2.avisos, "pi_vig_reemb")).toEqual([]);
    expect(await apuntes(fan, "reembolso_recarga")).toEqual([-1000]);
    // B12: aunque el aviso del día ya pasó (o su correo no haya salido), el
    // resumen sigue diciendo lo que falta de ese pago.
    const pend = await pendientesDelVigilante(E);
    expect(con(pend, "pi_vig_reemb").length).toBe(1);
    expect(con(pend, "pi_vig_reemb")[0]).toContain("faltan $30.00");
  });

  it("B07: un parcial nuevo sobre un pago con reembolsos de hace un mes: se consulta el cargo y se aplica el acumulado real", async () => {
    const fan = await createUser({ balanceCents: 6000 });
    await E.DB.prepare("INSERT INTO ledger (id, user_id, amount_cents, type, ref_id, idem_key) VALUES (?, ?, 10000, 'recarga', 'pi_b07', 'recarga:pi_b07')").bind(newId("ldg"), fan).run();
    // Hace un mes: $40 reembolsados, ya descontados aquí.
    await E.DB.prepare("INSERT INTO contracargos (pago, user_id, recarga_ref, cobrado_cents, reembolsado_cents, objetivo_cents, descontado_cents, version, avisado_version, creado, actualizado) VALUES ('pi_b07', ?, 'pi_b07', 10000, 4000, 4000, 4000, 1, 1, unixepoch() - 2600000, unixepoch() - 2600000)").bind(fan).run();
    // Hoy: otros $20 (el webhook se perdió). En la ventana de 7 días solo se ven esos $20.
    mundo((l) => {
      if (l.ruta.startsWith("/refunds?")) return resp({ data: [{ id: "re_b07", amount: 2000, status: "succeeded", payment_intent: "pi_b07" }], has_more: false });
      if (l.ruta.startsWith("/payment_intents/pi_b07")) return resp({ id: "pi_b07", metadata: { kind: "un_toque", user_id: fan }, latest_charge: { id: "ch_b07", amount: 10000, amount_refunded: 6000 } });
      return undefined;
    });
    await vigilar(E);
    expect((await saldos(fan))!.b).toBe(4000);
    expect(await apuntes(fan, "reembolso_recarga")).toEqual([-2000]);
  });

  it("B01: el reembolso llegó antes que el abono y el abono entró por fuera: el vigilante lo concilia en su vuelta", async () => {
    const fan = await createUser();
    let reembolsos = true;
    mundo((l) => {
      if (l.ruta.startsWith("/refunds?")) return resp({ data: reembolsos ? [{ id: "re_b01", amount: 5000, status: "succeeded", payment_intent: "pi_b01v" }] : [], has_more: false });
      if (l.ruta.startsWith("/payment_intents/pi_b01v")) return resp({ id: "pi_b01v", metadata: { kind: "un_toque", user_id: fan }, latest_charge: { id: "ch_b01", amount: 5000, amount_refunded: 5000 } });
      return undefined;
    });
    await vigilar(E); // todavía no hay abono: no hay nada que descontar
    expect(await E.DB.prepare("SELECT recarga_ref AS r, objetivo_cents AS o FROM contracargos WHERE pago = 'pi_b01v'").first()).toEqual({ r: null, o: 0 });
    // El abono entra después (por una vía que no concilió) y el reembolso ya salió de la ventana.
    await E.DB.prepare("INSERT INTO ledger (id, user_id, amount_cents, type, ref_id, idem_key) VALUES (?, ?, 5000, 'recarga', 'pi_b01v', 'recarga:pi_b01v')").bind(newId("ldg"), fan).run();
    await E.DB.prepare("UPDATE users SET balance_cents = 5000 WHERE id = ?").bind(fan).run();
    reembolsos = false;
    await vigilar(E);
    expect((await saldos(fan))!.b).toBe(0);
    expect(await apuntes(fan, "reembolso_recarga")).toEqual([-5000]);
    await vigilar(E);
    expect(await apuntes(fan, "reembolso_recarga")).toEqual([-5000]);
  });
});

describe("vigilar: Stripe contra lo que se debe, la base y el login", () => {
  it("avisa siempre si Stripe no alcanza para lo retirable; si solo falta contra el total, una vez", async () => {
    await persona(50_000, 20_000);
    const total = (await E.DB.prepare("SELECT SUM(balance_cents) AS r, SUM(creator_balance_cents) AS g FROM users").first<{ r: number; g: number }>())!;
    const pend = (await E.DB.prepare("SELECT COALESCE(SUM(monto_cents), 0) AS t FROM retiros WHERE estado = 'pendiente'").first<{ t: number }>())!.t;
    let disponible = total.g + pend - 100; // no alcanza ni para retiros
    mundo((l) => (l.ruta.startsWith("/balance") ? resp({ available: [{ currency: "mxn", amount: disponible }, { currency: "usd", amount: 999_999_999 }], pending: [{ currency: "mxn", amount: 0 }] }) : undefined));
    expect(con((await vigilar(E)).avisos, "Stripe no respalda los retiros").length).toBe(1);
    expect(con((await vigilar(E)).avisos, "Stripe no respalda los retiros").length).toBe(1);
    // Alcanza para retiros pero no para todo lo que se debe: se dice una vez.
    disponible = total.g + pend + 100;
    expect(con((await vigilar(E)).avisos, "entre todos los saldos se deben")).toEqual([]); // ya venía debiendo más
    await E.DB.prepare("DELETE FROM vigilante_estado WHERE clave = 'debe_mas_que_stripe'").run();
    expect(con((await vigilar(E)).avisos, "entre todos los saldos se deben").length).toBe(1);
    expect(con((await vigilar(E)).avisos, "entre todos los saldos se deben")).toEqual([]);
  });

  it("B14: mucho en camino y poco disponible no es «los retiros de hoy caben»: se dice que lo disponible no alcanza, una vez", async () => {
    const total = (await E.DB.prepare("SELECT SUM(balance_cents) AS r, SUM(creator_balance_cents) AS g FROM users").first<{ r: number; g: number }>())!;
    const pend = (await E.DB.prepare("SELECT COALESCE(SUM(monto_cents), 0) AS t FROM retiros WHERE estado = 'pendiente'").first<{ t: number }>())!.t;
    expect(total.g + pend).toBeGreaterThan(100);
    await E.DB.prepare("DELETE FROM vigilante_estado WHERE clave IN ('debe_mas_que_stripe', 'disponible_no_alcanza')").run();
    // $1 disponible y de sobra en camino: el respaldo total alcanza para todo.
    mundo((l) => (l.ruta.startsWith("/balance") ? resp({ available: [{ currency: "mxn", amount: 100 }], pending: [{ currency: "mxn", amount: total.g + total.r + pend + 1_000_000 }] }) : undefined));
    const v = await vigilar(E);
    expect(con(v.avisos, "Disponible hoy en Stripe").length).toBe(1);
    expect(con(v.avisos, "caben")).toEqual([]);
    expect(con(v.avisos, "Stripe no respalda")).toEqual([]);
    expect(con((await vigilar(E)).avisos, "Disponible hoy en Stripe")).toEqual([]); // una vez
    expect(con(await pendientesDelVigilante(E), "Lo disponible hoy").length).toBe(1); // y el resumen lo repite
    await E.DB.prepare("DELETE FROM vigilante_estado WHERE clave = 'disponible_no_alcanza'").run();
  });

  it("B06/B11: la reserva sin resolver se concilia con Stripe: se suelta al abonar su pago o si Stripe no lo conoce; en proceso, se queda", async () => {
    const fan = await persona();
    const ahora = Math.floor(Date.now() / 1000);
    await E.DB.prepare(
      "INSERT INTO un_toque_reservas (id, user_id, cents, creado) VALUES ('untoque:b11:cobrada', ?1, 5000, unixepoch() - 7200), ('untoque:b11:proceso', ?1, 4000, unixepoch() - 7200), ('untoque:b11:perdida', ?1, 3000, unixepoch() - 7200), ('untoque:b11:reciente', ?1, 2000, unixepoch() - 60)"
    ).bind(fan).run();
    const pi = (id: string, status: string, intento: string, cents: number) => ({ id, status, currency: "mxn", amount: cents, amount_received: status === "succeeded" ? cents : 0, created: ahora - 7000, metadata: { kind: "un_toque", user_id: fan, intento } });
    mundo((l) => (l.ruta.startsWith("/payment_intents?") ? resp({ data: [pi("pi_b11_cobrada", "succeeded", "untoque:b11:cobrada", 5000), pi("pi_b11_proceso", "processing", "untoque:b11:proceso", 4000)], has_more: false }) : undefined));
    const v = await vigilar(E);
    expect(con(v.reparado, "pi_b11_cobrada").length).toBe(1);
    expect((await saldos(fan))!.b).toBe(5000);
    const quedan = await E.DB.prepare("SELECT id FROM un_toque_reservas WHERE user_id = ? ORDER BY id").bind(fan).all<{ id: string }>();
    expect(quedan.results.map((r) => r.id)).toEqual(["untoque:b11:proceso", "untoque:b11:reciente"]);
  });

  it("las reservas de un toque que nadie soltó se limpian solas", async () => {
    const fan = await persona();
    await E.DB.prepare("INSERT INTO un_toque_reservas (id, user_id, cents, creado) VALUES ('untoque:vieja', ?, 5000, unixepoch() - 7200), ('untoque:nueva', ?, 5000, unixepoch())").bind(fan, fan).run();
    mundo();
    await vigilar(E);
    const quedan = await E.DB.prepare("SELECT id FROM un_toque_reservas WHERE user_id = ?").bind(fan).all<{ id: string }>();
    expect(quedan.results.map((r) => r.id)).toEqual(["untoque:nueva"]);
  });
});
