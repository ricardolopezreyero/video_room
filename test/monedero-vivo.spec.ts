import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { app } from "../src/index";
import { cookieFor, createUser, createRoom, createLiveSession } from "./helpers";
import { inicioDelDiaCDMX } from "../src/lib/monedero-vivo";

const post = async (path: string, uid: string, body: unknown = {}) =>
  app.request(path, { method: "POST", headers: { Cookie: await cookieFor(uid), "Content-Type": "application/json" }, body: JSON.stringify(body) }, env);
const espera = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("el monedero en vivo", () => {
  it("el monedero abierto recibe cada peso en el instante, con nombre y lo ganado", async () => {
    const owner = await createUser();
    const room = await createRoom(owner);
    await createLiveSession(room.id);
    const viewer = await createUser({ balanceCents: 20000 });
    await env.DB.prepare("UPDATE users SET name = 'Mariana López' WHERE id = ?").bind(viewer).run();

    const res = await app.request("/api/wallet/vivo", { headers: { Upgrade: "websocket", Cookie: await cookieFor(owner) } }, env);
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    const llegados: Record<string, unknown>[] = [];
    ws.addEventListener("message", (e) => { llegados.push(JSON.parse(e.data as string)); });
    ws.accept();
    await espera(100);

    expect((await post(`/api/rooms/${room.slug}/tip`, viewer, { amount_cents: 5000, message: "gracias" })).status).toBe(200);
    await espera(300);
    const dinero = llegados.filter((m) => m.type === "dinero");
    expect(dinero.length).toBe(1);
    expect(dinero[0]).toMatchObject({ tipo: "propina", cents: 5000, monto_cents: 5000, nombre: "Mariana López", mensaje: "gracias", ganado_cents: 5000 });
    ws.close();
  });

  it("sin sesión no hay canal, y el marcador da los tres cortes con nombre", async () => {
    expect((await app.request("/api/wallet/vivo", { headers: { Upgrade: "websocket" } }, env)).status).toBe(401);
    const owner = await createUser();
    const room = await createRoom(owner);
    await createLiveSession(room.id);
    const viewer = await createUser({ balanceCents: 20000 });
    await post(`/api/rooms/${room.slug}/tip`, viewer, { amount_cents: 2000 });
    await post(`/api/rooms/${room.slug}/tip`, viewer, { amount_cents: 3000, message: "otra" });
    // Algo de hace un mes: cuenta en «desde siempre», no en hoy ni en la transmisión.
    await env.DB.prepare("INSERT INTO ledger (id, user_id, amount_cents, type, idem_key, created_at) VALUES ('ldg_viejo', ?, 1000, 'propina_recibida', 'viejo', unixepoch() - 30*86400)").bind(owner).run();
    const r = await app.request("/api/wallet/marcador", { headers: { Cookie: await cookieFor(owner) } }, env);
    const m = (await r.json()) as { transmision_cents: number; hoy_cents: number; siempre_cents: number; en_vivo: boolean; recientes: { tipo: string; cents: number; mensaje: string }[] };
    expect(m.en_vivo).toBe(true);
    expect(m.siempre_cents).toBe(6000);
    expect(m.hoy_cents).toBe(5000);
    expect(m.transmision_cents).toBe(5000);
    expect(m.recientes[0]).toMatchObject({ tipo: "propina", cents: 3000, mensaje: "otra" });
  });

  it("el día empieza a la medianoche de Ciudad de México", () => {
    // 19-dic-2026 05:59 UTC = 18-dic 23:59 en CDMX → el día empezó el 18 a las 06:00 UTC
    expect(inicioDelDiaCDMX(Date.UTC(2026, 11, 19, 5, 59) / 1000)).toBe(Date.UTC(2026, 11, 18, 6, 0) / 1000);
    expect(inicioDelDiaCDMX(Date.UTC(2026, 11, 19, 6, 1) / 1000)).toBe(Date.UTC(2026, 11, 19, 6, 0) / 1000);
  });
});
