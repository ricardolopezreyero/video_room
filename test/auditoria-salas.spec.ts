// RLR · Pruebas de los arreglos de la auditoría (salas en vivo, traspasos,
// cierre de transmisiones, bitácora, rescate de links, pase de la casa).
import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { app } from "../src/index";
import { cookieFor, createUser, createRoom, createLiveSession } from "./helpers";
import { crearTraspaso, ejecutarTraspaso, type Traspaso } from "../src/lib/heredable";
import { endLiveSession } from "../src/lib/room-lifecycle";
import { verificarPase } from "../src/lib/verificar-ct";
import type { Env } from "../src/env";
import type { Room, Session } from "../src/lib/db";

const E = env as unknown as Env;
const dueno = (roomId: string) => E.DB.prepare("SELECT owner_id FROM rooms WHERE id = ?").bind(roomId).first<{ owner_id: string }>().then((r) => r?.owner_id);
const do_ = (roomId: string) => E.ROOM_DO.get(E.ROOM_DO.idFromName(roomId));

describe("traspasos: la reclamación es atómica", () => {
  it("un traspaso cancelado en medio no se ejecuta aunque el objeto en memoria diga pendiente", async () => {
    const ana = await createUser(), beto = await createUser();
    const sala = await createRoom(ana);
    const t = await crearTraspaso(E, { roomId: sala.id, deUser: ana, paraEmail: `${beto}@test.local`, tipo: "traspaso", dias: 14 });
    await E.DB.prepare("UPDATE traspasos SET estado = 'cancelado' WHERE id = ?").bind(t.id).run();
    const r = await ejecutarTraspaso(E, t, beto);
    expect(r.ok).toBe(false);
    expect(await dueno(sala.id)).toBe(ana);
    // no se creó ninguna sala nueva para quien entrega ni cambió nada
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM rooms WHERE owner_id = ?").bind(ana).first<{ n: number }>())?.n).toBe(1);
    expect((await E.DB.prepare("SELECT estado FROM traspasos WHERE id = ?").bind(t.id).first<{ estado: string }>())?.estado).toBe("cancelado");
  });

  it("una herencia no se ejecuta si el dueño volvió a entrar después de pedirse", async () => {
    const ana = await createUser(), beto = await createUser();
    const sala = await createRoom(ana);
    const t = await crearTraspaso(E, { roomId: sala.id, deUser: ana, paraEmail: `${beto}@test.local`, tipo: "herencia", dias: 0 });
    await E.DB.prepare("UPDATE traspasos SET creado = unixepoch() - 100, vence = unixepoch() - 10, para_user = ? WHERE id = ?").bind(beto, t.id).run();
    // el dueño entra justo después de que el cron la seleccionó
    await E.DB.prepare("UPDATE users SET last_login = unixepoch() WHERE id = ?").bind(ana).run();
    const fila = await E.DB.prepare("SELECT * FROM traspasos WHERE id = ?").bind(t.id).first<Traspaso>();
    const r = await ejecutarTraspaso(E, fila!, beto);
    expect(r.ok).toBe(false);
    expect(await dueno(sala.id)).toBe(ana);
  });

  it("la sala vacía que recibe quien entrega no se lleva el heredero ni la venta de quien recibe", async () => {
    const ana = await createUser(), beto = await createUser();
    const salaAna = await createRoom(ana);
    const salaBeto = await createRoom(beto);
    await E.DB.prepare("INSERT INTO herederos (room_id, email) VALUES (?, 'heredero@test.local')").bind(salaBeto.id).run();
    await E.DB.prepare("UPDATE rooms SET venta_abierta = 1, venta_precio_cents = 500000 WHERE id = ?").bind(salaBeto.id).run();
    const t = await crearTraspaso(E, { roomId: salaAna.id, deUser: ana, paraEmail: `${beto}@test.local`, tipo: "traspaso", dias: 14 });
    const r = await ejecutarTraspaso(E, t, beto);
    expect(r.ok).toBe(true);
    expect(await dueno(salaAna.id)).toBe(beto);
    expect(await dueno(salaBeto.id)).toBe(ana);
    expect(await E.DB.prepare("SELECT 1 FROM herederos WHERE room_id = ?").bind(salaBeto.id).first()).toBeNull();
    expect((await E.DB.prepare("SELECT venta_abierta FROM rooms WHERE id = ?").bind(salaBeto.id).first<{ venta_abierta: number }>())?.venta_abierta).toBe(0);
  });
});

describe("cierre de la transmisión", () => {
  it("cerrar dos veces la misma sesión no repite nada ni borra el resumen guardado", async () => {
    const owner = await createUser();
    const r = await createRoom(owner);
    const sid = await createLiveSession(r.id);
    const room = await E.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(r.id).first<Room>();
    const session = await E.DB.prepare("SELECT * FROM sessions WHERE id = ?").bind(sid).first<Session>();
    const uno = await endLiveSession(E, room!, session!, undefined, { summary: { earned_cents: 1600, peak_viewers: 3, hearts: 9, comments: 2 } });
    expect(uno.earned_cents).toBe(1600);
    // el segundo cierre (cron, ausencia) llega con ceros: no debe pisar lo guardado
    const dos = await endLiveSession(E, room!, session!, undefined, { summary: { earned_cents: 0, peak_viewers: 0, hearts: 0, comments: 0 } });
    expect(dos).toMatchObject({ earned_cents: 1600, peak_viewers: 3, hearts: 9 });
    const fila = await E.DB.prepare("SELECT status, earned_cents, comments_count FROM sessions WHERE id = ?").bind(sid).first<{ status: string; earned_cents: number; comments_count: number }>();
    expect(fila).toMatchObject({ status: "ended", earned_cents: 1600, comments_count: 2 });
  });

  it("/start repetido con la misma sesión no borra el dinero acumulado; /entrada sin cifra suma cero", async () => {
    const owner = await createUser();
    const r = await createRoom(owner);
    const stub = do_(r.id);
    await stub.fetch("https://do/start", { method: "POST", body: JSON.stringify({ sessionId: "sess_a" }) });
    await stub.fetch("https://do/entrada", { method: "POST", body: JSON.stringify({ name: "x", creator_cents: 1600 }) });
    await stub.fetch("https://do/entrada", { method: "POST", body: JSON.stringify({ name: "y" }) });
    await stub.fetch("https://do/start", { method: "POST", body: JSON.stringify({ sessionId: "sess_a" }) });
    const resumen = await (await stub.fetch("https://do/stop", { method: "POST" })).json<{ earned_cents: number }>();
    expect(resumen.earned_cents).toBe(1600);
  });

  it("si la sala ya se vació, un segundo cierre recupera las cifras reales y no toca la transmisión nueva", async () => {
    const owner = await createUser();
    const r = await createRoom(owner);
    const sid = await createLiveSession(r.id);
    const stub = do_(r.id);
    await stub.fetch("https://do/start", { method: "POST", body: JSON.stringify({ sessionId: sid }) });
    await stub.fetch("https://do/entrada", { method: "POST", body: JSON.stringify({ name: "x", creator_cents: 1600 }) });
    // La sala se vacía (cierre por ausencia) pero la base nunca se enteró…
    await stub.fetch("https://do/stop", { method: "POST" });
    // …y el creador ya abrió otra.
    await stub.fetch("https://do/start", { method: "POST", body: JSON.stringify({ sessionId: "sess_nueva" }) });
    await stub.fetch("https://do/entrada", { method: "POST", body: JSON.stringify({ name: "y", creator_cents: 4000 }) });
    const room = await E.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(r.id).first<Room>();
    const session = await E.DB.prepare("SELECT * FROM sessions WHERE id = ?").bind(sid).first<Session>();
    expect((await endLiveSession(E, room!, session!)).earned_cents).toBe(1600);
    const nueva = await (await stub.fetch("https://do/stop?session=sess_nueva", { method: "POST" })).json<{ earned_cents: number }>();
    expect(nueva.earned_cents).toBe(4000);
  });

  it("la limpieza no cierra una transmisión larga si el creador sigue al aire", async () => {
    const owner = await createUser();
    const r = await createRoom(owner);
    const sid = await createLiveSession(r.id);
    const stub = do_(r.id);
    expect(await (await stub.fetch(`https://do/creador-al-aire?session=${sid}`)).json()).toEqual({ al_aire: false });
    await stub.fetch("https://do/start", { method: "POST", body: JSON.stringify({ sessionId: sid }) });
    await stub.fetch("https://do/set-sfu-session", { method: "POST", body: JSON.stringify({ sfuSessionId: "sfu_x", tracks: [] }) });
    // sin la pestaña del creador conectada no está al aire
    expect(await (await stub.fetch(`https://do/creador-al-aire?session=${sid}`)).json()).toEqual({ al_aire: false });
    await stub.fetch("https://do/stop", { method: "POST" });
  });
});

describe("bitácora: CSV sin fórmulas", () => {
  it("un nombre que empieza con = se exporta como texto", async () => {
    const owner = await createUser(), otro = await createUser();
    await E.DB.prepare("INSERT INTO bloqueos (id, owner_id, user_id, email, nombre, origen) VALUES ('blq_csv', ?, ?, 'x@test.local', '=HYPERLINK(\"http://x\")', 'sala')").bind(owner, otro).run();
    const res = await app.request("/api/bitacora/bloqueados/csv", { headers: { Cookie: await cookieFor(owner) } }, env);
    const texto = new TextDecoder().decode(new Uint8Array(await res.arrayBuffer()));
    expect(texto).toContain(`"'=HYPERLINK(""http://x"")"`);
    expect(texto).not.toContain(`"=HYPERLINK`);
  });
});

describe("rescate de links", () => {
  const a = async (path: string) => { const r = await app.request(path, { redirect: "manual" }, env); return `${r.status} ${r.headers.get("location") ?? ""}`.trim(); };
  it("con texto pegado que lleva a dos salas no adivina", async () => {
    const u1 = await createUser(), u2 = await createUser();
    await createRoom(u1, "audit-ana");
    await createRoom(u2, "audit-luis");
    expect(await a("/audit-ana-audit-luis")).not.toMatch(/^302/);
    expect(await a("/audit-ana-te-espero")).toBe("302 /audit-ana");
  });
  it("una palabra como «constructor» no truena", async () => {
    expect((await app.request("/constructor", { redirect: "manual" }, env)).status).toBe(404);
  });
});

describe("pase de la casa", () => {
  it("un pase con cabecera null o firma mal codificada devuelve null, no truena", async () => {
    const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/=+$/, "");
    expect(await verificarPase(`${b64(null)}.${b64({})}.xx`, "veme.la")).toBeNull();
    expect(await verificarPase(`${b64({ alg: "ES256" })}.${b64(null)}.%%%`, "veme.la")).toBeNull();
  });
});
