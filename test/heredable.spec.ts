import { describe, it, expect, vi, afterEach } from "vitest";
import { env } from "cloudflare:test";
import { app } from "../src/index";
import { cookieFor, createUser, createRoom, createLiveSession } from "./helpers";
import { revisarTraspasos } from "../src/lib/heredable";
import { guardarFotoDeGoogle } from "../src/lib/fotos";
import type { Env } from "../src/env";

const E = env as unknown as Env;
const pedir = async (ruta: string, uid?: string, metodo = "GET", cuerpo?: unknown) =>
  app.request(ruta, {
    method: metodo,
    headers: Object.assign({ "Content-Type": "application/json" }, uid ? { Cookie: await cookieFor(uid) } : {}),
    body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
    redirect: "manual",
  }, env);
const correoDe = (uid: string) => `${uid}@test.local`;
const dueno = (roomId: string) => E.DB.prepare("SELECT owner_id FROM rooms WHERE id = ?").bind(roomId).first<{ owner_id: string }>().then((r) => r?.owner_id);

describe("la sala es heredable", () => {
  it("traspaso: el link se va completo, la otra persona deja su sala vacía a quien entrega", async () => {
    const ana = await createUser(), beto = await createUser();
    const salaAna = await createRoom(ana, "sala-de-ana");
    const salaBeto = await createRoom(beto, "777001");
    // no se puede a uno mismo ni a un correo inválido
    expect((await pedir("/api/cuenta/traspaso", ana, "POST", { email: correoDe(ana) })).status).toBe(400);
    expect((await pedir("/api/cuenta/traspaso", ana, "POST", { email: "no-es-correo" })).status).toBe(400);
    expect((await pedir("/api/cuenta/traspaso", ana, "POST", { email: correoDe(beto) })).status).toBe(200);
    const t = await E.DB.prepare("SELECT codigo FROM traspasos WHERE room_id = ? AND estado = 'pendiente'").bind(salaAna.id).first<{ codigo: string }>();
    // lo público de la invitación
    const info = await (await pedir(`/api/traspasos/${t!.codigo}`, beto)).json() as Record<string, unknown>;
    expect(info).toMatchObject({ de: ana, slug: "sala-de-ana", estado: "pendiente", es_para_ti: true, tu_sala_tiene_historia: false });
    // alguien más no puede aceptarla
    const otro = await createUser();
    expect((await pedir(`/api/traspasos/${t!.codigo}/aceptar`, otro, "POST")).status).toBe(403);
    // en vivo, no
    const vivo = await createLiveSession(salaAna.id);
    expect((await pedir(`/api/traspasos/${t!.codigo}/aceptar`, beto, "POST")).status).toBe(409);
    await E.DB.prepare("UPDATE sessions SET status = 'ended' WHERE id = ?").bind(vivo).run();
    const r = await pedir(`/api/traspasos/${t!.codigo}/aceptar`, beto, "POST");
    expect(r.status).toBe(200);
    expect(await dueno(salaAna.id)).toBe(beto);
    expect(await dueno(salaBeto.id)).toBe(ana);
    // el link sigue llevando a la misma sala
    expect((await pedir("/sala-de-ana")).status).toBe(200);
    // la invitación ya no sirve otra vez
    expect((await pedir(`/api/traspasos/${t!.codigo}/aceptar`, beto, "POST")).status).toBe(410);
  });

  it("quien ya tiene una sala con historia no puede recibir otra", async () => {
    const ana = await createUser(), beto = await createUser();
    const salaAna = await createRoom(ana);
    const salaBeto = await createRoom(beto);
    await createLiveSession(salaBeto.id);
    await pedir("/api/cuenta/traspaso", ana, "POST", { email: correoDe(beto) });
    const t = await E.DB.prepare("SELECT codigo FROM traspasos WHERE room_id = ?").bind(salaAna.id).first<{ codigo: string }>();
    const r = await pedir(`/api/traspasos/${t!.codigo}/aceptar`, beto, "POST");
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ error: "ya_tienes_sala" });
    expect(await dueno(salaAna.id)).toBe(ana);
  });

  it("herencia: un año sin entrar, el heredero la pide; si el dueño entra se cancela; si no, pasa sola", async () => {
    const ana = await createUser(), beto = await createUser();
    const sala = await createRoom(ana, "sala-heredable");
    expect((await pedir("/api/cuenta/heredero", ana, "PUT", { email: correoDe(beto).toUpperCase() })).status).toBe(200);
    // todavía no: Ana entró hace poco
    await E.DB.prepare("UPDATE users SET last_login = unixepoch() WHERE id = ?").bind(ana).run();
    expect((await pedir("/api/cuenta/herencia/sala-heredable", beto, "POST")).status).toBe(409);
    // otra persona no es heredera
    const otro = await createUser();
    expect((await pedir("/api/cuenta/herencia/sala-heredable", otro, "POST")).status).toBe(403);
    // un año y un día sin entrar
    const haceUnAno = Math.floor(Date.now() / 1000) - 366 * 86400;
    await E.DB.prepare("UPDATE users SET last_login = ? WHERE id = ?").bind(haceUnAno, ana).run();
    const d = await (await pedir("/api/cuenta/heredable", beto)).json() as { heredo: { slug: string; se_puede_pedir: boolean }[] };
    expect(d.heredo[0]).toMatchObject({ slug: "sala-heredable", se_puede_pedir: true });
    expect((await pedir("/api/cuenta/herencia/sala-heredable", beto, "POST")).status).toBe(200);
    // el plazo de aviso vence → el cron la pasa
    await E.DB.prepare("UPDATE traspasos SET vence = unixepoch() - 1, creado = unixepoch() - 10 WHERE room_id = ? AND tipo = 'herencia'").bind(sala.id).run();
    const r = await revisarTraspasos(E);
    expect(r.heredadas).toBe(1);
    expect(await dueno(sala.id)).toBe(beto);
    // Ana se queda con una sala nueva: nadie sin link
    expect(await E.DB.prepare("SELECT COUNT(*) AS n FROM rooms WHERE owner_id = ?").bind(ana).first<{ n: number }>().then((x) => x!.n)).toBe(1);
  });

  it("si el dueño entra antes del plazo, la herencia pedida se cancela", async () => {
    const ana = await createUser(), beto = await createUser();
    const sala = await createRoom(ana);
    await pedir("/api/cuenta/heredero", ana, "PUT", { email: correoDe(beto) });
    await E.DB.prepare("UPDATE users SET last_login = unixepoch() - 400 * 86400 WHERE id = ?").bind(ana).run();
    expect((await pedir(`/api/cuenta/herencia/${sala.slug}`, beto, "POST")).status).toBe(200);
    // Ana entra (lo que hace el login): last_login nuevo → el cron no la pasa
    await E.DB.prepare("UPDATE users SET last_login = unixepoch() + 5 WHERE id = ?").bind(ana).run();
    await E.DB.prepare("UPDATE traspasos SET vence = unixepoch() - 1 WHERE room_id = ? AND tipo = 'herencia'").bind(sala.id).run();
    expect((await revisarTraspasos(E)).heredadas).toBe(0);
    expect(await dueno(sala.id)).toBe(ana);
  });
});

describe("tus colores", () => {
  it("guarda letra y fondo, rechaza lo que no se lee, y la sala los lleva", async () => {
    const ana = await createUser();
    await createRoom(ana, "sala-con-color");
    expect((await pedir("/api/cuenta/tema", undefined, "PUT", { letra: "#000000", fondo: "#ffffff" })).status).toBe(401);
    expect((await pedir("/api/cuenta/tema", ana, "PUT", { letra: "#777777", fondo: "#888888" })).status).toBe(400);
    expect((await pedir("/api/cuenta/tema", ana, "PUT", { letra: "javascript:x", fondo: "#ffffff" })).status).toBe(400);
    const ok = await pedir("/api/cuenta/tema", ana, "PUT", { letra: "#1C1A17", fondo: "#F3EFE7" });
    expect(await ok.json()).toMatchObject({ ok: true, tema: { letra: "#1c1a17", fondo: "#f3efe7" } });
    expect(await (await pedir("/api/wallet/me", ana)).json()).toMatchObject({ tema: { letra: "#1c1a17", fondo: "#f3efe7" } });
    const html = await (await pedir("/sala-con-color")).text();
    expect(html).toContain(":root{--tinta:#1c1a17;--lienzo:#f3efe7}");
    // vacío = de vuelta al blanco y negro
    await pedir("/api/cuenta/tema", ana, "PUT", {});
    expect(await (await pedir("/sala-con-color")).text()).not.toContain("tema-propio");
  });
});

describe("la foto de Google, copiada a la casa", () => {
  afterEach(() => vi.restoreAllMocks());
  it("se copia una vez, se sirve con caché de un año y solo se renueva si Google trae otra", async () => {
    const ana = await createUser();
    const g1 = "https://lh3.googleusercontent.com/a/foto-uno=s96-c";
    const bytes = new Uint8Array(800).fill(7);
    const espia = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(bytes, { headers: { "Content-Type": "image/jpeg" } }));
    const liga = await guardarFotoDeGoogle(E, ana, g1);
    expect(liga).toMatch(new RegExp(`/foto-perfil/${ana}/[0-9a-f]{12}\\.jpg$`));
    expect(String(espia.mock.calls[0][0])).toContain("=s512-c");
    // la misma foto de Google: no se vuelve a bajar
    expect(await guardarFotoDeGoogle(E, ana, g1)).toBeNull();
    expect(espia).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
    const r = await pedir(new URL(liga!).pathname);
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toContain("immutable");
    expect((await r.arrayBuffer()).byteLength).toBe(800);
    // Google trae otra: liga nueva
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new Uint8Array(900).fill(9), { headers: { "Content-Type": "image/jpeg" } }));
    const liga2 = await guardarFotoDeGoogle(E, ana, "https://lh3.googleusercontent.com/a/foto-dos=s96-c");
    expect(liga2).not.toBe(liga);
    // nada que no sea de Google se baja
    expect(await guardarFotoDeGoogle(E, ana, "https://ejemplo.com/foto.jpg")).toBeNull();
    expect((await pedir(`/foto-perfil/${ana}/zzz.jpg`)).status).toBe(404);
  });
});
