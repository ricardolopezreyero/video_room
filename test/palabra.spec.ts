import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { app } from "../src/index";
import { cookieFor, createUser, createRoom, createLiveSession } from "./helpers";

type Invitado = { user_id: string; sfuSessionId: string | null; video: boolean; tamano: number; acomodo: { x: number; y: number; w: number; h: number } | null };
const DO = (roomId: string) => (env as unknown as { ROOM_DO: DurableObjectNamespace }).ROOM_DO.get((env as unknown as { ROOM_DO: DurableObjectNamespace }).ROOM_DO.idFromName(roomId));
const post = (path: string, cookie: string, body: unknown) =>
  app.request(path, { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify(body) }, env);
const invitadosDe = async (roomId: string) => ((await (await DO(roomId).fetch("https://do/invitados")).json()) as { invitados: Invitado[] }).invitados;

describe("la palabra", () => {
  it("solo el creador la da o la quita, y no a alguien bloqueado", async () => {
    const owner = await createUser();
    const room = await createRoom(owner);
    await DO(room.id).fetch("https://do/start", { method: "POST", body: JSON.stringify({ sessionId: await createLiveSession(room.id) }) });
    const viewer = await createUser();
    const otro = await createUser();

    expect((await post(`/api/rooms/${room.slug}/palabra`, await cookieFor(otro), { user_id: viewer, dar: true })).status).toBe(403);
    const ok = await post(`/api/rooms/${room.slug}/palabra`, await cookieFor(owner), { user_id: viewer, dar: true });
    expect(ok.status).toBe(200);
    expect((await invitadosDe(room.id)).map((i) => i.user_id)).toEqual([viewer]);

    await post(`/api/rooms/${room.slug}/block`, await cookieFor(owner), { user_id: otro });
    expect((await post(`/api/rooms/${room.slug}/palabra`, await cookieFor(owner), { user_id: otro, dar: true })).status).toBe(400);

    await post(`/api/rooms/${room.slug}/palabra`, await cookieFor(owner), { user_id: viewer, dar: false });
    expect(await invitadosDe(room.id)).toEqual([]);
  });

  it("publicar exige pase vigente y palabra, en ese orden", async () => {
    const owner = await createUser();
    const room = await createRoom(owner);
    await DO(room.id).fetch("https://do/start", { method: "POST", body: JSON.stringify({ sessionId: await createLiveSession(room.id) }) });
    const sinPase = await createUser({ balanceCents: 10000 });
    const conPase = await createUser({ balanceCents: 10000 });
    const conPalabra = await createUser({ balanceCents: 10000 });
    for (const u of [conPase, conPalabra]) expect((await post(`/api/rooms/${room.slug}/pass`, await cookieFor(u), { device_id: "web" })).status).toBe(200);
    await post(`/api/rooms/${room.slug}/palabra`, await cookieFor(owner), { user_id: conPalabra, dar: true });

    const cuerpo = { sdp: "v=0", tracks: [{ mid: "0", trackName: "audio" }], video: false };
    expect((await post(`/api/rooms/${room.slug}/invitado/publish`, await cookieFor(sinPase), cuerpo)).status).toBe(402);
    const sinPalabra = await post(`/api/rooms/${room.slug}/invitado/publish`, await cookieFor(conPase), cuerpo);
    expect(sinPalabra.status).toBe(403);
    expect(((await sinPalabra.json()) as { error: string }).error).toBe("sin_palabra");
    // Con pase y palabra pasa las dos puertas: lo que sigue ya es el SFU.
    expect((await post(`/api/rooms/${room.slug}/invitado/publish`, await cookieFor(conPalabra), { sdp: "", tracks: [] })).status).toBe(400);
    // Suscribirse a quien todavía no publica: no está al aire.
    expect((await post(`/api/rooms/${room.slug}/invitado/subscribe`, await cookieFor(conPase), { user_id: conPalabra })).status).toBe(404);
  });

  it("el DO: al aire solo quien publicó, tope de cuatro, y la expulsión se la quita", async () => {
    const owner = await createUser();
    const room = await createRoom(owner);
    await DO(room.id).fetch("https://do/start", { method: "POST", body: JSON.stringify({ sessionId: await createLiveSession(room.id) }) });
    const cookie = await cookieFor(owner);
    const gente = [];
    for (let i = 0; i < 5; i++) gente.push(await createUser());
    for (let i = 0; i < 4; i++) expect((await post(`/api/rooms/${room.slug}/palabra`, cookie, { user_id: gente[i], dar: true })).status).toBe(200);
    expect((await post(`/api/rooms/${room.slug}/palabra`, cookie, { user_id: gente[4], dar: true })).status).toBe(409);

    const publica = (uid: string) => DO(room.id).fetch("https://do/invitado-publica", { method: "POST", body: JSON.stringify({ user_id: uid, sfuSessionId: "sfu_" + uid, tracks: [{ mid: "0", trackName: "audio" }], video: true }) });
    expect((await publica(gente[4])).status).toBe(403);
    expect((await publica(gente[0])).status).toBe(200);
    const lista = await invitadosDe(room.id);
    expect(lista.find((i) => i.user_id === gente[0])).toMatchObject({ sfuSessionId: "sfu_" + gente[0], video: true });
    expect(lista.find((i) => i.user_id === gente[1])?.sfuSessionId).toBeNull();

    await post(`/api/rooms/${room.slug}/kick`, cookie, { user_id: gente[0] });
    expect((await invitadosDe(room.id)).map((i) => i.user_id)).not.toContain(gente[0]);
    // Quien la deja por su cuenta
    await post(`/api/rooms/${room.slug}/invitado/salir`, await cookieFor(gente[1]), {});
    expect((await invitadosDe(room.id)).map((i) => i.user_id)).toEqual([gente[2], gente[3]]);
    // Al terminar la transmisión no queda nadie al aire
    await DO(room.id).fetch("https://do/stop", { method: "POST" });
    expect(await invitadosDe(room.id)).toEqual([]);
  });

  it("el tamaño lo pone el creador y solo una persona está en grande", async () => {
    const owner = await createUser();
    const room = await createRoom(owner);
    await DO(room.id).fetch("https://do/start", { method: "POST", body: JSON.stringify({ sessionId: await createLiveSession(room.id) }) });
    const cookie = await cookieFor(owner);
    const a = await createUser(), b = await createUser(), otro = await createUser();
    for (const u of [a, b]) await post(`/api/rooms/${room.slug}/palabra`, cookie, { user_id: u, dar: true });

    expect((await post(`/api/rooms/${room.slug}/palabra/tamano`, await cookieFor(otro), { user_id: a, tamano: 3 })).status).toBe(403);
    expect((await post(`/api/rooms/${room.slug}/palabra/tamano`, cookie, { user_id: a, tamano: 7 })).status).toBe(400);
    expect((await post(`/api/rooms/${room.slug}/palabra/tamano`, cookie, { user_id: otro, tamano: 2 })).status).toBe(404);

    expect((await post(`/api/rooms/${room.slug}/palabra/tamano`, cookie, { user_id: a, tamano: 3 })).status).toBe(200);
    let lista = await invitadosDe(room.id);
    expect(lista.find((i) => i.user_id === a)?.tamano).toBe(3);
    expect(lista.find((i) => i.user_id === b)?.tamano).toBe(1);

    await post(`/api/rooms/${room.slug}/palabra/tamano`, cookie, { user_id: b, tamano: 4 });
    lista = await invitadosDe(room.id);
    expect(lista.find((i) => i.user_id === a)?.tamano).toBe(1);
    expect(lista.find((i) => i.user_id === b)?.tamano).toBe(4);
  });

  it("acomodo libre y mesa: solo el creador, con límites, y se excluyen con el tamaño", async () => {
    const owner = await createUser();
    const room = await createRoom(owner);
    await DO(room.id).fetch("https://do/start", { method: "POST", body: JSON.stringify({ sessionId: await createLiveSession(room.id) }) });
    const cookie = await cookieFor(owner);
    const a = await createUser(), otro = await createUser();
    await post(`/api/rooms/${room.slug}/palabra`, cookie, { user_id: a, dar: true });
    await post(`/api/rooms/${room.slug}/palabra/tamano`, cookie, { user_id: a, tamano: 3 });

    expect((await post(`/api/rooms/${room.slug}/palabra/acomodo`, await cookieFor(otro), { user_id: a, acomodo: { x: 10, y: 10, w: 30, h: 30 } })).status).toBe(403);
    expect((await post(`/api/rooms/${room.slug}/palabra/acomodo`, cookie, { user_id: a, acomodo: { x: 10, y: 10, w: 3, h: 30 } })).status).toBe(400);
    const r = await post(`/api/rooms/${room.slug}/palabra/acomodo`, cookie, { user_id: a, acomodo: { x: 90, y: 95.26, w: 30, h: 30 } });
    expect(r.status).toBe(200);
    // Se acota al escenario y se redondea a décimas
    expect(((await r.json()) as { acomodo: unknown }).acomodo).toEqual({ x: 70, y: 70, w: 30, h: 30 });
    let inv = (await invitadosDe(room.id)).find((i) => i.user_id === a);
    expect(inv?.tamano).toBe(1);
    expect(inv?.acomodo).toEqual({ x: 70, y: 70, w: 30, h: 30 });
    // Volver a un tamaño borra el acomodo libre
    await post(`/api/rooms/${room.slug}/palabra/tamano`, cookie, { user_id: a, tamano: 2 });
    inv = (await invitadosDe(room.id)).find((i) => i.user_id === a);
    expect(inv?.acomodo).toBeNull();

    expect((await post(`/api/rooms/${room.slug}/palabra/escena`, await cookieFor(otro), { modo: "mesa" })).status).toBe(403);
    expect((await post(`/api/rooms/${room.slug}/palabra/escena`, cookie, { modo: "circo" })).status).toBe(400);
    expect((await post(`/api/rooms/${room.slug}/palabra/escena`, cookie, { modo: "mesa" })).status).toBe(200);
    expect(((await (await DO(room.id).fetch("https://do/invitados")).json()) as { escena: string }).escena).toBe("mesa");
    await DO(room.id).fetch("https://do/stop", { method: "POST" });
    expect(((await (await DO(room.id).fetch("https://do/invitados")).json()) as { escena: string }).escena).toBe("fichas");
  });

  it("compartir pantalla se avisa a la sala y solo con la palabra", async () => {
    const owner = await createUser();
    const room = await createRoom(owner);
    await DO(room.id).fetch("https://do/start", { method: "POST", body: JSON.stringify({ sessionId: await createLiveSession(room.id) }) });
    const a = await createUser(), otro = await createUser();
    await post(`/api/rooms/${room.slug}/palabra`, await cookieFor(owner), { user_id: a, dar: true });
    expect((await post(`/api/rooms/${room.slug}/invitado/pantalla`, await cookieFor(otro), { pantalla: true })).status).toBe(403);
    expect((await post(`/api/rooms/${room.slug}/invitado/pantalla`, await cookieFor(a), { pantalla: true })).status).toBe(200);
    const inv = ((await (await DO(room.id).fetch("https://do/invitados")).json()) as { invitados: { user_id: string; pantalla?: boolean }[] }).invitados.find((i) => i.user_id === a);
    expect(inv?.pantalla).toBe(true);
  });

  it("un corte de conexión no le quita la palabra: tiene 30 s para volver", async () => {
    const owner = await createUser();
    const room = await createRoom(owner);
    await DO(room.id).fetch("https://do/start", { method: "POST", body: JSON.stringify({ sessionId: await createLiveSession(room.id) }) });
    const invitado = await createUser();
    await post(`/api/rooms/${room.slug}/palabra`, await cookieFor(owner), { user_id: invitado, dar: true });
    const res = await app.request(`/ws/room/${room.slug}?cid=c1`, { headers: { Upgrade: "websocket", Cookie: await cookieFor(invitado) } }, env);
    const ws = res.webSocket!; ws.accept();
    await new Promise((r) => setTimeout(r, 200));
    ws.close(1000, "se fue el wifi");
    await new Promise((r) => setTimeout(r, 300));
    const lista = await invitadosDe(room.id);
    const inv = lista.find((i) => i.user_id === invitado) as (Invitado & { fueraDesde?: number }) | undefined;
    expect(inv).toBeTruthy();
    expect(typeof inv!.fueraDesde).toBe("number");
    // Vuelve: deja de contar como ausente
    const res2 = await app.request(`/ws/room/${room.slug}?cid=c2`, { headers: { Upgrade: "websocket", Cookie: await cookieFor(invitado) } }, env);
    res2.webSocket!.accept();
    await new Promise((r) => setTimeout(r, 200));
    const de_vuelta = (await invitadosDe(room.id)).find((i) => i.user_id === invitado) as (Invitado & { fueraDesde?: number }) | undefined;
    expect(de_vuelta?.fueraDesde).toBeUndefined();
    res2.webSocket!.close();
  });
});
