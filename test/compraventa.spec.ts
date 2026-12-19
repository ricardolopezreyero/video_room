import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { app } from "../src/index";
import { cookieFor, createUser, createRoom, createLiveSession } from "./helpers";
import { revisarTramo, olvidarTramo, usuariosActivos } from "../src/lib/tarifa";
import { entrySplit, tramoPara, ventaSplit } from "../src/lib/pricing";
import { vencerOfertas } from "../src/lib/compraventa";
import type { Env } from "../src/env";

const E = env as unknown as Env;
const pedir = async (ruta: string, uid?: string, metodo = "GET", cuerpo?: unknown) =>
  app.request(ruta, {
    method: metodo,
    headers: Object.assign({ "Content-Type": "application/json" }, uid ? { Cookie: await cookieFor(uid) } : {}),
    body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
    redirect: "manual",
  }, env);
const saldo = (uid: string) => E.DB.prepare("SELECT balance_cents AS b, creator_balance_cents AS g FROM users WHERE id = ?").bind(uid).first<{ b: number; g: number }>();
const dueno = (roomId: string) => E.DB.prepare("SELECT owner_id FROM rooms WHERE id = ?").bind(roomId).first<{ owner_id: string }>().then((r) => r?.owner_id);

describe("compraventa de links", () => {
  it("apagado por omisión; prendido con precio; «cómpralo ya» cierra al instante", async () => {
    const vende = await createUser(), compra = await createUser({ balanceCents: 300_000 });
    const sala = await createRoom(vende, "link-en-venta");
    // apagado: nadie puede ofertar
    const ini = await (await pedir("/api/compraventa", vende)).json() as { sala: { abierta: boolean } };
    expect(ini.sala.abierta).toBe(false);
    expect((await pedir("/api/compraventa/link/link-en-venta/oferta", compra, "POST", { monto_cents: 100_000 })).status).toBe(409);
    // prender sin precio válido, no
    expect((await pedir("/api/compraventa/venta", vende, "PUT", { abierta: true, precio_cents: 50 })).status).toBe(400);
    const on = await (await pedir("/api/compraventa/venta", vende, "PUT", { abierta: true, precio_cents: 200_000 })).json() as { recibes_cents: number };
    expect(on.recibes_cents).toBe(180_000);
    // lo público
    expect(await (await pedir("/api/compraventa/link/link-en-venta")).json()).toMatchObject({ abierta: true, precio_cents: 200_000 });
    // la sala lo dice abajo
    expect(await (await pedir("/link-en-venta")).text()).toContain("Este link acepta ofertas");
    // sin dinero suficiente, no
    const pobre = await createUser({ balanceCents: 1_000 });
    expect((await pedir("/api/compraventa/link/link-en-venta/oferta", pobre, "POST", { monto_cents: 200_000 })).status).toBe(402);
    // el precio completo: se cierra
    const r = await (await pedir("/api/compraventa/link/link-en-venta/oferta", compra, "POST", { monto_cents: 200_000 })).json() as { comprado: boolean };
    expect(r.comprado).toBe(true);
    expect(await dueno(sala.id)).toBe(compra);
    expect(await saldo(compra)).toMatchObject({ b: 100_000 });
    expect(await saldo(vende)).toMatchObject({ g: 180_000 });
    // con dueño nuevo, la venta se apaga y quien vendió tiene sala nueva
    expect(await (await pedir("/api/compraventa/link/link-en-venta")).json()).toMatchObject({ abierta: false });
    const nueva = await E.DB.prepare("SELECT slug FROM rooms WHERE owner_id = ?").bind(vende).first<{ slug: string }>();
    expect(nueva?.slug).toBeTruthy();
    // el libro mayor lo cuenta
    const tipos = await E.DB.prepare("SELECT type, amount_cents FROM ledger WHERE user_id IN (?, ?) ORDER BY type").bind(vende, compra).all<{ type: string; amount_cents: number }>();
    expect(tipos.results).toEqual([{ type: "compra_link", amount_cents: -200_000 }, { type: "venta_link", amount_cents: 180_000 }]);
  });

  it("oferta menor: espera; quien vende acepta; si a quien compra ya no le alcanza, queda aceptada y paga después", async () => {
    const vende = await createUser(), compra = await createUser({ balanceCents: 150_000 });
    const sala = await createRoom(vende, "link-negociado");
    await pedir("/api/compraventa/venta", vende, "PUT", { abierta: true, precio_cents: 500_000 });
    const o = await (await pedir("/api/compraventa/link/link-negociado/oferta", compra, "POST", { monto_cents: 120_000 })).json() as { oferta: string; comprado: boolean };
    expect(o.comprado).toBe(false);
    const lista = await (await pedir("/api/compraventa", vende)).json() as { recibidas: { id: string; monto_cents: number }[] };
    expect(lista.recibidas.map((x) => x.monto_cents)).toEqual([120_000]);
    // solo quien vende acepta
    expect((await pedir(`/api/ofertas/${o.oferta}/aceptar`, compra, "POST")).status).toBe(403);
    // quien compra gastó su dinero en otra cosa
    await E.DB.prepare("UPDATE users SET balance_cents = 1000 WHERE id = ?").bind(compra).run();
    const a = await (await pedir(`/api/ofertas/${o.oferta}/aceptar`, vende, "POST")).json() as { esperando_pago: boolean };
    expect(a.esperando_pago).toBe(true);
    expect(await dueno(sala.id)).toBe(vende);
    // en vivo no se puede pagar
    const vivo = await createLiveSession(sala.id);
    await E.DB.prepare("UPDATE users SET balance_cents = 200000 WHERE id = ?").bind(compra).run();
    expect((await pedir(`/api/ofertas/${o.oferta}/pagar`, compra, "POST")).status).toBe(409);
    expect(await saldo(compra)).toMatchObject({ b: 200_000 }); // se regresó completo
    await E.DB.prepare("UPDATE sessions SET status = 'ended' WHERE id = ?").bind(vivo).run();
    const p = await (await pedir(`/api/ofertas/${o.oferta}/pagar`, compra, "POST")).json() as { comprado: boolean };
    expect(p.comprado).toBe(true);
    expect(await dueno(sala.id)).toBe(compra);
    expect(await saldo(vende)).toMatchObject({ g: ventaSplit(120_000).seller });
  });

  it("rechazar, retirar, apagar y vencer", async () => {
    const vende = await createUser(), c1 = await createUser({ balanceCents: 500_000 }), c2 = await createUser({ balanceCents: 500_000 });
    const sala = await createRoom(vende, "link-rechazos");
    await pedir("/api/compraventa/venta", vende, "PUT", { abierta: true, precio_cents: 900_000 });
    const o1 = await (await pedir("/api/compraventa/link/link-rechazos/oferta", c1, "POST", { monto_cents: 100_000 })).json() as { oferta: string };
    const o2 = await (await pedir("/api/compraventa/link/link-rechazos/oferta", c2, "POST", { monto_cents: 200_000 })).json() as { oferta: string };
    expect((await pedir(`/api/ofertas/${o1.oferta}/rechazar`, vende, "POST")).status).toBe(200);
    expect((await pedir(`/api/ofertas/${o1.oferta}/aceptar`, vende, "POST")).status).toBe(409);
    expect((await pedir(`/api/ofertas/${o2.oferta}/retirar`, c2, "POST")).status).toBe(200);
    const o3 = await (await pedir("/api/compraventa/link/link-rechazos/oferta", c2, "POST", { monto_cents: 300_000 })).json() as { oferta: string };
    // apagar la venta cae las ofertas abiertas
    await pedir("/api/compraventa/venta", vende, "PUT", { abierta: false });
    expect((await E.DB.prepare("SELECT estado FROM ofertas WHERE id = ?").bind(o3.oferta).first<{ estado: string }>())?.estado).toBe("cancelada");
    // vencer
    await pedir("/api/compraventa/venta", vende, "PUT", { abierta: true, precio_cents: 900_000 });
    const o4 = await (await pedir("/api/compraventa/link/link-rechazos/oferta", c1, "POST", { monto_cents: 100_000 })).json() as { oferta: string };
    await E.DB.prepare("UPDATE ofertas SET vence = unixepoch() - 1 WHERE id = ?").bind(o4.oferta).run();
    expect((await pedir(`/api/ofertas/${o4.oferta}/aceptar`, vende, "POST")).status).toBe(410);
    expect(await vencerOfertas(E)).toBeGreaterThanOrEqual(1);
    expect(await dueno(sala.id)).toBe(vende);
    // nadie movió dinero
    expect(await saldo(c1)).toMatchObject({ b: 500_000 });
  });

  it("quien ya tiene una sala con historia no puede comprar", async () => {
    const vende = await createUser(), compra = await createUser({ balanceCents: 500_000 });
    await createRoom(vende, "link-historia");
    const suya = await createRoom(compra, "sala-con-historia");
    await E.DB.prepare("INSERT INTO sessions (id, room_id, status) VALUES ('sess_hist', ?, 'ended')").bind(suya.id).run();
    await pedir("/api/compraventa/venta", vende, "PUT", { abierta: true, precio_cents: 100_000 });
    expect((await pedir("/api/compraventa/link/link-historia/oferta", compra, "POST", { monto_cents: 100_000 })).status).toBe(409);
  });
});

describe("la tarifa por tramos", () => {
  it("los tramos: 1 de cada 5, 6, 7, 8", () => {
    expect(tramoPara(0)).toBe(0);
    expect(tramoPara(9_999)).toBe(0);
    expect(tramoPara(10_000)).toBe(1);
    expect(tramoPara(150_000)).toBe(2);
    expect(tramoPara(5_000_000)).toBe(3);
    expect(entrySplit(10_000)).toEqual({ platform: 2_000, creator: 8_000 });
    expect(entrySplit(10_000, 3)).toEqual({ platform: 1_250, creator: 8_750 });
  });

  it("cuenta personas activas, solo avanza y se publica", async () => {
    const a = await createUser();
    await pedir("/api/wallet/me", a);
    await new Promise((r) => setTimeout(r, 30));
    expect(await usuariosActivos(E.DB)).toBeGreaterThanOrEqual(1);
    olvidarTramo();
    expect((await revisarTramo(E)).subio).toBe(false);
    // simula un tramo ya alcanzado: no regresa aunque haya menos gente
    await E.DB.prepare("INSERT INTO counters (name, value) VALUES ('tramo_tarifa', 1) ON CONFLICT(name) DO UPDATE SET value = 1").run();
    olvidarTramo();
    const r = await revisarTramo(E);
    expect(r.tramo).toBe(1);
    const t = await (await pedir("/api/tarifa")).json() as { puerta: { cada: number }; siguiente: { desde: number } };
    expect(t.puerta.cada).toBe(6);
    expect(t.siguiente.desde).toBe(100_000);
    await E.DB.prepare("DELETE FROM counters WHERE name = 'tramo_tarifa'").run();
    olvidarTramo();
  });
});
