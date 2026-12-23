// RLR · Los defectos de servidor que encontró la revisión (B15 a B28) y el
// contrato `solo_gratis` de /pass. Una prueba por defecto: cada una falla sin
// su arreglo.
import { describe, it, expect, vi, afterEach } from "vitest";
import { env } from "cloudflare:test";
import { app, cleanupStaleLiveSessions, limpiarLoViejo } from "../src/index";
import { cookieFor, createUser, createRoom, createLiveSession, darSenal } from "./helpers";
import { newId, type Room } from "../src/lib/db";
import { avisarEnVivoUnaVez } from "../src/lib/notify";
import { deliverToEndpoint, FALLOS_PARA_APAGAR, type WebhookEndpoint } from "../src/lib/webhooks";
import { avisarError } from "../src/lib/email";
import type { Env } from "../src/env";

const E = env as unknown as Env;
const post = async (ruta: string, uid: string, cuerpo: unknown = {}) =>
  app.request(ruta, { method: "POST", headers: { Cookie: await cookieFor(uid), "Content-Type": "application/json" }, body: JSON.stringify(cuerpo) }, env);
const saldo = async (uid: string) => (await E.DB.prepare("SELECT balance_cents FROM users WHERE id = ?").bind(uid).first<{ balance_cents: number }>())!.balance_cents;
const sala = (roomId: string) => E.ROOM_DO.get(E.ROOM_DO.idFromName(roomId));
const senalDe = async (roomId: string) => (await sala(roomId).fetch("https://do/sfu-session")).json<{ senal: boolean; sessionId: string | null; sfuSessionId: string | null }>();
const PISTAS = [{ mid: "0", trackName: "audio" }, { mid: "1", trackName: "video" }];
/** Envuelve la sala: `antes` corre justo antes de cada llamada cuya ruta contenga `ruta`. */
function interceptarSala(ruta: string, antes: (u: string) => Promise<Response | void>) {
  const ns = E.ROOM_DO, real = ns.get.bind(ns);
  return vi.spyOn(ns, "get").mockImplementation((id: DurableObjectId) => {
    const stub = real(id);
    return { fetch: async (u: string, i?: RequestInit) => (String(u).includes(ruta) ? ((await antes(String(u))) ?? stub.fetch(u, i)) : stub.fetch(u, i)) } as unknown as DurableObjectStub;
  });
}

afterEach(() => vi.restoreAllMocks());

describe("B15 · Calls contesta 200 pero rechaza una pista", () => {
  it("no se anota señal, no se avisa a nadie y el creador recibe el error", async () => {
    const owner = await createUser(), room = await createRoom(owner), fan = await createUser();
    await E.DB.prepare("INSERT INTO notify_me (room_id, user_id) VALUES (?, ?)").bind(room.id, fan).run();
    expect((await post(`/api/rooms/${room.slug}/start`, owner)).status).toBe(200);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
      String(url).includes("/sessions/new") ? Response.json({ sessionId: "sfu_x" })
        : Response.json({ sessionDescription: { type: "answer", sdp: "v=0" }, tracks: [{ mid: "0", trackName: "audio" }, { mid: "1", trackName: "video", errorCode: "track_error", errorDescription: "no se pudo" }] }));
    const r = await post(`/api/rooms/${room.slug}/publish`, owner, { sdp: "v=0", tracks: PISTAS });
    expect(r.status).toBe(502);
    expect(await r.json()).toMatchObject({ error: "calls_error" });
    expect((await senalDe(room.id)).senal).toBe(false);
    await new Promise((ok) => setTimeout(ok, 40));
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ?").bind(fan).first<{ n: number }>())!.n).toBe(0);
  });
});

describe("B16 · el cobro va atado a la transmisión que se vio", () => {
  it("si la transmisión termina entre la revisión de señal y el cobro, no se cobra", async () => {
    const owner = await createUser(), room = await createRoom(owner);
    const sesion = await createLiveSession(room.id);
    const viewer = await createUser({ balanceCents: 10000 });
    // Justo cuando /pass pregunta por la señal, el creador termina (en la base).
    interceptarSala("/sfu-session", async () => {
      await E.DB.prepare("UPDATE sessions SET status = 'ended', ended_at = unixepoch() WHERE id = ?").bind(sesion).run();
      return Response.json({ senal: true, sessionId: sesion });
    });
    const r = await post(`/api/rooms/${room.slug}/pass`, viewer, { device_id: "web" });
    expect(r.status).toBe(400);
    expect(await r.json()).toMatchObject({ error: "sala_cerrada" });
    expect(await saldo(viewer)).toBe(10000);
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM passes WHERE user_id = ?").bind(viewer).first<{ n: number }>())!.n).toBe(0);
  });

  it("lo mismo al renovar", async () => {
    const owner = await createUser(), room = await createRoom(owner);
    const sesion = await createLiveSession(room.id);
    const viewer = await createUser({ balanceCents: 10000 });
    await E.DB.prepare("INSERT INTO passes (id, session_id, user_id, expires_at, device_id, amount_cents, creator_cents) VALUES (?, ?, ?, unixepoch() + 300, 'web', 2000, 1600)").bind(newId("pass"), sesion, viewer).run();
    interceptarSala("/sfu-session", async () => {
      await E.DB.prepare("UPDATE sessions SET status = 'ended', ended_at = unixepoch() WHERE id = ?").bind(sesion).run();
      return Response.json({ senal: true, sessionId: sesion });
    });
    const r = await post(`/api/rooms/${room.slug}/pass`, viewer, { device_id: "web", renovar: true });
    expect(r.status).toBe(400);
    expect(await saldo(viewer)).toBe(10000);
  });

  it("la señal de OTRA transmisión no vale para cobrar esta", async () => {
    const owner = await createUser(), room = await createRoom(owner);
    await createLiveSession(room.id, { senal: false });
    await darSenal(room.id, "sess_de_otra"); // la sala va en otra sesión
    const viewer = await createUser({ balanceCents: 10000 });
    const r = await post(`/api/rooms/${room.slug}/pass`, viewer, { device_id: "web" });
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ error: "sin_senal" });
    expect(await saldo(viewer)).toBe(10000);
  });
});

describe("B17 · una publicación que llega tarde no contamina la siguiente transmisión", () => {
  it("Calls contesta cuando ya va otra sesión: ni señal ni aviso para la nueva", async () => {
    const owner = await createUser(), room = await createRoom(owner), fan = await createUser();
    await E.DB.prepare("INSERT INTO notify_me (room_id, user_id) VALUES (?, ?)").bind(room.id, fan).run();
    const a = ((await (await post(`/api/rooms/${room.slug}/start`, owner)).json()) as { session_id: string }).session_id;
    let b = "";
    // Mientras Calls «tarda», el creador termina A y arranca B.
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (String(url).includes("/sessions/new")) return Response.json({ sessionId: "sfu_de_a" });
      expect((await post(`/api/rooms/${room.slug}/stop`, owner)).status).toBe(200);
      b = ((await (await post(`/api/rooms/${room.slug}/start`, owner)).json()) as { session_id: string }).session_id;
      return Response.json({ sessionDescription: { type: "answer", sdp: "v=0" }, tracks: PISTAS });
    });
    const r = await post(`/api/rooms/${room.slug}/publish`, owner, { sdp: "v=0", tracks: PISTAS });
    expect(b && b !== a).toBeTruthy();
    expect(r.status).toBe(400);
    expect(await r.json()).toMatchObject({ error: "no_live_session" });
    const s = await senalDe(room.id);
    expect(s).toMatchObject({ senal: false, sessionId: b, sfuSessionId: null });
    await new Promise((ok) => setTimeout(ok, 40));
    expect((await E.DB.prepare("SELECT avisada_at FROM sessions WHERE id = ?").bind(b).first<{ avisada_at: number | null }>())!.avisada_at).toBeNull();
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ?").bind(fan).first<{ n: number }>())!.n).toBe(0);
  });

  it("el aviso de una sesión no marca otra, y sin transmisión no se publica", async () => {
    const owner = await createUser(), room = await createRoom(owner);
    const fila = (await E.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(room.id).first<Room>())!;
    const viva = await createLiveSession(room.id);
    expect(await avisarEnVivoUnaVez(E, fila, { id: owner, name: "C", avatar_url: null, email: "c@test.local" }, "sess_anterior")).toBe(false);
    expect((await E.DB.prepare("SELECT avisada_at FROM sessions WHERE id = ?").bind(viva).first<{ avisada_at: number | null }>())!.avisada_at).toBeNull();
    const otra = await createRoom(owner);
    expect((await post(`/api/rooms/${otra.slug}/publish`, owner, { sdp: "v=0", tracks: PISTAS })).status).toBe(400);
  });
});

describe("B18 · /start no contesta «listo» sin que la sala confirme", () => {
  it("con una sesión ya viva que la sala no conoce, /start la arranca en la sala antes de contestar", async () => {
    const owner = await createUser(), room = await createRoom(owner);
    // La fila quedó viva pero la sala nunca arrancó (el worker murió tras el INSERT).
    const huerfana = await createLiveSession(room.id, { senal: false });
    expect((await senalDe(room.id)).sessionId).toBeNull();
    const r = await post(`/api/rooms/${room.slug}/start`, owner);
    expect(await r.json()).toMatchObject({ session_id: huerfana });
    expect((await senalDe(room.id)).sessionId).toBe(huerfana);
    expect((await E.DB.prepare("SELECT arrancada_at FROM sessions WHERE id = ?").bind(huerfana).first<{ arrancada_at: number | null }>())!.arrancada_at).not.toBeNull();
  });

  it("si la sala no confirma, ningún camino contesta 200: ni el que creó la fila ni el que la encontró", async () => {
    const owner = await createUser(), room = await createRoom(owner);
    interceptarSala("/start", async () => new Response("caída", { status: 500 }));
    const [r1, r2] = await Promise.all([post(`/api/rooms/${room.slug}/start`, owner), post(`/api/rooms/${room.slug}/start`, owner)]);
    expect([r1.status, r2.status]).toEqual([502, 502]);
    expect(await E.DB.prepare("SELECT 1 FROM sessions WHERE room_id = ? AND status = 'live'").bind(room.id).first()).toBeNull();
    // Y con una fila que ya estaba: tampoco 200, y no se borra lo que no es suyo.
    const ajena = await createLiveSession(room.id, { senal: false });
    expect((await post(`/api/rooms/${room.slug}/start`, owner)).status).toBe(502);
    expect(await E.DB.prepare("SELECT 1 FROM sessions WHERE id = ? AND status = 'live'").bind(ajena).first()).not.toBeNull();
  });

  it("quien creó la fila no la borra si otro intento ya la confirmó", async () => {
    const owner = await createUser(), room = await createRoom(owner);
    // Al primer intento la sala le falla, pero entre tanto otro la confirma.
    let primera = true;
    interceptarSala("/start", async () => {
      if (!primera) return;
      primera = false;
      await E.DB.prepare("UPDATE sessions SET arrancada_at = unixepoch() WHERE room_id = ? AND status = 'live'").bind(room.id).run();
      return new Response("caída", { status: 500 });
    });
    const r = await post(`/api/rooms/${room.slug}/start`, owner);
    expect(r.status).toBe(200);
    const { session_id } = (await r.json()) as { session_id: string };
    expect(await E.DB.prepare("SELECT 1 FROM sessions WHERE id = ? AND status = 'live'").bind(session_id).first()).not.toBeNull();
  });
});

describe("B19 · el cron solo cierra con un «no está al aire» explícito", () => {
  const vieja = async (roomId: string) => {
    const id = newId("sess");
    await E.DB.prepare("INSERT INTO sessions (id, room_id, status, started_at) VALUES (?, ?, 'live', unixepoch() - 9 * 3600)").bind(id, roomId).run();
    return id;
  };
  const estado = async (id: string) => (await E.DB.prepare("SELECT status FROM sessions WHERE id = ?").bind(id).first<{ status: string }>())!.status;

  it("si la sala no contesta, contesta con error o no se le entiende, la transmisión sigue", async () => {
    const owner = await createUser();
    const respuestas: (() => Promise<Response>)[] = [
      async () => { throw new Error("sala caída"); },
      async () => new Response("error", { status: 500 }),
      async () => new Response("esto no es JSON", { status: 200 }),
      async () => Response.json({}),
    ];
    for (const responder of respuestas) {
      const room = await createRoom(owner), id = await vieja(room.id);
      interceptarSala("/creador-al-aire", responder);
      await cleanupStaleLiveSessions(E);
      vi.restoreAllMocks();
      expect(await estado(id)).toBe("live");
    }
    // Con un «no» explícito, sí se cierra.
    const room = await createRoom(owner), id = await vieja(room.id);
    await cleanupStaleLiveSessions(E);
    expect(await estado(id)).toBe("ended");
  });
});

describe("B21 y B22 · el aviso «ya está en vivo»", () => {
  it("B21: si falla antes de mandar nada, la marca se suelta y el siguiente /publish sí avisa", async () => {
    const owner = await createUser(), room = await createRoom(owner), fan = await createUser();
    await E.DB.prepare("INSERT INTO notify_me (room_id, user_id) VALUES (?, ?)").bind(room.id, fan).run();
    const fila = (await E.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(room.id).first<Room>())!;
    const sesion = await createLiveSession(room.id);
    const creador = { id: owner, name: "C", avatar_url: null, email: "c@test.local" };
    const real = E.DB.prepare.bind(E.DB);
    vi.spyOn(E.DB, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("FROM notify_me n JOIN users")) throw new Error("base ocupada");
      return real(sql);
    });
    expect(await avisarEnVivoUnaVez(E, fila, creador, sesion)).toBe(false);
    vi.restoreAllMocks();
    expect((await E.DB.prepare("SELECT avisada_at FROM sessions WHERE id = ?").bind(sesion).first<{ avisada_at: number | null }>())!.avisada_at).toBeNull();
    expect(await avisarEnVivoUnaVez(E, fila, creador, sesion)).toBe(true);
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ?").bind(fan).first<{ n: number }>())!.n).toBe(1);
  });

  it("B22: room.live sale antes que los correos, y sale aunque los correos truenen", async () => {
    const owner = await createUser(), room = await createRoom(owner), fan = await createUser();
    await E.DB.prepare("UPDATE users SET email = 'fan@correo-real.mx' WHERE id = ?").bind(fan).run();
    await E.DB.prepare("INSERT INTO notify_me (room_id, user_id) VALUES (?, ?)").bind(room.id, fan).run();
    await E.DB.prepare("INSERT INTO webhook_endpoints (id, user_id, url, secret, events) VALUES (?, ?, 'https://servidor.example.com/hook', 'whsec_x', '*')").bind(newId("whk"), owner).run();
    const fila = (await E.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(room.id).first<Room>())!;
    const sesion = await createLiveSession(room.id);
    const orden: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const u = String(url);
      if (u.includes("servidor.example.com")) orden.push(`webhook:${(JSON.parse(String((init as RequestInit).body)) as { type: string }).type}`);
      else if (u.includes("resend.com")) { orden.push("correos"); throw new Error("Resend caído"); }
      return new Response("{}", { status: 200 });
    });
    const conLlave = { ...E, RESEND_API_KEY: "re_prueba" } as Env;
    expect(await avisarEnVivoUnaVez(conLlave, fila, { id: owner, name: "C", avatar_url: null, email: "c@test.local" }, sesion)).toBe(true);
    expect(orden[0]).toBe("webhook:room.live");
    expect(orden.filter((x) => x === "webhook:room.live").length).toBe(1);
    expect(orden).toContain("correos");
  });
});

describe("B23 · solo «Probar» vuelve a encender un webhook apagado", () => {
  it("una entrega normal exitosa que venía en camino no lo revive; la prueba de su dueño sí", async () => {
    const user = await createUser(), id = newId("whk");
    await E.DB.prepare("INSERT INTO webhook_endpoints (id, user_id, url, secret, events, fallos, active) VALUES (?, ?, 'https://servidor.example.com/hook', 'whsec_x', '*', ?, 0)").bind(id, user, FALLOS_PARA_APAGAR).run();
    const e = (await E.DB.prepare("SELECT * FROM webhook_endpoints WHERE id = ?").bind(id).first<WebhookEndpoint>())!;
    const leer = () => E.DB.prepare("SELECT fallos, active FROM webhook_endpoints WHERE id = ?").bind(id).first<{ fallos: number; active: number }>();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("ok", { status: 200 }));
    expect((await deliverToEndpoint(E, e, "tip.received", {})).ok).toBe(true);
    expect(await leer()).toMatchObject({ active: 0, fallos: FALLOS_PARA_APAGAR });
    // El botón «Probar» del monedero.
    const r = await app.request(`/api/v1/webhooks/${id}/test`, { method: "POST", headers: { Cookie: await cookieFor(user) } }, env);
    expect(r.status).toBe(200);
    expect(await leer()).toMatchObject({ active: 1, fallos: 0 });
  });
});

describe("B24 · ninguna muestra vieja se queda fuera para siempre", () => {
  it("un rezago de más de 820 días también se borra, por tramos, y el cursor avanza", async () => {
    const owner = await createUser(), room = await createRoom(owner);
    const ahora = Math.floor(Date.now() / 1000), DIA = 86400;
    await E.DB.prepare("DELETE FROM counters WHERE name = 'limpieza_muestras_hasta'").run();
    // 130 sesiones de hace ~3 años (el cron llevaba meses sin correr) y una reciente.
    const viejas = Array.from({ length: 130 }, (_, i) => ({ id: newId("sess"), at: ahora - 1100 * DIA + i * 60 }));
    const reciente = newId("sess");
    for (let i = 0; i < viejas.length; i += 40) {
      await E.DB.batch(viejas.slice(i, i + 40).flatMap((s) => [
        E.DB.prepare("INSERT INTO sessions (id, room_id, status, started_at, ended_at) VALUES (?, ?, 'ended', ?, ?)").bind(s.id, room.id, s.at, s.at + 30),
        E.DB.prepare("INSERT INTO session_samples (session_id, minute, viewers) VALUES (?, 0, 1), (?, 1, 2)").bind(s.id, s.id),
      ]));
    }
    await E.DB.batch([
      E.DB.prepare("INSERT INTO sessions (id, room_id, status, started_at, ended_at) VALUES (?, ?, 'ended', ?, ?)").bind(reciente, room.id, ahora - 30 * DIA, ahora - 30 * DIA + 30),
      E.DB.prepare("INSERT INTO session_samples (session_id, minute, viewers) VALUES (?, 0, 5)").bind(reciente),
    ]);
    const borrado = await limpiarLoViejo(E);
    expect(borrado.session_samples).toBe(260);
    const quedan = await E.DB.prepare("SELECT COUNT(*) AS n FROM session_samples WHERE session_id IN (SELECT id FROM sessions WHERE room_id = ?)").bind(room.id).first<{ n: number }>();
    expect(quedan?.n).toBe(1);
    const cursor = await E.DB.prepare("SELECT value FROM counters WHERE name = 'limpieza_muestras_hasta'").first<{ value: number }>();
    expect(cursor?.value).toBe(ahora - 730 * DIA - 1);
    // La siguiente corrida arranca donde quedó: nada que borrar.
    expect((await limpiarLoViejo(E, ahora)).session_samples).toBeUndefined();
  });
});

describe("B25 y B26 · el freno de los correos de error", () => {
  const conLlave = { ...E, RESEND_API_KEY: "re_prueba" } as Env;
  const mail = { subject: "🔴 error", html: "<pre>x</pre>", text: "x" };
  const limpiar = () => E.DB.prepare("DELETE FROM counters WHERE name LIKE 'aviso_%'").run();

  it("B25: once rutas distintas a la vez: salen exactamente diez correos, no cero", async () => {
    await limpiar();
    const red = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 200 }));
    const r = await Promise.all("abcdefghijk".split("").map((x) => avisarError(conLlave, `cron tarea-${x}`, mail)));
    expect(r.filter(Boolean).length).toBe(10);
    expect(red).toHaveBeenCalledTimes(10);
  });

  it("B26: si el correo de aviso no salió, el turno se suelta y el siguiente error de esa ruta sí avisa", async () => {
    await limpiar();
    const red = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("caído", { status: 503 }));
    expect(await avisarError(conLlave, "recibos", mail)).toBe(false);
    red.mockImplementation(async () => new Response("{}", { status: 200 }));
    expect(await avisarError(conLlave, "recibos", mail)).toBe(true);
    // Ya salió: el resto de la hora, callado.
    expect(await avisarError(conLlave, "recibos", mail)).toBe(false);
    expect(red).toHaveBeenCalledTimes(2);
    // El aviso fallido tampoco se comió un cupo de la hora.
    expect((await E.DB.prepare("SELECT value FROM counters WHERE name LIKE 'aviso_cupo:%'").first<{ value: number }>())?.value).toBe(1);
  });
});

describe("contrato solo_gratis de /pass (B29, B30, B36)", () => {
  it("con solo_gratis el servidor nunca cobra: si tocaría pagar, 409 requiere_pago y nada se mueve", async () => {
    const owner = await createUser(), room = await createRoom(owner);
    const sesion = await createLiveSession(room.id);
    const viewer = await createUser({ balanceCents: 10000 });
    const r = await post(`/api/rooms/${room.slug}/pass`, viewer, { device_id: "web", solo_gratis: true });
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: "requiere_pago", price_cents: 2000 });
    expect(await saldo(viewer)).toBe(10000);
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM passes WHERE user_id = ?").bind(viewer).first<{ n: number }>())!.n).toBe(0);

    // Renovación automática de alguien que ya no es miembro: tampoco se cobra.
    await E.DB.prepare("INSERT INTO passes (id, session_id, user_id, expires_at, device_id, amount_cents, creator_cents) VALUES (?, ?, ?, unixepoch() + 300, 'web', 0, 0)").bind(newId("pass"), sesion, viewer).run();
    const ren = await post(`/api/rooms/${room.slug}/pass`, viewer, { device_id: "web", renovar: true, solo_gratis: true });
    expect(ren.status).toBe(409);
    expect(await ren.json()).toMatchObject({ error: "requiere_pago" });
    expect(await saldo(viewer)).toBe(10000);
    // Sin renovar, su pase vigente se reutiliza igual que hoy.
    expect(await (await post(`/api/rooms/${room.slug}/pass`, viewer, { device_id: "web", solo_gratis: true })).json()).toMatchObject({ ok: true, charged: false });
  });

  it("lo que es gratis responde igual que hoy: dueño, miembro (también al renovar) y cortesía", async () => {
    const owner = await createUser(), room = await createRoom(owner);
    const sesion = await createLiveSession(room.id);
    expect(await (await post(`/api/rooms/${room.slug}/pass`, owner, { solo_gratis: true })).json()).toMatchObject({ ok: true, charged: false });
    const miembro = await createUser();
    await E.DB.prepare("INSERT INTO memberships (id, room_id, user_id, price_cents, creator_cents, expires_at) VALUES (?, ?, ?, 10000, 8000, unixepoch() + 86400)").bind(newId("mem"), room.id, miembro).run();
    await E.DB.prepare("INSERT INTO passes (id, session_id, user_id, expires_at, device_id, amount_cents, creator_cents) VALUES (?, ?, ?, unixepoch() + 300, 'web', 0, 0)").bind(newId("pass"), sesion, miembro).run();
    expect(await (await post(`/api/rooms/${room.slug}/pass`, miembro, { renovar: true, solo_gratis: true })).json()).toMatchObject({ ok: true, charged: false, member: true });
    const cortesia = await createUser();
    await E.DB.prepare("UPDATE users SET email = 'cortesia@example.com' WHERE id = ?").bind(cortesia).run();
    expect(await (await post(`/api/rooms/${room.slug}/pass`, cortesia, { solo_gratis: true })).json()).toMatchObject({ ok: true, charged: false, cortesia: true });
  });

  it("con sala de espera, solo_gratis no forma a nadie en la fila", async () => {
    const owner = await createUser(), room = await createRoom(owner);
    await E.DB.prepare("UPDATE rooms SET puerta = 'espera' WHERE id = ?").bind(room.id).run();
    await createLiveSession(room.id);
    const viewer = await createUser({ balanceCents: 10000 });
    const r = await post(`/api/rooms/${room.slug}/pass`, viewer, { solo_gratis: true });
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ error: "requiere_pago" });
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM solicitudes WHERE user_id = ?").bind(viewer).first<{ n: number }>())!.n).toBe(0);
    // Sin solo_gratis, la misma petición sí lo forma (como hoy).
    expect((await post(`/api/rooms/${room.slug}/pass`, viewer, {})).status).toBe(202);
  });
});
