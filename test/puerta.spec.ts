// RLR · La puerta de la sala (sala de espera, conocidos, bloqueos) y la bitácora.
import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { app } from "../src/index";
import { cookieFor, createUser, createRoom, createLiveSession } from "./helpers";

const J = { "Content-Type": "application/json" };
async function post(path: string, uid: string, body: unknown = {}) {
  return app.request(path, { method: "POST", headers: { ...J, Cookie: await cookieFor(uid) }, body: JSON.stringify(body) }, env);
}
async function get(path: string, uid: string) {
  return app.request(path, { headers: { Cookie: await cookieFor(uid) } }, env);
}
async function saldo(uid: string) {
  return (await env.DB.prepare("SELECT balance_cents FROM users WHERE id = ?").bind(uid).first<{ balance_cents: number }>())!.balance_cents;
}

describe("la puerta de la sala", () => {
  it("con sala de espera: nadie paga mientras espera; entra y paga cuando el creador lo deja pasar", async () => {
    const owner = await createUser();
    const room = await createRoom(owner, `espera-${Date.now()}`);
    await createLiveSession(room.id);
    const fan = await createUser({ balanceCents: 10000 });

    expect((await post(`/api/rooms/${room.slug}/settings`, owner, { puerta: "espera" })).status).toBe(200);

    const r1 = await post(`/api/rooms/${room.slug}/pass`, fan);
    expect(r1.status).toBe(202);
    expect(((await r1.json()) as { error: string }).error).toBe("en_espera");
    expect(await saldo(fan)).toBe(10000);

    const lista = (await (await get(`/api/rooms/${room.slug}/espera`, owner)).json()) as { lista: { uid: string }[] };
    expect(lista.lista.map((e) => e.uid)).toEqual([fan]);

    // Solo el dueño decide.
    expect((await post(`/api/rooms/${room.slug}/espera`, fan, { user_id: fan, accion: "pasar" })).status).toBe(403);
    expect((await post(`/api/rooms/${room.slug}/espera`, owner, { user_id: fan, accion: "pasar" })).status).toBe(200);

    const r2 = await post(`/api/rooms/${room.slug}/pass`, fan);
    const j2 = (await r2.json()) as { ok: boolean; charged: boolean };
    expect(j2.ok).toBe(true);
    expect(j2.charged).not.toBe(false);
    expect(await saldo(fan)).toBe(10000 - 2000);

    const a = await env.DB.prepare("SELECT como, paso, owner_id FROM asistencia WHERE user_id = ?").bind(fan).first<{ como: string; paso: string; owner_id: string }>();
    expect(a).toEqual({ como: "pago", paso: "admitido", owner_id: owner });
  });

  it("los conocidos pasan directo (y pagan igual); a quien se le niega no puede volver a tocar en esa transmisión", async () => {
    const owner = await createUser();
    const room = await createRoom(owner, `conocidos-${Date.now()}`);
    await createLiveSession(room.id);
    const amiga = await createUser({ balanceCents: 5000 });
    const extrano = await createUser({ balanceCents: 5000 });
    await post(`/api/rooms/${room.slug}/settings`, owner, { puerta: "espera" });

    const alta = (await (await post(`/api/cuenta/conocidos`, owner, { correos: `${amiga}@TEST.local, no-es-correo` })).json()) as { agregados: number; invalidos: string[] };
    expect(alta.agregados).toBe(1);
    expect(alta.invalidos).toEqual(["no-es-correo"]);

    const r = await post(`/api/rooms/${room.slug}/pass`, amiga);
    expect(((await r.json()) as { ok: boolean }).ok).toBe(true);
    expect(await saldo(amiga)).toBe(3000);

    expect((await post(`/api/rooms/${room.slug}/pass`, extrano)).status).toBe(202);
    await post(`/api/rooms/${room.slug}/espera`, owner, { user_id: extrano, accion: "negar" });
    const otra = await post(`/api/rooms/${room.slug}/pass`, extrano);
    expect(otra.status).toBe(403);
    expect(((await otra.json()) as { error: string }).error).toBe("no_paso");
    expect(await saldo(extrano)).toBe(5000);
  });

  it("bloquear desde la sala de espera: vale para todas las salas del creador, queda en la bitácora y se puede quitar", async () => {
    const owner = await createUser();
    const sala1 = await createRoom(owner, `blq-uno-${Date.now()}`);
    const sala2 = await createRoom(owner, `blq-dos-${Date.now()}`);
    await createLiveSession(sala1.id);
    const molesto = await createUser({ balanceCents: 5000 });
    await post(`/api/rooms/${sala1.slug}/settings`, owner, { puerta: "espera" });
    await post(`/api/rooms/${sala1.slug}/pass`, molesto);
    await post(`/api/rooms/${sala1.slug}/espera`, owner, { user_id: molesto, accion: "bloquear" });

    // La otra sala del mismo creador tampoco existe para esa cuenta.
    expect((await get(`/api/rooms/${sala2.slug}/status`, molesto)).status).toBe(404);
    const pag = await get(`/${sala2.slug}`, molesto);
    expect(pag.status).toBe(302);
    expect(pag.headers.get("location")).toBe("/");

    const bl = (await (await get(`/api/bitacora/bloqueados`, owner)).json()) as { filas: { id: string; origen: string; email: string; room_slug: string; intentos: number }[]; total: number };
    expect(bl.total).toBe(1);
    expect(bl.filas[0]).toEqual(expect.objectContaining({ origen: "espera", email: `${molesto}@test.local`, room_slug: sala1.slug, intentos: 1 }));

    // Otra cuenta no puede quitar bloqueos ajenos.
    expect((await post(`/api/bitacora/bloqueados/${bl.filas[0].id}/quitar`, molesto)).status).toBe(404);
    expect((await post(`/api/bitacora/bloqueados/${bl.filas[0].id}/quitar`, owner)).status).toBe(200);
    expect((await get(`/api/rooms/${sala2.slug}/status`, molesto)).status).not.toBe(404);
    // El registro se queda, con la fecha en que se quitó.
    const despues = await env.DB.prepare("SELECT quitado_at FROM bloqueos WHERE id = ?").bind(bl.filas[0].id).first<{ quitado_at: number | null }>();
    expect(despues?.quitado_at).toBeGreaterThan(0);
  });

  it("al bloquear en vivo se le vence la hora que había pagado", async () => {
    const owner = await createUser();
    const room = await createRoom(owner, `vence-${Date.now()}`);
    const ses = await createLiveSession(room.id);
    const fan = await createUser({ balanceCents: 5000 });
    await post(`/api/rooms/${room.slug}/pass`, fan);
    await post(`/api/rooms/${room.slug}/block`, owner, { user_id: fan });
    const p = await env.DB.prepare("SELECT MAX(expires_at) AS e FROM passes WHERE session_id = ? AND user_id = ?").bind(ses, fan).first<{ e: number }>();
    expect(p!.e).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
  });
});

describe("renovar la hora", () => {
  it("solo en los últimos 10 minutos; la nueva empieza donde termina la otra y dos toques cobran una vez", async () => {
    const owner = await createUser();
    const room = await createRoom(owner, `renovar-${Date.now()}`);
    const ses = await createLiveSession(room.id);
    const fan = await createUser({ balanceCents: 10000 });
    const r = (await (await post(`/api/rooms/${room.slug}/pass`, fan)).json()) as { expires_at: number };
    expect(await saldo(fan)).toBe(8000);

    // Lejos del final: renovar no cobra.
    const pronto = (await (await post(`/api/rooms/${room.slug}/pass`, fan, { renovar: true })).json()) as { charged: boolean };
    expect(pronto.charged).toBe(false);
    expect(await saldo(fan)).toBe(8000);

    // Faltan 5 minutos.
    const vence = Math.floor(Date.now() / 1000) + 300;
    await env.DB.prepare("UPDATE passes SET expires_at = ? WHERE session_id = ? AND user_id = ?").bind(vence, ses, fan).run();
    const [a, b] = await Promise.all([
      post(`/api/rooms/${room.slug}/pass`, fan, { renovar: true }).then((x) => x.json() as Promise<{ expires_at: number }>),
      post(`/api/rooms/${room.slug}/pass`, fan, { renovar: true }).then((x) => x.json() as Promise<{ expires_at: number }>),
    ]);
    expect(await saldo(fan)).toBe(6000);
    expect(Math.max(a.expires_at, b.expires_at)).toBe(vence + 3600);
    expect(r.expires_at).toBeGreaterThan(0);
  });
});

describe("la bitácora", () => {
  it("entradas, dinero y descargas son solo del dueño", async () => {
    const owner = await createUser();
    const room = await createRoom(owner, `bitacora-${Date.now()}`);
    await createLiveSession(room.id);
    const fan = await createUser({ balanceCents: 10000 });
    await post(`/api/rooms/${room.slug}/pass`, fan);

    const ent = (await (await get(`/api/bitacora/entradas`, owner)).json()) as { filas: { email: string; pagado_cents: number; room_slug: string; como: string }[]; total: number };
    expect(ent.total).toBe(1);
    expect(ent.filas[0]).toEqual(expect.objectContaining({ email: `${fan}@test.local`, pagado_cents: 2000, room_slug: room.slug, como: "pago" }));

    const din = (await (await get(`/api/bitacora/dinero`, owner)).json()) as { filas: { email: string; pago_cents: number; te_toca_cents: number; type: string }[] };
    expect(din.filas[0]).toEqual(expect.objectContaining({ email: `${fan}@test.local`, pago_cents: 2000, type: "ganancia_entrada" }));

    // Quien pagó no ve la bitácora del creador.
    const ajena = (await (await get(`/api/bitacora/entradas`, fan)).json()) as { total: number };
    expect(ajena.total).toBe(0);

    const csv = await get(`/api/bitacora/entradas/csv`, owner);
    expect(csv.headers.get("content-type")).toContain("text/csv");
    const bytes = new Uint8Array(await csv.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const texto = new TextDecoder().decode(bytes);
    expect(texto).toContain(`${fan}@test.local`);
    expect(texto).toContain(`veme.la/${room.slug}`);

    expect((await app.request(`/api/bitacora/entradas`, {}, env)).status).toBe(401);
    expect((await get(`/api/bitacora/otra`, owner)).status).toBe(404);
  });
});
