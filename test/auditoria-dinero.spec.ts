// RLR · Pruebas de la auditoría del dinero (grupo A): cobros atómicos,
// concurrencia, recibos con los importes reales y retiros que cuadran.
import { describe, it, expect, vi } from "vitest";
import { env } from "cloudflare:test";
import { app } from "../src/index";
import { cookieFor, createUser, createRoom, createLiveSession, connectUser } from "./helpers";
import { cobrarConAsientos, asientosAbono } from "../src/lib/pagos";
import { liquidar, crearOferta, salaPorSlug, type Oferta } from "../src/lib/compraventa";
import { cargarEvento } from "../src/lib/recibo-pdf";
import { newId } from "../src/lib/db";
import type { Env } from "../src/env";

const E = env as unknown as Env;
const post = async (path: string, uid: string, body: unknown = {}) =>
  app.request(path, { method: "POST", headers: { Cookie: await cookieFor(uid), "Content-Type": "application/json" }, body: JSON.stringify(body) }, env);
const saldos = (uid: string) => E.DB.prepare("SELECT balance_cents AS b, creator_balance_cents AS g FROM users WHERE id = ?").bind(uid).first<{ b: number; g: number }>();
const libro = (uid: string) => E.DB.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS s FROM ledger WHERE user_id = ?").bind(uid).first<{ s: number }>().then((r) => r?.s ?? 0);

describe("cobrarConAsientos: el cobro y lo que paga, juntos", () => {
  it("si una sentencia de después falla, no se cobra nada", async () => {
    const quien = await createUser({ balanceCents: 5000 });
    const otro = await createUser();
    const refId = newId("x");
    await expect(cobrarConAsientos(E.DB, {
      userId: quien, amountCents: 2000, type: "entrada", refId, idemKey: `prueba:${refId}`,
      despues: (ldg) => [
        ...asientosAbono(E.DB, { userId: otro, cents: 1600, type: "ganancia_entrada", refId, idemKey: `g:${refId}`, field: "creator_balance_cents", siLedger: ldg }),
        E.DB.prepare("INSERT INTO tabla_que_no_existe (x) VALUES (1)"),
      ],
    })).rejects.toThrow();
    expect(await saldos(quien)).toEqual({ b: 5000, g: 0 });
    expect(await saldos(otro)).toEqual({ b: 0, g: 0 });
    expect(await libro(quien)).toBe(0);
  });

  it("distingue «ya cobrado» de «no alcanza» y devuelve de dónde salió", async () => {
    const quien = await createUser({ balanceCents: 1000, creatorBalanceCents: 4000 });
    const r = await cobrarConAsientos(E.DB, { userId: quien, amountCents: 3000, type: "entrada", refId: null, idemKey: "k-dist-1" });
    expect(r).toMatchObject({ ok: true, deRecarga: 1000, deGanado: 2000 });
    expect(await cobrarConAsientos(E.DB, { userId: quien, amountCents: 1000, type: "entrada", refId: null, idemKey: "k-dist-1" })).toEqual({ ok: false, motivo: "duplicado" });
    expect(await cobrarConAsientos(E.DB, { userId: quien, amountCents: 9000, type: "entrada", refId: null, idemKey: "k-dist-2" })).toEqual({ ok: false, motivo: "rechazado" });
  });
});

describe("rutas de la sala", () => {
  it("la entrada deja pase, cobro y abono juntos; el libro cuadra", async () => {
    const owner = await createUser();
    const room = await createRoom(owner);
    const sess = await createLiveSession(room.id);
    const fan = await createUser({ balanceCents: 5000 });
    const r = await post(`/api/rooms/${room.slug}/pass`, fan, { device_id: "web" });
    expect(await r.json()).toMatchObject({ ok: true, charged: true });
    const pase = await E.DB.prepare("SELECT amount_cents, creator_cents FROM passes WHERE session_id = ? AND user_id = ?").bind(sess, fan).first();
    expect(pase).toEqual({ amount_cents: 2000, creator_cents: 1600 });
    expect(await saldos(fan)).toEqual({ b: 3000, g: 0 });
    expect(await saldos(owner)).toEqual({ b: 0, g: 1600 });
    expect(await libro(fan)).toBe(-2000);
    expect(await libro(owner)).toBe(1600);
    // Si el navegador vio otro precio, no se cobra.
    const otro = await createUser({ balanceCents: 5000 });
    const r2 = await post(`/api/rooms/${room.slug}/pass`, otro, { device_id: "web", price_cents: 5000 });
    expect(r2.status).toBe(409);
    expect(await saldos(otro)).toEqual({ b: 5000, g: 0 });
  });

  it("dos compras de membresía al mismo tiempo: un solo cobro", async () => {
    const owner = await createUser();
    const room = await createRoom(owner);
    await E.DB.prepare("UPDATE rooms SET membership_cents = 9900 WHERE id = ?").bind(room.id).run();
    const fan = await createUser({ balanceCents: 50000 });
    const rs = await Promise.all([1, 2, 3].map(() => post(`/api/rooms/${room.slug}/membership`, fan)));
    for (const r of rs) expect(r.status).toBe(200);
    const n = await E.DB.prepare("SELECT COUNT(*) AS n FROM memberships WHERE room_id = ? AND user_id = ?").bind(room.id, fan).first<{ n: number }>();
    expect(n?.n).toBe(1);
    expect(await saldos(fan)).toEqual({ b: 50000 - 9900, g: 0 });
    expect(await saldos(owner)).toEqual({ b: 0, g: 7920 });
  });

  it("propinas al mismo tiempo no brincan el tope de $2,000 por transmisión", async () => {
    const owner = await createUser();
    const room = await createRoom(owner);
    await createLiveSession(room.id);
    const fan = await createUser({ balanceCents: 500000 });
    const rs = await Promise.all([1, 2, 3, 4].map(() => post(`/api/rooms/${room.slug}/tip`, fan, { amount_cents: 80000 })));
    const ok = rs.filter((r) => r.status === 200).length;
    expect(ok).toBe(2);
    expect(await saldos(owner)).toEqual({ b: 0, g: 160000 });
    expect(await saldos(fan)).toEqual({ b: 500000 - 160000, g: 0 });
  });

  it("propina con la misma llave: un solo cobro; bloqueado no manda", async () => {
    const owner = await createUser();
    const room = await createRoom(owner);
    await createLiveSession(room.id);
    const fan = await createUser({ balanceCents: 10000 });
    const a = await post(`/api/rooms/${room.slug}/tip`, fan, { amount_cents: 2000, llave: "propina-001" });
    const b = await post(`/api/rooms/${room.slug}/tip`, fan, { amount_cents: 2000, llave: "propina-001" });
    expect(a.status).toBe(200);
    expect(await b.json()).toMatchObject({ ok: true, duplicado: true });
    expect(await saldos(fan)).toEqual({ b: 8000, g: 0 });
    await E.DB.prepare("INSERT INTO bloqueos (id, owner_id, user_id) VALUES (?, ?, ?)").bind(newId("blq"), owner, fan).run();
    // (403 en esta ruta; otra capa puede esconder la sala con 404: lo que importa es que no cobra)
    expect([403, 404]).toContain((await post(`/api/rooms/${room.slug}/tip`, fan, { amount_cents: 2000 })).status);
    expect(await saldos(fan)).toEqual({ b: 8000, g: 0 });
  });

  it("el creador solo da like a comentarios de su sala", async () => {
    const a = await createUser(), b = await createUser();
    const salaA = await createRoom(a), salaB = await createRoom(b);
    const sessB = await createLiveSession(salaB.id);
    await createLiveSession(salaA.id);
    const cmt = newId("cmt");
    await E.DB.prepare("INSERT INTO comments (id, session_id, user_id, body) VALUES (?, ?, ?, 'hola')").bind(cmt, sessB, b).run();
    expect((await post(`/api/rooms/${salaA.slug}/like-comment`, a, { comment_id: cmt })).status).toBe(404);
    const likes = await E.DB.prepare("SELECT likes FROM comments WHERE id = ?").bind(cmt).first<{ likes: number }>();
    expect(likes?.likes).toBe(0);
    // En su propia sala, sí.
    const r = await post(`/api/rooms/${salaB.slug}/like-comment`, b, { comment_id: cmt });
    expect(await r.json()).toMatchObject({ ok: true, likes: 1 });
  });
});

describe("recibo en PDF: los importes reales", () => {
  it("una propina dice que llegó completa, no 9 de cada 10", async () => {
    const owner = await createUser();
    const room = await createRoom(owner);
    await createLiveSession(room.id);
    const fan = await createUser({ balanceCents: 10000 });
    await post(`/api/rooms/${room.slug}/tip`, fan, { amount_cents: 10000 });
    const tip = await E.DB.prepare("SELECT id FROM tips WHERE from_user = ?").bind(fan).first<{ id: string }>();
    const ev = await cargarEvento(E, tip!.id);
    expect(ev).toMatchObject({ amountCents: 10000, creatorCents: 10000 });
  });
});

describe("compraventa: la oferta se aparta mientras se cobra", () => {
  it("una oferta ya resuelta no se cobra; dos aceptaciones a la vez cobran una vez", async () => {
    const vende = await createUser(), compra = await createUser({ balanceCents: 300_000 });
    const sala = await createRoom(vende, `aparta-${Date.now()}`);
    await E.DB.prepare("UPDATE rooms SET venta_abierta = 1, venta_precio_cents = 500000 WHERE id = ?").bind(sala.id).run();
    const s = (await salaPorSlug(E.DB, sala.slug))!;
    const o: Oferta = await crearOferta(E, s, compra, 150_000);
    const rs = await Promise.all([liquidar(E, o), liquidar(E, o)]);
    expect(rs.filter((r) => r.ok).length).toBe(1);
    expect(await saldos(compra)).toMatchObject({ b: 150_000 });
    const fila = await E.DB.prepare("SELECT estado FROM ofertas WHERE id = ?").bind(o.id).first<{ estado: string }>();
    expect(fila?.estado).toBe("pagada");
    // En la oferta queda de dónde salió cada peso (para regresarlo igual si hiciera falta).
    const desglose = await E.DB.prepare("SELECT de_recarga_cents AS r, de_ganado_cents AS g, estado_previo AS p FROM ofertas WHERE id = ?").bind(o.id).first();
    expect(desglose).toEqual({ r: 150_000, g: 0, p: "pendiente" });
  });
});

describe("retiro fallido: el historial cuadra con el saldo", () => {
  it("la reserva queda como retiro_fallido y su devolución la cancela", async () => {
    const uid = await createUser({ creatorBalanceCents: 30000 });
    await connectUser(uid);
    // El saldo inicial entra por el libro, como en la vida real.
    await E.DB.prepare("INSERT INTO ledger (id, user_id, amount_cents, type, ref_id, idem_key) VALUES (?, ?, 30000, 'propina_recibida', NULL, ?)").bind(newId("ldg"), uid, newId("k")).run();
    // Stripe simulado: un «no» claro (la cuenta de prueba no existe).
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ error: { code: "resource_missing" } }), { status: 404 }));
    const res = await app.request("/api/wallet/retiro", { method: "POST", headers: { Cookie: await cookieFor(uid) } }, env);
    vi.restoreAllMocks();
    expect(res.status).toBe(502);
    expect(await saldos(uid)).toMatchObject({ g: 30000 });
    expect(await libro(uid)).toBe(30000);
    const tipos = await E.DB.prepare("SELECT type FROM ledger WHERE user_id = ? ORDER BY rowid").bind(uid).all<{ type: string }>();
    expect(tipos.results.map((t) => t.type)).toEqual(["propina_recibida", "retiro_fallido", "retiro_fallido_reembolso"]);
    // El retiro quedó con su estado: devuelto, una sola vez.
    const fila = await E.DB.prepare("SELECT estado, motivo FROM retiros WHERE user_id = ?").bind(uid).all<{ estado: string; motivo: string }>();
    expect(fila.results).toEqual([{ estado: "devuelto", motivo: "rechazo" }]);
  });
});
