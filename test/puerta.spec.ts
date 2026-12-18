import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { app } from "../src/index";
import { cookieFor, createUser, createRoom, createLiveSession } from "./helpers";

const NS = () => (env as unknown as { ROOM_DO: DurableObjectNamespace }).ROOM_DO;
const DO = (roomId: string) => NS().get(NS().idFromName(roomId));
const post = (path: string, cookie: string, body: unknown) =>
  app.request(path, { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify(body) }, env);

// Abre el socket de la sala y junta lo que llega.
async function socket(slug: string, cookie?: string) {
  const res = await app.request(`/ws/room/${slug}?cid=c${Math.random()}`, { headers: { Upgrade: "websocket", ...(cookie ? { Cookie: cookie } : {}) } }, env);
  const ws = res.webSocket!;
  const llegó: Record<string, unknown>[] = [];
  ws.addEventListener("message", (e) => llegó.push(JSON.parse(String(e.data))));
  ws.accept();
  return { ws, llegó };
}
const espera = (ms = 500) => new Promise((r) => setTimeout(r, ms));

describe("la puerta", () => {
  it("sin pase el chat llega como sombra; con pase, de verdad", async () => {
    const owner = await createUser();
    const room = await createRoom(owner);
    const sessionId = await createLiveSession(room.id);
    await DO(room.id).fetch("https://do/start", { method: "POST", body: JSON.stringify({ sessionId }) });
    const pagó = await createUser({ balanceCents: 10000 });
    expect((await post(`/api/rooms/${room.slug}/pass`, await cookieFor(pagó), { device_id: "web" })).status).toBe(200);
    await DO(room.id).fetch("https://do/comment", { method: "POST", body: JSON.stringify({ id: "cm1", user_id: pagó, name: "Persona Secreta", body: "mi pregunta privada", is_owner: false }) });

    const afuera = await socket(room.slug);
    const adentro = await socket(room.slug, await cookieFor(pagó));
    await espera();
    const ini = (s: { llegó: Record<string, unknown>[] }) => s.llegó.find((m) => m.type === "chat_inicio") as { mensajes: Record<string, unknown>[]; puerta: boolean };
    expect(ini(afuera).puerta).toBe(true);
    expect(JSON.stringify(ini(afuera))).not.toContain("Persona Secreta");
    expect(JSON.stringify(ini(afuera))).not.toContain("privada");
    const sombra = ini(afuera).mensajes.find((m) => m.kind === "msg")!;
    expect(sombra).toMatchObject({ sombra: true, n: "Persona Secreta".length, b: "mi pregunta privada".length });
    expect(ini(adentro).puerta).toBe(false);
    expect(JSON.stringify(ini(adentro))).toContain("mi pregunta privada");

    // En vivo: un comentario nuevo y una propina
    await DO(room.id).fetch("https://do/comment", { method: "POST", body: JSON.stringify({ id: "cm2", user_id: "otra_persona", name: "Persona Secreta", body: "otra cosa", is_owner: false }) });
    await DO(room.id).fetch("https://do/tip", { method: "POST", body: JSON.stringify({ from: "Persona Secreta", amount_cents: 5000, message: "gracias" }) });
    await espera();
    const textoAfuera = JSON.stringify(afuera.llegó);
    expect(textoAfuera).not.toContain("otra cosa");
    expect(textoAfuera).not.toContain("gracias");
    expect(textoAfuera).not.toContain("Persona Secreta");
    expect(afuera.llegó.filter((m) => m.type === "comment" && m.sombra).length).toBe(2);
    expect(afuera.llegó.some((m) => m.type === "tip" || m.type === "pinned")).toBe(false);
    expect(JSON.stringify(adentro.llegó)).toContain("otra cosa");
    expect(adentro.llegó.some((m) => m.type === "tip")).toBe(true);
    afuera.ws.close(); adentro.ws.close();
  });

  it("la miniatura difuminada: solo el creador la manda y solo la puerta la recibe", async () => {
    const owner = await createUser();
    const room = await createRoom(owner);
    const sessionId = await createLiveSession(room.id);
    await DO(room.id).fetch("https://do/start", { method: "POST", body: JSON.stringify({ sessionId }) });
    const creador = await socket(room.slug, await cookieFor(owner));
    const afuera = await socket(room.slug);
    const colado = await socket(room.slug, await cookieFor(await createUser()));
    await espera();
    const img = "data:image/jpeg;base64,AAAA";
    colado.ws.send(JSON.stringify({ type: "vista", img: img + "falsa" }));
    creador.ws.send(JSON.stringify({ type: "vista", img }));
    await espera();
    expect(afuera.llegó.filter((m) => m.type === "vista").map((m) => m.img)).toEqual([img]);
    expect(creador.llegó.some((m) => m.type === "vista")).toBe(false);
    // Quien llega después a la puerta la recibe al conectarse
    const tarde = await socket(room.slug);
    await espera();
    expect(tarde.llegó.some((m) => m.type === "vista" && m.img === img)).toBe(true);
    for (const s of [creador, afuera, colado, tarde]) s.ws.close();
  });

  it("el historial del chat exige estar adentro", async () => {
    const owner = await createUser();
    const room = await createRoom(owner);
    await createLiveSession(room.id);
    const sinPase = await createUser();
    const r = await app.request(`/api/rooms/${room.slug}/chat`, { headers: { Cookie: await cookieFor(sinPase) } }, env);
    expect(r.status).toBe(402);
    const b = await app.request(`/api/rooms/${room.slug}/chat/buscar?q=hola`, { headers: { Cookie: await cookieFor(sinPase) } }, env);
    expect(b.status).toBe(402);
    expect((await app.request(`/api/rooms/${room.slug}/chat`, { headers: { Cookie: await cookieFor(owner) } }, env)).status).toBe(200);
  });
});
